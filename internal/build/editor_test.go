package build

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/editorbuild"
	"github.com/ymmt2005/cfgb/internal/version"
)

const editorConfig = `editor:
  hostname: edit.example.invalid
  access:
    issuer: https://team.example.invalid
    audience: audience-tag
  github:
    repository: example/blog
    appId: 123
    installationId: "456"
`

// userEditorConfig deploys an editor with GitHub sign-in.
const userEditorConfig = `editor:
  hostname: edit.example.invalid
  access:
    issuer: https://team.example.invalid
    audience: audience-tag
  github:
    repository: example/blog
    auth: user
    clientId: Iv23client
`

// editorArchive is a Build Output of the editor as its release build makes it,
// with placeholder settings.
func editorArchive(t *testing.T, env map[string]any) []byte {
	t.Helper()
	config, err := json.Marshal(map[string]any{
		"name": "cfgb-editor", "compatibilityDate": "2026-09-22", "domains": []string{"placeholder.invalid"},
		"assets":   map[string]any{"runWorkerFirst": true, "htmlHandling": "auto-trailing-slash"},
		"env":      env,
		"manifest": map[string]any{"type": "partial", "mainModule": "index.js", "modules": map[string]any{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var raw bytes.Buffer
	gz := gzip.NewWriter(&raw)
	tw := tar.NewWriter(gz)
	for _, file := range []struct{ name, body string }{
		{"./", ""}, {"./worker.config.json", string(config)}, {"./bundle/index.js", "export default {};"},
		{"./assets/index.html", "<!doctype html>"}, {"./assets/assets/app.js", "app"},
	} {
		header := &tar.Header{Name: file.name, Mode: 0o644, Size: int64(len(file.body)), Typeflag: tar.TypeReg}
		if strings.HasSuffix(file.name, "/") {
			header = &tar.Header{Name: file.name, Mode: 0o755, Typeflag: tar.TypeDir}
		}
		if err := tw.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(file.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return raw.Bytes()
}

// releaseEnv is the editor's bindings, as cloudflare.config.ts declares them.
func releaseEnv() map[string]any {
	env := map[string]any{
		"ASSETS": map[string]any{"type": "assets"}, "AI": map[string]any{"type": "ai"},
		appKeySecret: map[string]any{"type": "secret"}, clientSecret: map[string]any{"type": "secret"},
	}
	for _, name := range []string{"CFGB_ACCESS_ISSUER", "CFGB_ACCESS_AUD", "CFGB_REPOSITORY", "CFGB_BASE_BRANCH", "CFGB_GITHUB_AUTH", "CFGB_APP_ID", "CFGB_INSTALLATION_ID", "CFGB_CLIENT_ID", "CFGB_SITE"} {
		env[name] = map[string]any{"type": "text", "value": "placeholder"}
	}
	return env
}

// editorHarness is a Cloudflare API holding one Worker's settings, and a cf
// that records its runs and can change those settings as a deployment would.
type editorHarness struct {
	mu       sync.Mutex
	bindings []workerBinding // nil: no such Worker
	// hosts are the host names that the Worker serves.
	hosts []string
	// accounts are the accounts that the token reaches.
	accounts []map[string]string
	requests []string
	// env is the extra environment that cf ran with.
	env    []string
	runs   [][]string
	staged stagedBuildOutput
	// secrets is the secrets file that cf read, as {"mode", "CFGB_APP_PRIVATE_KEY"}.
	secrets map[string]string
	deploy  func(h *editorHarness) error
	removed int
	// temp is TMPDIR, where deployEditor makes its upload workspace.
	temp string
}

func editorFixture(t *testing.T, config string) (DeployEditorOptions, *editorHarness, *previewClient, editorTools) {
	t.Helper()
	_, repo := testRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "cfgb.yaml"), []byte(testConfig+config), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOUDFLARE_ACCOUNT_ID", "test-account")
	t.Setenv("CLOUDFLARE_API_TOKEN", "test-token")
	h := &editorHarness{temp: t.TempDir()}
	t.Setenv("TMPDIR", h.temp)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.requests = append(h.requests, r.Method+" "+r.URL.EscapedPath())
		if r.Header.Get("Authorization") == "Bearer test-token" && r.URL.EscapedPath() == "/accounts" {
			if err := json.NewEncoder(w).Encode(map[string]any{"success": true, "result": h.accounts}); err != nil {
				t.Error(err)
			}
			return
		}
		if r.Header.Get("Authorization") == "Bearer test-token" && r.URL.EscapedPath() == "/accounts/test-account/workers/domains" {
			var domains []map[string]string
			for _, host := range h.hosts {
				if r.URL.Query().Get("hostname") == host && r.URL.Query().Get("service") == "cfgb-editor" {
					domains = append(domains, map[string]string{"hostname": host, "service": "cfgb-editor"})
				}
			}
			if err := json.NewEncoder(w).Encode(map[string]any{"success": true, "result": domains}); err != nil {
				t.Error(err)
			}
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-token" || r.URL.EscapedPath() != "/accounts/test-account/workers/scripts/cfgb-editor/settings" {
			w.WriteHeader(http.StatusForbidden)
			if _, err := io.WriteString(w, `{"success":false,"errors":[{"code":10000,"message":"Authentication error"}],"result":null}`); err != nil {
				t.Error(err)
			}
			return
		}
		if h.bindings == nil {
			w.WriteHeader(http.StatusNotFound)
			if _, err := io.WriteString(w, `{"success":false,"errors":[{"code":10007}],"result":null}`); err != nil {
				t.Error(err)
			}
			return
		}
		if err := json.NewEncoder(w).Encode(map[string]any{"success": true, "result": map[string]any{"bindings": h.bindings}}); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)
	client := &previewClient{ctx: context.Background(), apiBase: server.URL, http: server.Client()}
	tools := editorTools{
		toolchain: func(io.Writer, io.Writer) (string, func() error, error) {
			return "/toolchain/cf", func() error { h.removed++; return nil }, nil
		},
		run: func(dir string, _, _ io.Writer, extra []string, name string, args ...string) error {
			h.mu.Lock()
			defer h.mu.Unlock()
			if name != "node" || !slices.Contains(extra, "CF_DELEGATION=1") {
				t.Errorf("cf ran as %s with %v", name, extra)
			}
			h.runs = append(h.runs, args)
			h.env = extra
			h.staged = readBuildOutput(t, dir)
			for _, file := range []string{"bundle/index.js", "assets/index.html", "assets/assets/app.js"} {
				if _, err := os.Stat(filepath.Join(h.staged.Dir, file)); err != nil {
					t.Errorf("staged editor lacks %s: %v", file, err)
				}
			}
			if i := slices.Index(args, "--secrets-file"); i >= 0 {
				file := args[i+1]
				if !strings.HasPrefix(file, dir+string(filepath.Separator)) || strings.HasPrefix(file, h.staged.Dir) {
					t.Errorf("secrets file %s is outside the upload workspace or inside the Build Output", file)
				}
				info, err := os.Stat(file)
				if err != nil {
					t.Fatal(err)
				}
				raw, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				h.secrets = map[string]string{}
				if err := json.Unmarshal(raw, &h.secrets); err != nil {
					t.Fatal(err)
				}
				h.secrets["mode"] = info.Mode().Perm().String()
			}
			if h.deploy != nil {
				return h.deploy(h)
			}
			return nil
		},
	}
	return DeployEditorOptions{Dir: repo}, h, client, tools
}

// settingsOf returns the configuration in opts.Dir with the editor
// Worker's settings and GitHub authentication from it.
func settingsOf(t *testing.T, opts DeployEditorOptions) (*config.File, []editorSetting, editorAuth) {
	t.Helper()
	cfg, err := LoadConfig(opts.Dir, "")
	if err != nil {
		t.Fatal(err)
	}
	wanted, auth, err := editorSettings(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return cfg, wanted, auth
}

// deployedAs is the Worker's settings after a deployment of this CFGB.
func deployedAs(t *testing.T, opts DeployEditorOptions, secret bool) []workerBinding {
	t.Helper()
	_, wanted, auth := settingsOf(t, opts)
	var bindings []workerBinding
	for _, setting := range wanted {
		bindings = append(bindings, workerBinding{Name: setting.name, Type: "plain_text", Text: setting.value})
	}
	if secret {
		bindings = append(bindings, workerBinding{Name: auth.secret, Type: "secret_text"})
	}
	return append(bindings, workerBinding{Name: "ASSETS", Type: "assets"})
}

func exitCode(t *testing.T, err error, code int, contains string) {
	t.Helper()
	var exit *ExitError
	if !errors.As(err, &exit) || exit.Code != code || !strings.Contains(err.Error(), contains) {
		t.Fatalf("error = %v, want exit %d with %q", err, code, contains)
	}
}

// cleanedUp fails unless deployEditor removed its upload workspace and the
// toolchain it installed.
func (h *editorHarness) cleanedUp(t *testing.T) {
	t.Helper()
	entries, err := os.ReadDir(h.temp)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("left %v in TMPDIR", entries)
	}
	if want := min(len(h.runs), 1); h.removed != want {
		t.Errorf("toolchain removed %d times, want %d", h.removed, want)
	}
}

// deployed is a cf deployment that leaves the Worker with this CFGB's settings
// and host name.
func deployed(t *testing.T, opts DeployEditorOptions, secret bool) func(h *editorHarness) error {
	return func(h *editorHarness) error {
		h.bindings = deployedAs(t, opts, secret)
		h.hosts = []string{"edit.example.invalid"}
		return nil
	}
}

// appKey stands for the PEM file that GitHub downloads.
const appKey = "-----BEGIN RSA PRIVATE KEY-----\nkey\n-----END RSA PRIVATE KEY-----\n"

func writeKey(t *testing.T, opts *DeployEditorOptions) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(opts.Dir, "app.pem"), []byte(appKey), 0o600); err != nil {
		t.Fatal(err)
	}
	opts.PrivateKey = "app.pem"
}

// sentKey reports whether cf read the App's key as its secret, from a file
// only the user can read.
func sentKey(t *testing.T, h *editorHarness) {
	t.Helper()
	want := map[string]string{"CFGB_APP_PRIVATE_KEY": appKey, "mode": "-rw-------"}
	if !maps.Equal(h.secrets, want) {
		t.Fatalf("cf read secrets %q, want %q", h.secrets, want)
	}
}

func TestDeployEditorSkipsAnUpToDateEditor(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, true)
	h.hosts = []string{"edit.example.invalid"}
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 0 || h.removed != 0 {
		t.Fatalf("an up-to-date editor was deployed: %v", h.runs)
	}
	if want := "editor cfgb-editor is up to date with CFGB " + version.Version + "\n"; out.String() != want {
		t.Fatalf("output = %q, want %q", out.String(), want)
	}
}

func TestDeployEditorFirstDeploymentNeedsTheKey(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "E_EDITOR_SECRET")
	if len(h.runs) != 0 {
		t.Fatal("deployed without the App's key")
	}
	writeKey(t, &opts)
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if want := []string{"/toolchain/cf", "deploy", "--prebuilt", "--force", "--secrets-file"}; !slices.Equal(h.runs[0][:len(want)], want) || len(h.runs[0]) != len(want)+1 {
		t.Fatalf("cf ran with %v, want %v and the secrets file", h.runs[0], want)
	}
	sentKey(t, h)
	h.cleanedUp(t)
	staged := h.staged
	if staged.Root.Settings.AccountID != "test-account" || staged.Root.BuildContext.IsPreview {
		t.Fatalf("staged Build Output = %+v", staged.Root)
	}
	worker := staged.Worker
	if worker.Name != "cfgb-editor" || !slices.Equal(worker.Domains, []string{"edit.example.invalid"}) ||
		worker.WorkersDev == nil || *worker.WorkersDev || worker.PreviewURLs == nil || *worker.PreviewURLs || worker.CompatibilityDate != "2026-09-22" {
		t.Fatalf("staged Worker settings = %+v", worker)
	}
	for name, want := range map[string]string{
		"CFGB_VERSION": version.Version, "CFGB_EDITOR_HOSTNAME": "edit.example.invalid",
		"CFGB_ACCESS_ISSUER": "https://team.example.invalid", "CFGB_ACCESS_AUD": "audience-tag",
		"CFGB_REPOSITORY": "example/blog", "CFGB_BASE_BRANCH": "main", "CFGB_APP_ID": "123", "CFGB_INSTALLATION_ID": "456",
	} {
		if worker.Env[name]["type"] != "text" || worker.Env[name]["value"] != want {
			t.Errorf("%s = %v, want %q", name, worker.Env[name], want)
		}
	}
	var site map[string]any
	if err := json.Unmarshal([]byte(worker.Env["CFGB_SITE"]["value"]), &site); err != nil {
		t.Fatal(err)
	}
	if site["schemaVersion"] != float64(1) || site["contentRoot"] != "src/content" || site["topicsFile"] != "src/data/topics.yaml" ||
		site["linkcardsDir"] != "src/data/linkcards" || site["baseUrl"] != "https://example.invalid" || site["cfgbVersion"] != version.Version ||
		site["title"] != "CFGB Example" || site["image"] != nil {
		t.Fatalf("CFGB_SITE = %v", site)
	}
	if worker.Env[appKeySecret]["type"] != "secret" || worker.Env["ASSETS"]["type"] != "assets" || worker.Env["AI"]["type"] != "ai" {
		t.Fatalf("staged bindings = %v", worker.Env)
	}
	if !strings.Contains(out.String(), "as it is not deployed") || !strings.HasSuffix(out.String(), "deployed editor cfgb-editor to https://edit.example.invalid/\n") {
		t.Fatalf("output = %q", out.String())
	}
}

// cf deploys the settings before it attaches the host name, so a run that
// failed in between leaves the settings without the host.
func TestDeployEditorAttachesAMissingHostName(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, true)
	h.hosts = []string{"old.example.invalid"}
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 1 || !strings.Contains(out.String(), "as it does not serve edit.example.invalid") {
		t.Fatalf("runs = %v, output = %q", h.runs, out.String())
	}
}

// A private key replaces the key even when the editor is up to date.
func TestDeployEditorReplacesTheKey(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, true)
	h.hosts = []string{"edit.example.invalid"}
	writeKey(t, &opts)
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 1 || !strings.Contains(out.String(), "as --private-key was given") {
		t.Fatalf("runs = %v, output = %q", h.runs, out.String())
	}
	sentKey(t, h)
	h.cleanedUp(t)
}

func TestDeployEditorAddsTheKeyToAWorkerWithout(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, false)
	writeKey(t, &opts)
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "as it has no CFGB_APP_PRIVATE_KEY") {
		t.Fatalf("output = %q", out.String())
	}
}

func TestDeployEditorFailures(t *testing.T) {
	t.Run("missing private key", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		opts.PrivateKey = "missing.pem"
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "missing.pem")
		if len(h.runs) != 0 {
			t.Fatal("deployed without the private key")
		}
	})
	t.Run("private key is a directory", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		if err := os.Mkdir(filepath.Join(opts.Dir, "app.pem"), 0o700); err != nil {
			t.Fatal(err)
		}
		opts.PrivateKey = "app.pem"
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "app.pem")
		if len(h.runs) != 0 {
			t.Fatal("deployed with a directory as the private key")
		}
	})
	t.Run("API error", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		t.Setenv("CLOUDFLARE_API_TOKEN", "other-token")
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3,
			"read the editor Worker cfgb-editor: Cloudflare API returned HTTP 403: Authentication error (code 10000)")
		if len(h.runs) != 0 {
			t.Fatal("deployed after an API error")
		}
	})
	t.Run("cf fails", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		writeKey(t, &opts)
		cause := errors.New("upload refused")
		h.deploy = func(*editorHarness) error { return cause }
		err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools)
		exitCode(t, err, 3, "cloudflare deploy-editor")
		if !errors.Is(err, cause) {
			t.Fatalf("error = %v, want %v", err, cause)
		}
		h.cleanedUp(t)
	})
	t.Run("another version after deploying", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		writeKey(t, &opts)
		h.deploy = func(h *editorHarness) error {
			h.bindings = deployedAs(t, opts, true)
			h.bindings[0].Text = "v0.0.1"
			return nil
		}
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3, "runs CFGB v0.0.1")
		h.cleanedUp(t)
	})
	t.Run("no version after deploying", func(t *testing.T) {
		opts, h, client, tools := editorFixture(t, editorConfig)
		writeKey(t, &opts)
		h.deploy = func(h *editorHarness) error {
			h.bindings = deployedAs(t, opts, true)[1:]
			return nil
		}
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3, "has no CFGB_VERSION setting")
		h.cleanedUp(t)
	})
}

func TestDeployEditorKeepsTheKeyWhenTheVersionOrSettingsChange(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, true)
	for i := range h.bindings {
		switch h.bindings[i].Name {
		case "CFGB_VERSION":
			h.bindings[i].Text = "v0.0.1"
		case "CFGB_ACCESS_AUD":
			// A value the API leaves out counts as changed.
			h.bindings[i].Text = ""
		}
	}
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	h.cleanedUp(t)
	if want := []string{"/toolchain/cf", "deploy", "--prebuilt", "--force"}; len(h.runs) != 1 || !slices.Equal(h.runs[0], want) {
		t.Fatalf("cf ran with %v, want %v", h.runs, want)
	}
	if !strings.Contains(out.String(), "as these settings differ: CFGB_VERSION, CFGB_ACCESS_AUD\n") {
		t.Fatalf("output = %q", out.String())
	}
}

func TestDeployEditorReportsADeploymentThatLostTheKey(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = []workerBinding{{Name: appKeySecret, Type: "secret_text"}}
	h.deploy = deployed(t, opts, false)
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3, "E_EDITOR_SECRET")
	if len(h.runs) != 1 {
		t.Fatalf("runs = %v", h.runs)
	}
	h.cleanedUp(t)
}

func TestDeployEditorDryRun(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = []workerBinding{{Name: appKeySecret, Type: "secret_text"}}
	opts.DryRun = true
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 1 || h.runs[0][len(h.runs[0])-1] != "--dry-run" {
		t.Fatalf("runs = %v", h.runs)
	}
	if len(h.requests) != 1 {
		t.Fatalf("a dry run read the Worker again: %v", h.requests)
	}
}

func TestDeployEditorNeedsItsSettingsAndTheEditor(t *testing.T) {
	opts, h, client, tools := editorFixture(t, strings.Replace(editorConfig, "    audience: audience-tag\n", "", 1))
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "editor.access.audience")
	if len(h.requests) != 0 {
		t.Fatalf("requests = %v", h.requests)
	}
	opts, h, client, tools = editorFixture(t, editorConfig)
	exitCode(t, deployEditor(opts, nil, client, tools), 2, "without the editor")
	t.Setenv("CLOUDFLARE_API_TOKEN", "")
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "CLOUDFLARE_API_TOKEN")
	if len(h.requests) != 0 || len(h.runs) != 0 {
		t.Fatalf("requests = %v, runs = %v", h.requests, h.runs)
	}
}

func TestDeployEditorRefusesAnEditorSettingItDoesNotSet(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = []workerBinding{{Name: appKeySecret, Type: "secret_text"}}
	env := releaseEnv()
	env["CFGB_NEW_SETTING"] = map[string]any{"type": "text", "value": "placeholder"}
	exitCode(t, deployEditor(opts, editorArchive(t, env), client, tools), 3, "CFGB_NEW_SETTING")
	if len(h.runs) != 0 {
		t.Fatal("deployed an editor with an unset setting")
	}
}

// The editor's Cloudflare configuration declares the settings that
// deploy-editor fills in, or leaves out for the other GitHub authentication,
// and the secrets of both.
func TestDeployEditorSetsEveryEditorSetting(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "editor", "cloudflare.config.ts"))
	if err != nil {
		t.Fatal(err)
	}
	declared := regexp.MustCompile(`(CFGB_[A-Z_]+): bindings\.text\(`).FindAllStringSubmatch(string(raw), -1)
	if len(declared) == 0 {
		t.Fatal("found no text settings in cloudflare.config.ts")
	}
	for _, yamlText := range []string{editorConfig, userEditorConfig} {
		opts, _, _, _ := editorFixture(t, yamlText)
		_, _, auth := settingsOf(t, opts)
		set := map[string]bool{}
		for _, binding := range deployedAs(t, opts, false) {
			set[binding.Name] = true
		}
		for _, match := range declared {
			if !set[match[1]] && !slices.Contains(auth.unused(), match[1]) {
				t.Errorf("%s: deploy-editor neither sets nor leaves out %s", auth.mode, match[1])
			}
		}
		if !strings.Contains(string(raw), auth.secret+": bindings.secret()") {
			t.Errorf("cloudflare.config.ts does not declare the secret %s", auth.secret)
		}
	}
}

func TestExtractEditorStaysInItsDirectory(t *testing.T) {
	for _, name := range []string{"../outside", "/absolute"} {
		var raw bytes.Buffer
		gz := gzip.NewWriter(&raw)
		tw := tar.NewWriter(gz)
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		if err := extractEditor(raw.Bytes(), filepath.Join(dir, "out")); err == nil || !strings.Contains(err.Error(), "outside") {
			t.Fatalf("%s: error = %v", name, err)
		}
	}
}

// The editor that this build embeds, if any, stages with every setting from
// cfgb.yaml. Release builds embed it; CFGB_REQUIRE_EDITOR=1 requires it.
func TestDeployEditorStagesTheEmbeddedEditor(t *testing.T) {
	archive, err := editorbuild.Archive()
	if err != nil {
		t.Fatal(err)
	}
	if archive == nil {
		if os.Getenv("CFGB_REQUIRE_EDITOR") == "1" {
			t.Fatal("this build has no editor; run scripts/editor-archive.sh")
		}
		t.Skip("this build has no editor")
	}
	for _, yamlText := range []string{editorConfig, userEditorConfig} {
		opts, _, _, _ := editorFixture(t, yamlText)
		cfg, wanted, auth := settingsOf(t, opts)
		upload := t.TempDir()
		if err := writeEditorOutput(archive, upload, cfg, "test-account", wanted, auth); err != nil {
			t.Fatal(err)
		}
		staged := readBuildOutput(t, upload)
		for _, file := range []string{"bundle/index.js", "assets/index.html", "assets/preview.html"} {
			if _, err := os.Stat(filepath.Join(staged.Dir, file)); err != nil {
				t.Error(err)
			}
		}
		if staged.Worker.Name != "cfgb-editor" || !slices.Equal(staged.Worker.Domains, []string{"edit.example.invalid"}) {
			t.Fatalf("staged %s for %v", staged.Worker.Name, staged.Worker.Domains)
		}
		for _, setting := range wanted {
			if staged.Worker.Env[setting.name]["value"] != setting.value {
				t.Errorf("%s = %q, want %q", setting.name, staged.Worker.Env[setting.name]["value"], setting.value)
			}
		}
		for _, name := range auth.unused() {
			if _, ok := staged.Worker.Env[name]; ok {
				t.Errorf("staged %s, which editor.github.auth: %s does not use", name, auth.mode)
			}
		}
		// A deployment without the class would delete everyone's GitHub
		// sign-ins, so every mode declares it.
		if want := map[string]string{"type": "durable-object", "storage": "sqlite"}; !maps.Equal(staged.Worker.Exports["GitHubSignIn"], want) {
			t.Errorf("staged exports %v, want GitHubSignIn %v", staged.Worker.Exports, want)
		}
	}
}

// A failed install reports its cause and removes the toolchain workspace. The
// stub npm refuses every install.
func TestEditorToolchainRemovesWorkspaceAfterFailure(t *testing.T) {
	stubBuildProbes(t)
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	cf, remove, err := editorToolchain(io.Discard, io.Discard)
	var exit *ExitError
	if cf != "" || remove != nil || !errors.As(err, &exit) || exit.Code != 3 || !strings.Contains(err.Error(), "npm") {
		t.Fatalf("editorToolchain = %q, %v", cf, err)
	}
	left, err := os.ReadDir(tmp)
	if err != nil {
		t.Fatal(err)
	}
	if len(left) != 0 {
		t.Fatalf("workspace left behind: %v", left)
	}
}

// Without CLOUDFLARE_API_TOKEN, the command asks for the token and gives it
// to cf.
func TestDeployEditorAsksForTheToken(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	t.Setenv("CLOUDFLARE_API_TOKEN", "")
	writeKey(t, &opts)
	h.deploy = deployed(t, opts, true)
	asked := 0
	opts.AskToken = func() (string, error) { asked++; return "test-token", nil }
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if asked != 1 || !slices.Contains(h.env, "CLOUDFLARE_API_TOKEN=test-token") {
		t.Fatalf("asked %d times, cf env = %v", asked, h.env)
	}
	cause := errors.New("terminal closed")
	opts.AskToken = func() (string, error) { return "", cause }
	err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools)
	exitCode(t, err, 3, "read the Cloudflare API token")
	if !errors.Is(err, cause) {
		t.Fatalf("error = %v, want %v", err, cause)
	}
	opts.AskToken = func() (string, error) { return "", nil }
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "set CLOUDFLARE_API_TOKEN")
}

// Without CLOUDFLARE_ACCOUNT_ID, the command deploys to the one account the
// token reaches.
func TestDeployEditorFindsTheAccount(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	t.Setenv("CLOUDFLARE_ACCOUNT_ID", "")
	writeKey(t, &opts)
	h.deploy = deployed(t, opts, true)
	h.accounts = []map[string]string{{"id": "test-account", "name": "Blog"}}
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.String(), "using Cloudflare account Blog (test-account)\n") ||
		!slices.Contains(h.env, "CLOUDFLARE_ACCOUNT_ID=test-account") || h.staged.Root.Settings.AccountID != "test-account" {
		t.Fatalf("output = %q, cf env = %v, staged account = %q", out.String(), h.env, h.staged.Root.Settings.AccountID)
	}
	for _, accounts := range [][]map[string]string{nil, {{"id": "a"}, {"id": "b"}}} {
		h.accounts = accounts
		runs := len(h.runs)
		exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, fmt.Sprintf("reaches %d Cloudflare accounts; set CLOUDFLARE_ACCOUNT_ID", len(accounts)))
		if len(h.runs) != runs {
			t.Fatal("deployed without an account")
		}
	}
	// A token that may not list accounts can still deploy to a given one.
	t.Setenv("CLOUDFLARE_API_TOKEN", "other-token")
	runs := len(h.runs)
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3,
		"HTTP 403: Authentication error (code 10000); set CLOUDFLARE_ACCOUNT_ID")
	if len(h.runs) != runs {
		t.Fatal("deployed without an account")
	}
}

// writeClientSecret stands for a file holding text, such as the client
// secret that GitHub shows.
func writeClientSecret(t *testing.T, opts *DeployEditorOptions, text string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(opts.Dir, "client-secret"), []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	opts.ClientSecret = "client-secret"
}

func TestDeployEditorWithGitHubSignIn(t *testing.T) {
	opts, h, client, tools := editorFixture(t, userEditorConfig)
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "pass --client-secret FILE")
	if len(h.runs) != 0 {
		t.Fatal("deployed without the client secret")
	}
	writeClientSecret(t, &opts, "client-secret-value\n")
	h.deploy = deployed(t, opts, true)
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if want := map[string]string{clientSecret: "client-secret-value", "mode": "-rw-------"}; !maps.Equal(h.secrets, want) {
		t.Fatalf("cf read secrets %q, want %q", h.secrets, want)
	}
	h.cleanedUp(t)
	env := h.staged.Worker.Env
	if env["CFGB_GITHUB_AUTH"]["value"] != "user" || env["CFGB_CLIENT_ID"]["value"] != "Iv23client" || env[clientSecret]["type"] != "secret" {
		t.Fatalf("staged bindings = %v", env)
	}
	for _, name := range []string{"CFGB_APP_ID", "CFGB_INSTALLATION_ID", appKeySecret} {
		if _, ok := env[name]; ok {
			t.Errorf("staged the installation setting %s", name)
		}
	}
	// A later deployment keeps the secret.
	h.runs = nil
	opts.ClientSecret = ""
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 0 || !strings.Contains(out.String(), "is up to date") {
		t.Fatalf("runs = %v, output = %q", h.runs, out.String())
	}
}

// An editor that moves from the App's installation token to GitHub sign-in
// needs the client secret, even though it has the App's key.
func TestDeployEditorSwitchesToGitHubSignIn(t *testing.T) {
	opts, h, client, tools := editorFixture(t, editorConfig)
	h.bindings = deployedAs(t, opts, true)
	h.hosts = []string{"edit.example.invalid"}
	if err := os.WriteFile(filepath.Join(opts.Dir, "cfgb.yaml"), []byte(testConfig+userEditorConfig), 0o644); err != nil {
		t.Fatal(err)
	}
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "has no CFGB_CLIENT_SECRET")
	writeClientSecret(t, &opts, "client-secret-value")
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "as it has no CFGB_CLIENT_SECRET") {
		t.Fatalf("output = %q", out.String())
	}
}

func TestDeployEditorGitHubAuthFailures(t *testing.T) {
	for _, tc := range []struct {
		name, config string
		setup        func(t *testing.T, opts *DeployEditorOptions)
		want         string
	}{
		{"private key with sign-in", userEditorConfig, writeKey, "--private-key is for editor.github.auth: installation"},
		{"client secret with installation", editorConfig, func(t *testing.T, opts *DeployEditorOptions) {
			writeClientSecret(t, opts, "secret")
		}, "--client-secret is for editor.github.auth: user"},
		{"empty client secret", userEditorConfig, func(t *testing.T, opts *DeployEditorOptions) {
			writeClientSecret(t, opts, "\n")
		}, "is empty"},
		{"missing client ID", strings.Replace(userEditorConfig, "    clientId: Iv23client\n", "", 1), nil, "editor.github.clientId"},
		{"unknown authentication", strings.Replace(userEditorConfig, "auth: user", "auth: oauth", 1), nil, `editor.github.auth is "oauth"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts, h, client, tools := editorFixture(t, tc.config)
			if tc.setup != nil {
				tc.setup(t, &opts)
			}
			exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, tc.want)
			if len(h.runs) != 0 {
				t.Fatalf("deployed: %v", h.runs)
			}
		})
	}
}

// A client secret replaces the secret even when the editor is up to date.
func TestDeployEditorReplacesTheClientSecret(t *testing.T) {
	opts, h, client, tools := editorFixture(t, userEditorConfig)
	h.bindings = deployedAs(t, opts, true)
	h.hosts = []string{"edit.example.invalid"}
	writeClientSecret(t, &opts, "new-secret\n")
	h.deploy = deployed(t, opts, true)
	var out bytes.Buffer
	opts.Stdout = &out
	if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
		t.Fatal(err)
	}
	if len(h.runs) != 1 || !strings.Contains(out.String(), "as --client-secret was given") {
		t.Fatalf("runs = %v, output = %q", h.runs, out.String())
	}
	if want := map[string]string{clientSecret: "new-secret", "mode": "-rw-------"}; !maps.Equal(h.secrets, want) {
		t.Fatalf("cf read secrets %q, want %q", h.secrets, want)
	}
	h.cleanedUp(t)
}

func TestDeployEditorReportsADeploymentThatLostTheClientSecret(t *testing.T) {
	opts, h, client, tools := editorFixture(t, userEditorConfig)
	h.bindings = []workerBinding{{Name: clientSecret, Type: "secret_text"}}
	h.deploy = deployed(t, opts, false)
	exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 3, "has no CFGB_CLIENT_SECRET; deploy again with --client-secret FILE")
	if len(h.runs) != 1 {
		t.Fatalf("runs = %v", h.runs)
	}
	h.cleanedUp(t)
}

// Switching back to the App's installation token reuses the private key
// that the Worker kept from before, and asks for one when it has none.
func TestDeployEditorSwitchesBackToTheInstallation(t *testing.T) {
	for _, kept := range []bool{true, false} {
		opts, h, client, tools := editorFixture(t, userEditorConfig)
		h.bindings = deployedAs(t, opts, true)
		if kept {
			h.bindings = append(h.bindings, workerBinding{Name: appKeySecret, Type: "secret_text"})
		}
		h.hosts = []string{"edit.example.invalid"}
		if err := os.WriteFile(filepath.Join(opts.Dir, "cfgb.yaml"), []byte(testConfig+editorConfig), 0o644); err != nil {
			t.Fatal(err)
		}
		if !kept {
			exitCode(t, deployEditor(opts, editorArchive(t, releaseEnv()), client, tools), 2, "has no CFGB_APP_PRIVATE_KEY; pass --private-key FILE")
			continue
		}
		h.deploy = deployed(t, opts, true)
		var out bytes.Buffer
		opts.Stdout = &out
		if err := deployEditor(opts, editorArchive(t, releaseEnv()), client, tools); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "these settings differ: CFGB_GITHUB_AUTH") || len(h.secrets) != 0 {
			t.Fatalf("output = %q, secrets = %v", out.String(), h.secrets)
		}
		h.cleanedUp(t)
	}
}
