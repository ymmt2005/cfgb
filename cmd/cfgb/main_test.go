package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	cfgb "github.com/ymmt2005/cfgb"
	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/version"
)

type failingWriter struct {
	err error
}

func (w failingWriter) Write([]byte) (int, error) { return 0, w.err }

func TestCLIOutputErrorsFailIncludingFrameworkHelp(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	broken := errors.New("output unavailable")
	for _, args := range [][]string{{"version"}, {"--version"}, {"build", "--version"}, {"deploy", "--version"}, {"--help"}, {"build", "--help"}, {"deploy", "--help"}, {"help", "build"}, {"import", "hatena", "inventory", "--help"}, {"import", "hatena", "plan", "--help"}, {"import", "hatena", "apply", "--help"}} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			var stderr bytes.Buffer
			if code := run(args, failingWriter{broken}, &stderr); code != 3 || !strings.Contains(stderr.String(), broken.Error()) {
				t.Fatalf("exit=%d stderr=%q", code, &stderr)
			}
		})
	}
	if code := run([]string{"unknown"}, io.Discard, failingWriter{broken}); code != 3 {
		t.Fatalf("failed diagnostic write: exit=%d", code)
	}
}

func TestImportCommandsRequireAnImplementedSubcommand(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"import"}, "a source is required"},
		{[]string{"import", "nothatena"}, `unknown command "nothatena" for "cfgb import"`},
		{[]string{"import", "hatena"}, "a command is required"},
		{[]string{"import", "hatena", "mark-moved"}, `unknown command "mark-moved" for "cfgb import hatena"`},
		{[]string{"import", "hatena", "apply"}, "requires --plan DIR"},
		{[]string{"import", "hatena", "plan", "--out", "plan"}, "requires --input DIR"},
		{[]string{"import", "hatena", "plan", "--input", "snapshot"}, "requires --out DIR"},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run(tc.args, &stdout, &stderr); code != 2 || !strings.Contains(stderr.String(), tc.want) {
				t.Fatalf("exit=%d stderr=%q", code, &stderr)
			}
		})
	}
	for _, args := range [][]string{{"import", "--version"}, {"import", "hatena", "-v"}, {"import", "hatena", "inventory", "--version"}, {"import", "hatena", "plan", "--version"}, {"import", "hatena", "apply", "--version"}} {
		var stdout, stderr bytes.Buffer
		if code := run(args, &stdout, &stderr); code != 0 || stdout.String() != "cfgb "+version.Version+"\n" {
			t.Errorf("%q: exit=%d stdout=%q stderr=%q", args, code, &stdout, &stderr)
		}
	}
}

// TestHatenaPlanPaths checks that plan resolves --input relative to the
// selected cfgb.yaml, not the working directory.
func TestHatenaPlanPaths(t *testing.T) {
	repo := t.TempDir()
	config := filepath.Join(repo, "cfgb.yaml")
	if err := os.WriteFile(config, []byte("schemaVersion: 1\nsite:\n  baseUrl: https://example.invalid\n  defaultLocale: ja\nlocales:\n  ja: {label: 日本語}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := run([]string{"--config", config, "import", "hatena", "plan", "--input", "snapshot", "--out", "plan"}, &stdout, &stderr)
	want := filepath.Join(repo, "snapshot") + " has no inventory.json"
	if code != 1 || !strings.Contains(stderr.String(), want) {
		t.Fatalf("exit=%d stderr=%q, want %q", code, &stderr, want)
	}
}

// TestHatenaApplyPaths checks that apply resolves --plan relative to the
// selected cfgb.yaml.
func TestHatenaApplyPaths(t *testing.T) {
	repo := t.TempDir()
	config := filepath.Join(repo, "cfgb.yaml")
	if err := os.WriteFile(config, []byte("schemaVersion: 1\nsite:\n  baseUrl: https://example.invalid\n  defaultLocale: ja\nlocales:\n  ja: {label: 日本語}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := run([]string{"--config", config, "import", "hatena", "apply", "--plan", "plan"}, &stdout, &stderr)
	want := filepath.Join(repo, "plan") + " has no plan.json"
	if code != 1 || !strings.Contains(stderr.String(), want) {
		t.Fatalf("exit=%d stderr=%q, want %q", code, &stderr, want)
	}
}

// TestHatenaInventoryFlags checks that flags and credentials reach the
// inventory, using only failures that occur before any network request.
func TestHatenaInventoryFlags(t *testing.T) {
	newOutput := func(t *testing.T) (string, string) {
		out := filepath.Join(t.TempDir(), "snapshot")
		marker := filepath.Join(out, "marker")
		if err := os.MkdirAll(out, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(marker, []byte("keep"), 0o644); err != nil {
			t.Fatal(err)
		}
		return out, marker
	}
	execute := func(stdin io.Reader, stdout io.Writer, args ...string) (string, error) {
		var stderr bytes.Buffer
		cmd := newRootCommand(build.Run)
		cmd.SetIn(stdin)
		cmd.SetOut(stdout)
		cmd.SetErr(&stderr)
		cmd.SetArgs(append([]string{"import", "hatena", "inventory"}, args...))
		err := cmd.Execute()
		return stderr.String(), err
	}

	t.Run("credentials from the environment", func(t *testing.T) {
		t.Setenv("CFGB_HATENA_USER", "")
		t.Setenv("CFGB_HATENA_API_KEY", "")
		out, marker := newOutput(t)
		_, err := execute(strings.NewReader(""), io.Discard, "--blog", "ja=example.hatenablog.com", "--out", out, "-f")
		if err == nil || !strings.Contains(err.Error(), "E_HATENA_CREDENTIALS") {
			t.Fatalf("err = %v", err)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Errorf("output was touched: %v", err)
		}
	})

	t.Setenv("CFGB_HATENA_USER", "synthetic-user")
	t.Setenv("CFGB_HATENA_API_KEY", "synthetic-key")
	t.Run("blog values", func(t *testing.T) {
		out, marker := newOutput(t)
		_, err := execute(strings.NewReader(""), io.Discard, "--blog", "ja=example.hatenablog.com", "--blog", "bad", "--out", out, "-f")
		if err == nil || !strings.Contains(err.Error(), `--blog "bad": want LOCALE=BLOG_ID`) {
			t.Fatalf("err = %v", err)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Errorf("output was touched: %v", err)
		}
	})
	t.Run("missing out", func(t *testing.T) {
		_, err := execute(strings.NewReader(""), io.Discard, "--blog", "ja=example.hatenablog.com")
		if err == nil || !strings.Contains(err.Error(), "requires --out DIR") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("without force", func(t *testing.T) {
		out, marker := newOutput(t)
		stderr, err := execute(strings.NewReader(""), io.Discard, "--blog", "ja=example.hatenablog.com", "--out", out)
		if err == nil || !strings.Contains(err.Error(), "inventory cancelled") || !strings.Contains(stderr, "will be removed") {
			t.Fatalf("err = %v, stderr = %q", err, stderr)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Errorf("cancelled output was touched: %v", err)
		}
	})
	// With --force the output is replaced without a prompt; the failing
	// first progress line then stops the run before any request.
	for _, flag := range []string{"--force", "-f"} {
		t.Run(flag, func(t *testing.T) {
			out, marker := newOutput(t)
			stderr, err := execute(strings.NewReader(""), failingWriter{errors.New("stdout closed")}, "--blog", "ja=example.hatenablog.com", "--out", out, flag)
			if err == nil || !strings.Contains(err.Error(), "write inventory progress: stdout closed") || strings.Contains(stderr, "will be removed") {
				t.Fatalf("err = %v, stderr = %q", err, stderr)
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Errorf("forced output was not replaced: %v", err)
			}
		})
	}
}

func TestVersion(t *testing.T) {
	var out, err bytes.Buffer
	if code := run([]string{"version"}, &out, &err); code != 0 {
		t.Fatalf("exit %d: %s", code, err.String())
	}
	want := "cfgb " + version.Version + "\n"
	if out.String() != want {
		t.Fatalf("got %q, want %q", out.String(), want)
	}
}

func TestGlobalConfigAndBuildFlags(t *testing.T) {
	for _, args := range [][]string{
		{"--config", "settings/site.yaml", "build", "--out", "output"},
		{"build", "--config", "settings/site.yaml", "--out", "output"},
		{"build", "--out=output", "--config=settings/site.yaml"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			calls := 0
			cmd := newRootCommand(func(opts build.Options) error {
				calls++
				cwd, err := os.Getwd()
				if err != nil {
					t.Fatal(err)
				}
				if opts.Dir != cwd || opts.Config != "settings/site.yaml" || opts.Out != "output" {
					t.Fatalf("options = %+v", opts)
				}
				if opts.Stdout != &stdout || opts.Stderr != &stderr {
					t.Fatal("command did not forward its output streams")
				}
				return nil
			})
			cmd.SetArgs(args)
			cmd.SetOut(&stdout)
			cmd.SetErr(&stderr)
			if err := cmd.Execute(); err != nil || calls != 1 {
				t.Fatalf("Execute = %v, calls = %d", err, calls)
			}
		})
	}
}

func TestBuildForceFlagsAndInput(t *testing.T) {
	for _, args := range [][]string{{"build"}, {"build", "--force"}, {"build", "-f"}, {"build", "--force=false"}} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			input := strings.NewReader("yes\n")
			called := false
			cmd := newRootCommand(func(opts build.Options) error {
				called = true
				wantForce := len(args) == 2 && args[1] != "--force=false"
				if opts.Force != wantForce || opts.Stdin != input {
					t.Fatalf("force/input not forwarded: %+v", opts)
				}
				return nil
			})
			cmd.SetArgs(args)
			cmd.SetIn(input)
			if err := cmd.Execute(); err != nil || !called {
				t.Fatalf("Execute = %v, called = %t", err, called)
			}
		})
	}
}

func TestCLIHelpVersionAndUsage(t *testing.T) {
	// Neither help nor version may load configuration or probe Node.
	t.Setenv("PATH", t.TempDir())
	for _, tc := range []struct {
		args []string
		exit int
		text string
	}{
		{[]string{"--version"}, 0, "cfgb " + version.Version},
		{[]string{"-v"}, 0, "cfgb " + version.Version},
		{[]string{"build", "--version"}, 0, "cfgb " + version.Version},
		{[]string{"--config", "missing.yaml", "build", "--version"}, 0, "cfgb " + version.Version},
		{[]string{"--help"}, 0, "--config"},
		{[]string{"build", "--help"}, 0, "--out"},
		{[]string{"help", "build"}, 0, "--config"},
		{nil, 2, "command is required"},
		{[]string{"--config"}, 2, "flag needs an argument"},
		{[]string{"build", "--config="}, 2, "nonempty file path"},
		{[]string{"build", "--out"}, 2, "flag needs an argument"},
		{[]string{"build", "extra"}, 2, "unknown command"},
		{[]string{"version", "extra"}, 2, "unknown command"},
		{[]string{"build", "--unknown"}, 2, "unknown flag"},
		{[]string{"deploy"}, 2, "--from DIR is required"},
		{[]string{"deploy", "--help"}, 0, "--dry-run"},
		{[]string{"deploy", "--version"}, 0, "cfgb " + version.Version},
		{[]string{"deploy", "--from"}, 2, "flag needs an argument"},
		{[]string{"deploy", "--from="}, 2, "--from DIR is required"},
		{[]string{"deploy-editor", "--help"}, 0, "--secrets-file"},
		{[]string{"deploy-editor", "--version"}, 0, "cfgb " + version.Version},
		{[]string{"deploy-editor", "extra"}, 2, "unknown command"},
		{[]string{"deploy-editor", "--secrets-file"}, 2, "flag needs an argument"},
		{[]string{"editor-settings", "--help"}, 0, "--config"},
		{[]string{"editor-settings", "--version"}, 0, "cfgb " + version.Version},
		{[]string{"editor-settings", "extra"}, 2, "unknown command"},
	} {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			var out, err bytes.Buffer
			if got := run(tc.args, &out, &err); got != tc.exit {
				t.Fatalf("exit = %d, want %d: stdout=%q stderr=%q", got, tc.exit, &out, &err)
			}
			output := out.String()
			if tc.exit != 0 {
				output = err.String()
				if out.Len() != 0 || strings.Contains(output, "Usage:") {
					t.Fatalf("error was mixed with help: stdout=%q stderr=%q", &out, &err)
				}
			} else if err.Len() != 0 {
				t.Fatalf("success wrote stderr: %q", &err)
			}
			if !strings.Contains(output, tc.text) {
				t.Fatalf("output = %q, want %q", output, tc.text)
			}
		})
	}
}

func TestCLIUsesSelectedConfiguration(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	dir := t.TempDir()
	file := filepath.Join(dir, "alternate.yaml")
	if err := os.WriteFile(file, []byte("schemaVersion: wrong\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, stderr bytes.Buffer
	for _, args := range [][]string{{"build", "--config", file}, {"deploy", "--config", file, "--from", "dist", "--dry-run"}} {
		if code := run(args, &out, &stderr); code != 2 || !strings.Contains(stderr.String(), "schemaVersion") {
			t.Fatalf("exit=%d stdout=%q stderr=%q", code, &out, &stderr)
		}
		out.Reset()
		stderr.Reset()
	}
}

func TestCLIInvocationDoesNotRetainFlags(t *testing.T) {
	var out, stderr bytes.Buffer
	if code := run([]string{"--version"}, &out, &stderr); code != 0 {
		t.Fatal(code)
	}
	out.Reset()
	stderr.Reset()
	if code := run(nil, &out, &stderr); code != 2 || out.Len() != 0 {
		t.Fatalf("second invocation reused version flag: exit=%d stdout=%q stderr=%q", code, &out, &stderr)
	}
}

func TestUnknownCommand(t *testing.T) {
	var out, err bytes.Buffer
	if code := run([]string{"unknown-command"}, &out, &err); code != 2 {
		t.Fatalf("exit %d, want 2", code)
	}
}

func TestEmbeddedAssets(t *testing.T) {
	for _, name := range []string{
		"schemas/cfgb.schema.json",
		"schemas/article.schema.json",
		"renderer/package.json",
		"renderer/package-lock.json",
		"renderer/astro.config.mjs",
		"renderer/src/content.config.ts",
	} {
		if _, err := cfgb.FS.ReadFile(name); err != nil {
			t.Errorf("missing embedded %s: %v", name, err)
		}
	}
}

func TestBuildDeletedWorkingDirectoryIsIOFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not permit removing the working directory")
	}
	dir := t.TempDir()
	t.Chdir(dir)
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := run([]string{"build"}, &stdout, &stderr); code != 3 || stdout.Len() != 0 || stderr.Len() == 0 {
		t.Fatalf("deleted cwd: exit=%d stdout=%q stderr=%q", code, &stdout, &stderr)
	}
}

func TestPreviewCommandArguments(t *testing.T) {
	for _, args := range [][]string{{"preview"}, {"preview", "--from", ""}, {"preview", "--from", "dist", "extra"}} {
		var out, stderr bytes.Buffer
		if code := run(args, &out, &stderr); code != 2 || out.Len() != 0 {
			t.Fatalf("%v: exit=%d stdout=%q stderr=%q", args, code, &out, &stderr)
		}
	}
	var out, stderr bytes.Buffer
	if code := run([]string{"preview", "--help"}, &out, &stderr); code != 0 || !strings.Contains(out.String(), "--dry-run") || !strings.Contains(out.String(), "--from") {
		t.Fatalf("preview help: exit=%d %s %s", code, &out, &stderr)
	}
}
