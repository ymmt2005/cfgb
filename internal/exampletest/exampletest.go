// Package exampletest locates the cfgb-example checkout for acceptance tests.
package exampletest

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Root returns the cfgb-example checkout named by CFGB_EXAMPLE, or a sibling
// or nested cfgb-example checkout of this module. Without one, the test fails
// when CFGB_REQUIRE_EXAMPLE=1 (as in CI) and is skipped otherwise.
func Root(t testing.TB) string {
	t.Helper()
	if value := os.Getenv("CFGB_EXAMPLE"); value != "" {
		return value
	}
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate exampletest source file")
	}
	module := filepath.Join(filepath.Dir(file), "..", "..")
	for _, rel := range []string{filepath.Join("..", "cfgb-example"), "cfgb-example"} {
		candidate := filepath.Clean(filepath.Join(module, rel))
		if _, err := os.Stat(filepath.Join(candidate, "cfgb.yaml")); err == nil {
			return candidate
		}
	}
	if os.Getenv("CFGB_REQUIRE_EXAMPLE") == "1" {
		t.Fatal("cfgb-example checkout was not found")
	}
	t.Skip("cfgb-example checkout was not found")
	return ""
}
