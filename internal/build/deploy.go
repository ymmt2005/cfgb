package build

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/version"
	"github.com/ymmt2005/cfgb/internal/worker"
)

// DeployOptions selects an existing artifact and the current deployment config.
// From is relative to Dir. DryRun validates the upload with cf without publishing.
type DeployOptions struct {
	Dir, Config, From string
	DryRun            bool
	Stdout, Stderr    io.Writer
}

type deployManifest struct {
	SchemaVersion      int                 `json:"schemaVersion"`
	BaseURL            string              `json:"baseUrl"`
	ToolchainSessionID string              `json:"toolchainSessionId"`
	Checks             []string            `json:"checks"`
	Publications       []publicationRecord `json:"publications"`
	Toolchain          struct {
		NodeRange               string `json:"nodeRange"`
		NodeVersion             string `json:"nodeVersion"`
		CfVersion               string `json:"cfVersion"`
		WorkerCompatibilityDate string `json:"workerCompatibilityDate"`
	} `json:"toolchain"`
}

type toolCommand func(string, io.Writer, io.Writer, []string, string, ...string) error

// Deploy uploads the supplied Worker and assets using the retained toolchain.
func Deploy(opts DeployOptions) error {
	return deploy(opts, command)
}

func deploy(opts DeployOptions, run toolCommand) error {
	return uploadArtifact(opts, run, nil)
}

func uploadArtifact(opts DeployOptions, run toolCommand, preview *previewClient) (err error) {
	operation := "deploy"
	if preview != nil {
		operation = "preview"
	}
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	if opts.From == "" {
		return &ExitError{Code: 2, Err: fmt.Errorf("%s requires --from DIR", operation)}
	}
	cfg, err := LoadConfig(opts.Dir, opts.Config)
	if err != nil {
		return err
	}
	branch, err := uploadBranch(cfg, preview != nil)
	if err != nil {
		return err
	}
	artifact := opts.From
	if !filepath.IsAbs(artifact) {
		artifact = filepath.Join(opts.Dir, artifact)
	}
	artifact, err = filepath.Abs(artifact)
	if err != nil {
		return &ExitError{Code: 3, Err: err}
	}
	manifest, err := readDeployManifest(artifact)
	if err != nil {
		return err
	}
	if manifest.BaseURL == "" {
		manifest.BaseURL = cfg.Site.BaseURL
	}
	if err := publicationGate(manifest.Publications, time.Now(), preview == nil); err != nil {
		return err
	}
	workerName := os.Getenv("CFGB_CF_WORKER_NAME")
	account := os.Getenv("CLOUDFLARE_ACCOUNT_ID")
	if workerName == "" || account == "" || (!opts.DryRun && os.Getenv("CLOUDFLARE_API_TOKEN") == "") {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_DEPLOY_TARGET: set CFGB_CF_WORKER_NAME, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (token unnecessary for --dry-run)")}
	}
	pins, err := loadToolchain()
	if err != nil {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	if manifest.Toolchain.NodeRange != pins.NodeRange || manifest.Toolchain.CfVersion != pins.CfVersion || manifest.Toolchain.WorkerCompatibilityDate != worker.CompatibilityDate {
		return &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: artifact runtime requirements do not match this CFGB toolchain")}
	}
	// The installed upload toolchain needs Node, but no installer operation.
	node, err := output("node", "-p", "process.versions.node")
	if err != nil {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: probe Node: %w", err)}
	}
	if !nodeInRange(node, pins.NodeRange) {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: Node %s is outside %s", node, pins.NodeRange)}
	}
	workspace, err := uploadToolchain(manifest.ToolchainSessionID)
	if err != nil {
		return err
	}
	cf := filepath.Join(workspace, "renderer", "node_modules", "cf", "bin", "cf")
	if err := checkCf(run, filepath.Join(workspace, "renderer"), cf, opts.Stderr, pins.CfVersion); err != nil {
		return err
	}
	var target *previewTarget
	if preview != nil {
		target, err = preview.preflight(cfg, account, workerName, branch)
		if err != nil {
			return err
		}
	}
	upload, err := os.MkdirTemp("", "cfgb-upload-*")
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("create upload workspace: %w", err)}
	}
	defer func() {
		if removeErr := os.RemoveAll(upload); removeErr != nil {
			err = errors.Join(err, &ExitError{Code: 3, Err: fmt.Errorf("remove upload workspace %s: %w", upload, removeErr)})
		}
	}()
	if err := writeBuildOutput(cfg, manifest, artifact, upload, workerName, account, preview != nil); err != nil {
		return err
	}
	// Without --force, cf refuses to upload in CI after the Worker was changed
	// outside CFGB.
	args := []string{cf, "deploy", "--prebuilt", "--force"}
	if preview != nil {
		args = []string{cf, "previews", "deploy", "--prebuilt", "--preview-name", branch}
	}
	if opts.DryRun {
		args = append(args, "--dry-run")
	} else {
		if preview != nil {
			if err := preview.enable(target); err != nil {
				return err
			}
		}
		// Only a started upload consumes its build session. Preflight failures
		// and dry runs preserve it for correction and the actual deployment.
		defer func() {
			if removeErr := os.RemoveAll(workspace); removeErr != nil {
				err = errors.Join(err, &ExitError{Code: 3, Err: fmt.Errorf("remove toolchain workspace %s: %w", workspace, removeErr)})
			}
		}()
	}
	if preview != nil && !opts.DryRun {
		return preview.publish(target, artifact, manifest, upload, args, opts, run, cfExtraEnv)
	}
	if err := run(upload, opts.Stdout, opts.Stderr, cfExtraEnv, "node", args...); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("cloudflare %s: %w", operation, err)}
	}
	return nil
}

func uploadBranch(cfg *config.File, preview bool) (string, error) {
	branch, err := output("git", "-C", cfg.Root(), "branch", "--show-current")
	if err != nil {
		return "", &ExitError{Code: 3, Err: fmt.Errorf("read deployment branch: %w", err)}
	}
	if branch == "" {
		branch = os.Getenv("WORKERS_CI_BRANCH")
	}
	if preview {
		if branch == "" || branch == cfg.Deploy.ProductionBranch {
			return "", &ExitError{Code: 1, Err: fmt.Errorf("E_DEPLOY_TARGET: preview requires a non-production branch, current branch is %q", branch)}
		}
		return branch, nil
	}
	if branch == "" || branch != cfg.Deploy.ProductionBranch {
		return "", &ExitError{Code: 1, Err: fmt.Errorf("E_DEPLOY_TARGET: deploy requires branch %q, current branch is %q", cfg.Deploy.ProductionBranch, branch)}
	}
	return branch, nil
}

func readDeployManifest(artifact string) (manifest deployManifest, err error) {
	root, err := os.OpenRoot(artifact)
	if err != nil {
		return manifest, artifactIO(fmt.Errorf("open %s: %w", artifact, err))
	}
	defer func() {
		if closeErr := root.Close(); closeErr != nil {
			err = errors.Join(err, &ExitError{Code: 3, Err: fmt.Errorf("close artifact: %w", closeErr)})
		}
	}()
	raw, err := root.ReadFile("build-manifest.json")
	if err != nil {
		return manifest, artifactIO(fmt.Errorf("read manifest: %w", err))
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return manifest, &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: decode manifest: %w", err)}
	}
	if manifest.SchemaVersion != 1 || !slices.Contains(manifest.Checks, "render") || !slices.Contains(manifest.Checks, "pagefind") || manifest.Publications == nil {
		return manifest, &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: unsupported or incomplete build manifest")}
	}
	for _, name := range []string{"site", "worker/index.js"} {
		info, err := root.Stat(name)
		if err != nil {
			return manifest, artifactIO(fmt.Errorf("inspect %s: %w", name, err))
		}
		if (name == "site" && !info.IsDir()) || (name != "site" && !info.Mode().IsRegular()) {
			return manifest, &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: invalid %s", name)}
		}
	}
	return manifest, nil
}

func publicationGate(publications []publicationRecord, now time.Time, production bool) error {
	for _, article := range publications {
		context := article.ArticleKey + "/" + article.Locale
		if strings.TrimSpace(article.Lead) == "" {
			return &ExitError{Code: 1, Err: fmt.Errorf("E_LEAD_REQUIRED: %s: publication requires a lead", context)}
		}
		if production && (article.PublishedAt.After(now) || (article.UpdatedAt != nil && article.UpdatedAt.After(now))) {
			return &ExitError{Code: 1, Err: fmt.Errorf("E_FUTURE_DATE: %s: publication timestamp is in the future", context)}
		}
	}
	return nil
}

func uploadToolchain(id string) (string, error) {
	if !strings.HasPrefix(id, "cfgb-build-") || !filepath.IsLocal(id) || strings.ContainsAny(id, `/\`) || filepath.Base(id) != id {
		return "", &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: invalid toolchain session basename %q", id)}
	}
	workspace := filepath.Join(os.TempDir(), id)
	info, err := os.Lstat(workspace)
	if err != nil {
		return "", &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: inspect retained session: %w", err)}
	}
	if !info.IsDir() {
		return "", &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: retained session is not a directory")}
	}
	return workspace, nil
}

func artifactIO(err error) error {
	code := 3
	if errors.Is(err, os.ErrNotExist) {
		code = 1
	}
	return &ExitError{Code: code, Err: fmt.Errorf("E_ARTIFACT: %w", err)}
}

// buildOutputDir is where cf reads Build Output under its working directory.
const buildOutputDir = ".cloudflare/output/v1"

// writeBuildOutput stages the artifact as cf Build Output under upload: the
// Worker module unchanged, the site as Static Assets (mounted under the base
// URL's path) and the Worker settings.
// A preview never attaches the production custom domain and enables Preview URLs.
func writeBuildOutput(cfg *config.File, manifest deployManifest, artifact, upload, name, account string, preview bool) error {
	baseURL := manifest.BaseURL
	if baseURL == "" { // Artifacts created before baseUrl was recorded use current config.
		baseURL = cfg.Site.BaseURL
	}
	origin, err := url.Parse(cfg.Site.BaseURL)
	if err != nil {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_DEPLOY_TARGET: production URL: %w", err)}
	}
	if origin.Hostname() == "" {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_DEPLOY_TARGET: site.baseUrl must supply the production hostname")}
	}
	prefix, err := siteBasePath(baseURL)
	if err != nil {
		return &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: base URL: %w", err)}
	}
	dir := filepath.Join(upload, filepath.FromSlash(buildOutputDir), "workers", "default")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("create Build Output: %w", err)}
	}
	src, err := os.OpenRoot(artifact)
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("open artifact: %w", err)}
	}
	err = copyFromRoot(src, filepath.Join("worker", "index.js"), filepath.Join(dir, "bundle", "index.js"))
	if err = errors.Join(err, src.Close()); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("stage Worker module: %w", err)}
	}
	if err := stageAssets(filepath.Join(artifact, "site"), filepath.Join(dir, "assets"), prefix); err != nil {
		if exit := (*ExitError)(nil); errors.As(err, &exit) {
			return err
		}
		return &ExitError{Code: 3, Err: fmt.Errorf("stage assets: %w", err)}
	}
	workerFirst := []string{prefix + "/", prefix + "/__locale"}
	if prefix != "" {
		workerFirst = append(workerFirst, prefix)
	}
	settings := map[string]any{
		"name":              name,
		"compatibilityDate": worker.CompatibilityDate,
		"workersDev":        false,
		"previewUrls":       preview,
		"assets": map[string]any{
			"htmlHandling": "auto-trailing-slash", "notFoundHandling": "404-page",
			"runWorkerFirst": workerFirst,
		},
		"env": map[string]any{"ASSETS": map[string]string{"type": "assets"}},
		"manifest": map[string]any{
			"type": "complete", "mainModule": "index.js",
			"modules": map[string]any{"index.js": map[string]string{"type": "esm"}},
		},
	}
	if !preview {
		settings["domains"] = []string{origin.Hostname()}
	}
	if err := writeJSON(filepath.Join(dir, "worker.config.json"), settings); err != nil {
		return err
	}
	return writeBuildOutputConfig(upload, account, preview)
}

// writeBuildOutputConfig writes the Build Output's config.json under upload,
// which names the account and whether the upload is a preview.
func writeBuildOutputConfig(upload, account string, preview bool) error {
	return writeJSON(filepath.Join(upload, filepath.FromSlash(buildOutputDir), "config.json"), map[string]any{
		"producer":     map[string]string{"name": "cfgb", "version": version.Version},
		"settings":     map[string]string{"accountId": account},
		"buildContext": map[string]bool{"isPreview": preview},
	})
}

// cfExtraEnv is the environment of every cf run. cf otherwise hands each
// command to another cf package that Node resolves from its working
// directory, such as one in a node_modules above the temporary upload
// directory; CF_DELEGATION keeps the pinned cf.
var cfExtraEnv = []string{"CF_SEND_TELEMETRY=false", "CI=true", "CF_DELEGATION=1"}

// checkCf checks that the cf script in dir is the pinned version.
func checkCf(run toolCommand, dir, cf string, stderr io.Writer, want string) error {
	var versionOut bytes.Buffer
	if err := run(dir, &versionOut, stderr, cfExtraEnv, "node", cf, "--version"); err != nil {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: probe installed cf: %w", err)}
	}
	if found := strings.TrimSpace(versionOut.String()); found != want {
		return &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: installed cf must be %s, found %q", want, found)}
	}
	return nil
}

// writeJSON writes one Build Output settings file; failures exit 3.
func writeJSON(file string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("encode %s: %w", filepath.Base(file), err)}
	}
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("write Build Output: %w", err)}
	}
	return nil
}

// stageAssets copies the site into assets without changing its bytes. The
// Worker forwards requests with their prefix, so a prefixed site is staged
// under the prefix; _headers and _redirects remain at the assets root. A
// symbolic link anywhere in the site is rejected: cf uploads none, and a
// built site has none.
func stageAssets(site, assets, prefix string) (err error) {
	path, err := url.PathUnescape(strings.TrimPrefix(prefix, "/"))
	if err != nil {
		return err
	}
	if err := os.Mkdir(assets, 0o700); err != nil {
		return err
	}
	src, err := os.OpenRoot(site)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, src.Close()) }()
	if err := fs.WalkDir(src.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return &ExitError{Code: 1, Err: fmt.Errorf("E_ARTIFACT: site/%s is a symbolic link; replace it with the file or directory it points to", name)}
		}
		return nil
	}); err != nil {
		return err
	}
	dest, err := os.OpenRoot(assets)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, dest.Close()) }()
	if path == "" {
		return copyRootToRoot(src, ".", dest, ".")
	}
	if err := copyRootToRoot(src, ".", dest, filepath.FromSlash(path)); err != nil {
		return err
	}
	for _, special := range []string{"_headers", "_redirects", "404.html"} {
		if _, err := src.Stat(special); os.IsNotExist(err) {
			continue
		} else if err != nil {
			return err
		}
		if err := copyRootToRoot(src, special, dest, special); err != nil {
			return err
		}
		if special != "404.html" {
			if err := dest.Remove(filepath.Join(filepath.FromSlash(path), special)); err != nil {
				return err
			}
		}
	}
	return nil
}
