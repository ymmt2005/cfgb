package build

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// Exercise the real pinned cf on the artifact produced by the corpus.
// No upload credentials are needed and no remote deployment is performed.
func checkExampleDeployDryRun(t *testing.T, artifact string) {
	t.Helper()
	_, repo := testRepo(t)
	if _, err := output("git", "-C", repo, "checkout", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CFGB_CF_WORKER_NAME", "cfgb-deploy-acceptance")
	t.Setenv("CLOUDFLARE_ACCOUNT_ID", "00000000000000000000000000000000")
	t.Setenv("CLOUDFLARE_API_TOKEN", "")
	// cf hands a command to any other cf package that Node resolves from its
	// working directory. The upload directory is outside the toolchain
	// workspace, so offer a different cf there; the pinned cf must still run.
	other := filepath.Join(t.TempDir(), "cf")
	if err := os.MkdirAll(filepath.Join(other, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other, "package.json"), []byte(`{"name":"cf","version":"0.0.0-other","bin":{"cf":"bin/cf.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other, "bin", "cf.js"), []byte(`console.error("another cf ran"); process.exit(1);`), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NODE_PATH", filepath.Dir(other))
	page := filepath.Join(artifact, "site", "en", "index.html")
	data, err := os.ReadFile(page)
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, []byte("\n<!-- operator edit before upload -->\n")...)
	if err := os.WriteFile(page, data, 0o644); err != nil {
		t.Fatal(err)
	}
	before := deployArtifactBytes(t, artifact)
	var stdout, stderr bytes.Buffer
	var uploadDir string
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate deployment runtime helper")
	}
	helper := filepath.Join(filepath.Dir(thisFile), "..", "..", "renderer", "tests", "helpers", "deploy-runtime.mjs")
	run := func(dir string, out, errOut io.Writer, extra []string, name string, args ...string) error {
		if len(args) < 2 || args[1] != "deploy" {
			return command(dir, out, errOut, extra, name, args...)
		}
		uploadDir = dir
		manifest, err := readDeployManifest(artifact)
		if err != nil {
			return err
		}
		prefix, err := siteBasePath(manifest.BaseURL)
		if err != nil {
			return err
		}
		staged := readBuildOutput(t, dir)
		got, err := os.ReadFile(filepath.Join(staged.Dir, "assets", strings.TrimPrefix(prefix, "/"), "en", "index.html"))
		if err != nil {
			return err
		}
		if !bytes.Equal(got, data) {
			t.Fatal("cf did not receive the operator-edited page")
		}
		if err := command(dir, out, errOut, extra, name, args...); err != nil {
			return err
		}
		// Preview stages the same bytes with preview settings. cf's preview dry
		// run checks only its arguments; run it on that Build Output anyway.
		cfgFile, err := LoadConfig(repo, "")
		if err != nil {
			return err
		}
		previewDir := filepath.Join(dir, "preview")
		if err := os.Mkdir(previewDir, 0o700); err != nil {
			return err
		}
		if err := writeBuildOutput(cfgFile, manifest, artifact, previewDir, os.Getenv("CFGB_CF_WORKER_NAME"), os.Getenv("CLOUDFLARE_ACCOUNT_ID"), true); err != nil {
			return err
		}
		if err := command(previewDir, out, errOut, extra, name, args[0], "previews", "deploy", "--prebuilt", "--preview-name", "acceptance", "--dry-run"); err != nil {
			return err
		}
		// Exercise the readiness expectations against the actual Worker and
		// Static Assets router, including static fallback entry/alias files.
		// args[0] is <renderer>/node_modules/cf/bin/cf.
		modules := filepath.Dir(filepath.Dir(filepath.Dir(args[0])))
		helperArgs := []string{helper, modules, filepath.Join(dir, filepath.FromSlash(buildOutputDir)), prefix}
		probes, err := previewProbes(artifact, manifest.BaseURL)
		if err != nil {
			return err
		}
		var plan []map[string]any
		for _, probe := range probes {
			plan = append(plan, map[string]any{"path": (&url.URL{Path: probe.path}).String(), "status": probe.status, "locations": probe.locations, "hash": hex.EncodeToString(probe.hash[:])})
		}
		planRaw, err := json.Marshal(plan)
		if err != nil {
			return err
		}
		planPath := filepath.Join(dir, "preview-probes.json")
		if err := os.WriteFile(planPath, planRaw, 0o600); err != nil {
			return err
		}
		helperArgs = append(helperArgs, "--preview-probes", planPath)
		if os.Getenv("CFGB_REQUIRE_SEARCH") == "1" {
			// This CI job installs Playwright/Chromium and requires actual
			// browser navigation as well as the search corpus.
			helperArgs = append(helperArgs, "--browser-navigation")
		}
		if err := command(dir, out, errOut, extra, "node", helperArgs...); err != nil {
			return err
		}
		if prefix != "" {
			return command(dir, out, errOut, extra, "node", append(helperArgs, "--worker-first")...)
		}
		return nil
	}
	if err := deploy(DeployOptions{Dir: repo, From: artifact, DryRun: true, Stdout: &stdout, Stderr: &stderr}, run); err != nil {
		t.Fatalf("real cf dry run: %v\n%s\n%s", err, &stdout, &stderr)
	}
	if !strings.Contains(stderr.String(), "--dry-run: exiting now") {
		t.Fatalf("cf did not complete a dry run: %s", &stderr)
	}
	if !maps.Equal(before, deployArtifactBytes(t, artifact)) {
		t.Fatal("cf dry run changed the supplied artifact")
	}
	if _, err := os.Stat(uploadDir); !os.IsNotExist(err) {
		t.Fatalf("upload workspace remained: %v", err)
	}
}

func deployArtifactBytes(t *testing.T, artifact string) map[string][sha256.Size]byte {
	t.Helper()
	files := map[string][sha256.Size]byte{}
	if err := filepath.WalkDir(artifact, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files[path] = sha256.Sum256(raw)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return files
}
