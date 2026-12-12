// Package exampletest locates the cfgb-example checkout for acceptance tests.
package exampletest

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Root returns the cfgb-example checkout named by CFGB_EXAMPLE, or a sibling
// or nested cfgb-example checkout of this module. Without one, the test fails
// when CFGB_REQUIRE_EXAMPLE=1 (as in CI) and is skipped otherwise. A candidate
// that cannot be inspected fails the test.
func Root(t testing.TB) string {
	t.Helper()
	if value := os.Getenv("CFGB_EXAMPLE"); value != "" {
		return value
	}
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate exampletest source file")
	}
	root, err := find(filepath.Join(filepath.Dir(file), "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if root != "" {
		return root
	}
	if os.Getenv("CFGB_REQUIRE_EXAMPLE") == "1" {
		t.Fatal("cfgb-example checkout was not found")
	}
	t.Skip("cfgb-example checkout was not found")
	return ""
}

// find returns the first candidate checkout next to or inside module that has
// a cfgb.yaml, or "" when none exists.
func find(module string) (string, error) {
	for _, rel := range []string{filepath.Join("..", "cfgb-example"), "cfgb-example"} {
		candidate := filepath.Clean(filepath.Join(module, rel))
		config := filepath.Join(candidate, "cfgb.yaml")
		_, err := os.Stat(config)
		if err == nil {
			return candidate, nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("inspect cfgb-example checkout: %w", err)
		}
	}
	return "", nil
}
