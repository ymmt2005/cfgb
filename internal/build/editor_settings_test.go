package build

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/ymmt2005/cfgb/internal/version"
)

func TestEditorSettings(t *testing.T) {
	_, repo := testRepo(t)
	dir := filepath.Join(repo, "settings")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Paths are relative to the selected file and become repository paths.
	config := strings.Replace(testConfig, "locales:", "content:\n  root: ../posts\nlocales:", 1)
	config = strings.Replace(config, "  baseUrl:", "  image: ../brand/mark.svg\n  baseUrl:", 1)
	if err := os.WriteFile(filepath.Join(dir, "blog.yaml"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := EditorSettings(repo, "settings/blog.yaml", &out); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(out.String(), "}\n") || strings.Count(out.String(), "\n") != 1 {
		t.Fatalf("output = %q", out.String())
	}
	var got editorSiteJSON
	if err := json.Unmarshal([]byte(out.String()), &got); err != nil {
		t.Fatal(err)
	}
	want := editorSiteJSON{
		SchemaVersion: 1, CFGBVersion: version.Version, Title: "CFGB Example", Image: "brand/mark.svg", BaseURL: "https://example.invalid",
		ContentRoot: "posts", TopicsFile: "settings/src/data/topics.yaml", LinkcardsDir: "settings/src/data/linkcards",
		Locales: map[string]localeJSON{"ja": {Label: "日本語"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("settings = %+v, want %+v", got, want)
	}
}

func TestEditorSettingsFailures(t *testing.T) {
	_, repo := testRepo(t)
	var exit *ExitError
	if err := EditorSettings(repo, "missing.yaml", &strings.Builder{}); !errors.As(err, &exit) || exit.Code != 3 {
		t.Fatalf("missing configuration: %v", err)
	}
	cause := errors.New("stdout closed")
	err := EditorSettings(repo, "", &failingWriteCloser{writeErr: cause})
	if !errors.As(err, &exit) || exit.Code != 3 || !errors.Is(err, cause) {
		t.Fatalf("failed write: %v", err)
	}
}
