package build

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/worker"
)

func deployFixture(t *testing.T) (DeployOptions, deployManifest, string) {
	t.Helper()
	stubBuildProbes(t)
	_, repo := testRepo(t)
	if _, err := output("git", "-C", repo, "checkout", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	workspace, err := newWorkspace()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(workspace); err != nil {
			t.Error(err)
		}
	})
	if err := os.Mkdir(filepath.Join(workspace, "renderer"), 0o700); err != nil {
		t.Fatal(err)
	}
	artifact := filepath.Join(repo, "dist")
	for name, data := range map[string]string{
		"site/en/index.html": "edited site bytes", "worker/index.js": "export default {};",
	} {
		file := filepath.Join(artifact, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	pins, err := loadToolchain()
	if err != nil {
		t.Fatal(err)
	}
	m := deployManifest{SchemaVersion: 1, ToolchainSessionID: filepath.Base(workspace), Checks: []string{"render", "pagefind"}, Publications: []publicationRecord{{ArticleKey: "article", Locale: "en", Lead: "Lead", PublishedAt: time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)}}}
	m.Toolchain.NodeRange = pins.NodeRange
	m.Toolchain.NodeVersion = testedNodeVersion
	m.Toolchain.CfVersion = pins.CfVersion
	m.Toolchain.WorkerCompatibilityDate = worker.CompatibilityDate
	writeDeployManifest(t, artifact, m)
	t.Setenv("CFGB_CF_WORKER_NAME", "example-worker")
	t.Setenv("CLOUDFLARE_ACCOUNT_ID", "test-account")
	t.Setenv("CLOUDFLARE_API_TOKEN", "test-token")
	t.Setenv("WORKERS_CI_BRANCH", "")
	return DeployOptions{Dir: repo, From: "dist"}, m, workspace
}

func writeDeployManifest(t *testing.T, artifact string, m deployManifest) {
	t.Helper()
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artifact, "build-manifest.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDeployUploadsEditedArtifactAndCleansSessions(t *testing.T) {
	for _, dryRun := range []bool{false, true} {
		t.Run(map[bool]string{false: "upload", true: "dry run"}[dryRun], func(t *testing.T) {
			opts, manifest, workspace := deployFixture(t)
			opts.DryRun = dryRun
			artifact := filepath.Join(opts.Dir, opts.From)
			// Upload does not need an installer or the build's exact Node patch.
			manifest.Toolchain.NodeVersion = "26.12.0"
			writeDeployManifest(t, artifact, manifest)
			original, err := os.ReadFile(filepath.Join(artifact, "build-manifest.json"))
			if err != nil {
				t.Fatal(err)
			}
			if dryRun {
				t.Setenv("CLOUDFLARE_API_TOKEN", "")
			}
			calls := 0
			var uploadDir string
			cf := filepath.Join(workspace, "renderer", "node_modules", "cf", "bin", "cf")
			upload := func(dir string, stdout, stderr io.Writer, extra []string, name string, args ...string) error {
				calls++
				if name != "node" || args[0] != cf {
					t.Fatalf("unexpected command: %s %s %v", dir, name, args)
				}
				if slices.Contains(args, "--version") {
					_, err := io.WriteString(stdout, manifest.Toolchain.CfVersion+"\n")
					return err
				}
				want := []string{cf, "deploy", "--prebuilt", "--force"}
				if dryRun {
					want = append(want, "--dry-run")
				}
				if !slices.Equal(args, want) {
					t.Fatalf("upload arguments: %v", args)
				}
				uploadDir = dir
				out := readBuildOutput(t, dir)
				if out.Worker.PreviewURLs == nil || *out.Worker.PreviewURLs {
					t.Fatalf("upload must explicitly disable unprotected Preview/Version URLs: %+v", out.Worker)
				}
				for staged, supplied := range map[string]string{"bundle/index.js": "worker/index.js", "assets/en/index.html": "site/en/index.html"} {
					got, err := os.ReadFile(filepath.Join(out.Dir, filepath.FromSlash(staged)))
					if err != nil {
						t.Fatal(err)
					}
					want, err := os.ReadFile(filepath.Join(artifact, filepath.FromSlash(supplied)))
					if err != nil {
						t.Fatal(err)
					}
					if !bytes.Equal(got, want) {
						t.Fatalf("Build Output %s differs from the supplied %s", staged, supplied)
					}
				}
				return nil
			}
			if err := deploy(opts, upload); err != nil {
				t.Fatal(err)
			}
			if calls != 2 {
				t.Fatalf("expected version probe and upload, got %d calls", calls)
			}
			if _, err := os.Stat(uploadDir); !os.IsNotExist(err) {
				t.Fatalf("upload workspace remained: %v", err)
			}
			_, err = os.Stat(workspace)
			if (dryRun && err != nil) || (!dryRun && !os.IsNotExist(err)) {
				t.Fatalf("build workspace lifecycle: dryRun=%t, %v", dryRun, err)
			}
			data, err := os.ReadFile(filepath.Join(artifact, "site", "en", "index.html"))
			if err != nil || string(data) != "edited site bytes" {
				t.Fatalf("upload changed site bytes: %s, %v", data, err)
			}
			data, err = os.ReadFile(filepath.Join(artifact, "build-manifest.json"))
			if err != nil || !bytes.Equal(data, original) {
				t.Fatalf("upload changed manifest: %v", err)
			}
		})
	}
}

func TestDeployPreflightDoesNotUploadOrConsumeSession(t *testing.T) {
	for _, tc := range []struct {
		name, code string
		exit       int
		mutate     func(*testing.T, DeployOptions, *deployManifest)
	}{
		{"future publication", "E_FUTURE_DATE", 1, func(t *testing.T, o DeployOptions, m *deployManifest) {
			m.Publications[0].PublishedAt = time.Now().Add(time.Hour)
		}},
		{"future update", "E_FUTURE_DATE", 1, func(t *testing.T, o DeployOptions, m *deployManifest) {
			future := time.Now().Add(time.Hour)
			m.Publications[0].UpdatedAt = &future
		}},
		{"missing lead", "E_LEAD_REQUIRED", 1, func(t *testing.T, o DeployOptions, m *deployManifest) { m.Publications[0].Lead = " \n" }},
		{"incomplete checks", "E_ARTIFACT", 1, func(t *testing.T, o DeployOptions, m *deployManifest) { m.Checks = []string{"render"} }},
		{"missing snapshot", "E_ARTIFACT", 1, func(t *testing.T, o DeployOptions, m *deployManifest) { m.Publications = nil }},
		{"wrong artifact version", "E_ARTIFACT", 1, func(t *testing.T, o DeployOptions, m *deployManifest) { m.SchemaVersion++ }},
		{"wrong runtime date", "E_ARTIFACT", 1, func(t *testing.T, o DeployOptions, m *deployManifest) {
			m.Toolchain.WorkerCompatibilityDate = "2099-01-01"
		}},
		{"unsupported Node range", "E_ARTIFACT", 1, func(t *testing.T, o DeployOptions, m *deployManifest) { m.Toolchain.NodeRange = ">=99" }},
		{"session traversal", "E_TOOLCHAIN", 2, func(t *testing.T, o DeployOptions, m *deployManifest) { m.ToolchainSessionID = "cfgb-build-../other" }},
		{"missing session", "E_TOOLCHAIN", 2, func(t *testing.T, o DeployOptions, m *deployManifest) { m.ToolchainSessionID += "-missing" }},
		{"missing token", "E_DEPLOY_TARGET", 2, func(t *testing.T, o DeployOptions, m *deployManifest) { t.Setenv("CLOUDFLARE_API_TOKEN", "") }},
		{"wrong branch", "E_DEPLOY_TARGET", 1, func(t *testing.T, o DeployOptions, m *deployManifest) {
			if _, err := output("git", "-C", o.Dir, "checkout", "-b", "post/test"); err != nil {
				t.Fatal(err)
			}
			t.Setenv("WORKERS_CI_BRANCH", "main")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts, m, workspace := deployFixture(t)
			tc.mutate(t, opts, &m)
			writeDeployManifest(t, filepath.Join(opts.Dir, opts.From), m)
			called := false
			err := deploy(opts, func(string, io.Writer, io.Writer, []string, string, ...string) error { called = true; return nil })
			var exit *ExitError
			if !errors.As(err, &exit) || exit.Code != tc.exit || !strings.Contains(err.Error(), tc.code) || called {
				t.Fatalf("preflight: err=%v, called=%t", err, called)
			}
			if _, err := os.Stat(workspace); err != nil {
				t.Fatalf("preflight consumed session: %v", err)
			}
		})
	}
}

func TestDeployFailurePreservesCauseAndRemovesWorkspaces(t *testing.T) {
	opts, m, workspace := deployFixture(t)
	failure := errors.New("remote upload failed")
	var uploadDir string
	err := deploy(opts, func(dir string, stdout, stderr io.Writer, extra []string, name string, args ...string) error {
		if slices.Contains(args, "--version") {
			_, err := io.WriteString(stdout, m.Toolchain.CfVersion)
			return err
		}
		uploadDir = dir
		return failure
	})
	var exit *ExitError
	if !errors.Is(err, failure) || !errors.As(err, &exit) || exit.Code != 3 {
		t.Fatalf("lost provider failure: %v", err)
	}
	for _, path := range []string{workspace, uploadDir} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("failure left workspace %s: %v", path, err)
		}
	}
}

func TestDeployMissingAndCorruptArtifact(t *testing.T) {
	for _, name := range []string{"missing Worker", "invalid manifest"} {
		t.Run(name, func(t *testing.T) {
			opts, _, workspace := deployFixture(t)
			artifact := filepath.Join(opts.Dir, opts.From)
			if name == "missing Worker" {
				if err := os.Remove(filepath.Join(artifact, "worker", "index.js")); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(filepath.Join(artifact, "build-manifest.json"), []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
			called := false
			err := deploy(opts, func(string, io.Writer, io.Writer, []string, string, ...string) error { called = true; return nil })
			var exit *ExitError
			if !errors.As(err, &exit) || exit.Code != 1 || called {
				t.Fatalf("invalid artifact: %v, called=%t", err, called)
			}
			if name == "missing Worker" && !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("missing file cause lost: %v", err)
			}
			if _, err := os.Stat(workspace); err != nil {
				t.Fatalf("artifact preflight consumed session: %v", err)
			}
		})
	}
}

func TestDeployRejectsDifferentInstalledCf(t *testing.T) {
	opts, _, workspace := deployFixture(t)
	err := deploy(opts, func(dir string, stdout, stderr io.Writer, extra []string, name string, args ...string) error {
		if !slices.Contains(args, "--version") {
			t.Fatal("uploaded with a different cf")
		}
		_, err := io.WriteString(stdout, "1.0.0\n")
		return err
	})
	var exit *ExitError
	if !errors.As(err, &exit) || exit.Code != 2 || !strings.Contains(err.Error(), "E_TOOLCHAIN") {
		t.Fatalf("cf mismatch: %v", err)
	}
	if _, err := os.Stat(workspace); err != nil {
		t.Fatalf("version preflight consumed session: %v", err)
	}
}

func TestDeployRejectsSymlinksInSite(t *testing.T) {
	for _, tc := range []struct{ name, link, target, baseURL string }{
		{"file inside site", "en/alias.html", "index.html", ""},
		{"file outside site", "en/outside.html", "../../worker/index.js", ""},
		{"absolute file", "en/absolute.html", "", ""},
		{"directory", "ja", "en", ""},
		{"prefixed site", "en/alias.html", "index.html", "https://example.invalid/blog/"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts, m, workspace := deployFixture(t)
			artifact := filepath.Join(opts.Dir, opts.From)
			if tc.baseURL != "" {
				m.BaseURL = tc.baseURL
				writeDeployManifest(t, artifact, m)
			}
			link := filepath.Join(artifact, "site", filepath.FromSlash(tc.link))
			target := filepath.FromSlash(tc.target)
			if target == "" {
				target = filepath.Join(artifact, "site", "en", "index.html")
			}
			if err := os.Symlink(target, link); err != nil {
				t.Fatal(err)
			}
			err := deploy(opts, func(dir string, stdout, stderr io.Writer, extra []string, name string, args ...string) error {
				if !slices.Contains(args, "--version") {
					t.Fatal("uploaded a site with a symbolic link")
				}
				_, err := io.WriteString(stdout, m.Toolchain.CfVersion+"\n")
				return err
			})
			var exit *ExitError
			if !errors.As(err, &exit) || exit.Code != 1 || !strings.Contains(err.Error(), "E_ARTIFACT") || !strings.Contains(err.Error(), "site/"+tc.link) {
				t.Fatalf("symbolic link: %v", err)
			}
			if _, err := os.Stat(workspace); err != nil {
				t.Fatalf("rejected artifact consumed session: %v", err)
			}
		})
	}
}

func TestDeployPrefixMountAndRuntimeConfig(t *testing.T) {
	opts, m, workspace := deployFixture(t)
	cfg, err := config.Load(opts.Dir)
	if err != nil {
		t.Fatal(err)
	}
	artifact := filepath.Join(opts.Dir, opts.From)
	m.BaseURL = "https://example.invalid/blog/"
	for _, special := range []string{"_headers", "_redirects", "404.html"} {
		if err := os.WriteFile(filepath.Join(artifact, "site", special), []byte(special), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, preview := range []bool{false, true} {
		upload := t.TempDir()
		if err := writeBuildOutput(cfg, m, artifact, upload, "test-worker", "test-account", preview); err != nil {
			t.Fatal(err)
		}
		out := readBuildOutput(t, upload)
		w := out.Worker
		if w.Name != "test-worker" || w.CompatibilityDate != worker.CompatibilityDate || w.WorkersDev == nil || *w.WorkersDev || w.PreviewURLs == nil || *w.PreviewURLs != preview || !reflect.DeepEqual(w.Assets.RunWorkerFirst, []any{"/blog/", "/blog/__locale", "/blog"}) || w.Assets.HTMLHandling != "auto-trailing-slash" || w.Assets.NotFoundHandling != "404-page" || w.Env["ASSETS"]["type"] != "assets" || w.Manifest.MainModule != "index.js" {
			t.Fatalf("runtime config (preview %t): %+v", preview, w)
		}
		// A preview never attaches the production custom domain.
		if wantDomains := map[bool][]string{false: {"example.invalid"}, true: nil}[preview]; !slices.Equal(w.Domains, wantDomains) {
			t.Fatalf("domains (preview %t): %v", preview, w.Domains)
		}
		if out.Root.Settings.AccountID != "test-account" || out.Root.BuildContext.IsPreview != preview {
			t.Fatalf("root config (preview %t): %+v", preview, out.Root)
		}
		for path, want := range map[string]string{"blog/en/index.html": "edited site bytes", "_headers": "_headers", "_redirects": "_redirects", "404.html": "404.html", "blog/404.html": "404.html"} {
			data, err := os.ReadFile(filepath.Join(out.Dir, "assets", filepath.FromSlash(path)))
			if err != nil || string(data) != want {
				t.Fatalf("mounted %s: %q, %v", path, data, err)
			}
		}
		for _, moved := range []string{"blog/_headers", "blog/_redirects"} {
			if _, err := os.Stat(filepath.Join(out.Dir, "assets", filepath.FromSlash(moved))); !os.IsNotExist(err) {
				t.Fatalf("%s must stay at the assets root: %v", moved, err)
			}
		}
	}
	if _, err := os.Stat(workspace); err != nil {
		t.Fatal(err)
	}
}

type stagedBuildOutput struct {
	Dir  string
	Root struct {
		Settings struct {
			AccountID string `json:"accountId"`
		} `json:"settings"`
		BuildContext struct {
			IsPreview bool `json:"isPreview"`
		} `json:"buildContext"`
	}
	Worker struct {
		Name              string   `json:"name"`
		CompatibilityDate string   `json:"compatibilityDate"`
		WorkersDev        *bool    `json:"workersDev"`
		PreviewURLs       *bool    `json:"previewUrls"`
		Domains           []string `json:"domains"`
		Assets            struct {
			HTMLHandling     string `json:"htmlHandling"`
			NotFoundHandling string `json:"notFoundHandling"`
			// RunWorkerFirst is true or a list of paths.
			RunWorkerFirst any `json:"runWorkerFirst"`
		} `json:"assets"`
		Env      map[string]map[string]string `json:"env"`
		Exports  map[string]map[string]string `json:"exports"`
		Manifest struct {
			MainModule string `json:"mainModule"`
		} `json:"manifest"`
	}
}

// readBuildOutput decodes the Build Output that cf would read in upload.
func readBuildOutput(t *testing.T, upload string) stagedBuildOutput {
	t.Helper()
	var out stagedBuildOutput
	root := filepath.Join(upload, filepath.FromSlash(buildOutputDir))
	out.Dir = filepath.Join(root, "workers", "default")
	for file, value := range map[string]any{filepath.Join(root, "config.json"): &out.Root, filepath.Join(out.Dir, "worker.config.json"): &out.Worker} {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, value); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
	}
	return out
}
