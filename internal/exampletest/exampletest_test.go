package exampletest

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFind(t *testing.T) {
	workspace := t.TempDir()
	module := filepath.Join(workspace, "cfgb")
	if err := os.Mkdir(module, 0o755); err != nil {
		t.Fatal(err)
	}
	if got, err := find(module); err != nil || got != "" {
		t.Fatalf("find without a checkout = %q, %v", got, err)
	}

	nested := filepath.Join(module, "cfgb-example")
	if err := os.Mkdir(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "cfgb.yaml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := find(module); err != nil || got != nested {
		t.Fatalf("find = %q, %v, want %q", got, err, nested)
	}

	// A sibling whose cfgb.yaml cannot be inspected is an error, not a
	// missing checkout that would fall through to the nested one.
	sibling := filepath.Join(workspace, "cfgb-example")
	if err := os.Mkdir(sibling, 0o755); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(sibling, "cfgb.yaml")
	if err := os.Symlink("cfgb.yaml", config); err != nil {
		t.Fatal(err)
	}
	got, err := find(module)
	if err == nil || !strings.Contains(err.Error(), config) {
		t.Fatalf("find with a symlink loop = %q, %v", got, err)
	}
}
