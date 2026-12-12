package hatena

import (
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ymmt2005/cfgb/internal/build"
)

// TestExampleHatenaPlan plans the synthetic corpus with its reviewed decisions
// through the installed renderer, and compares the proposed articles with the
// expected migrated site. It needs Node.js and npm or pnpm, like build.
func TestExampleHatenaPlan(t *testing.T) {
	fixtures, dir, _ := exampleSnapshot(t)
	convert := exampleConverter(t)
	if err := os.WriteFile(filepath.Join(dir, "cfgb.yaml"), []byte(planConfig), 0o644); err != nil {
		t.Fatal(err)
	}
	out := examplePlan(t, dir, filepath.Join(dir, "snapshot"), fixtures, convert)
	p := readPlan(t, out)

	// Every expected article file is proposed byte for byte.
	expected := filepath.Join(fixtures, "expected", "site", "src", "content")
	err := filepath.WalkDir(expected, func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(expected, name)
		if err != nil {
			return err
		}
		want, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		if got := readOutput(t, out, filepath.Join("content", rel)); got != string(want) {
			t.Errorf("%s =\n%s\nwant\n%s", rel, got, want)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	var urlMap []URLMapRow
	readJSON(t, filepath.Join(fixtures, "expected", "url-map.json"), &urlMap)
	for _, want := range urlMap {
		i := slices.IndexFunc(p.URLMap, func(row URLMapRow) bool { return row.SourceURL == want.SourceURL })
		if i < 0 || p.URLMap[i].TargetURL != want.TargetURL || !mapsEqual(p.URLMap[i].Fragments, want.Fragments) {
			t.Errorf("url map row for %s = %+v, want %+v", want.SourceURL, p.URLMap, want)
		}
	}

	// Entries outside the expected site are the draft and the entries whose
	// source format needs a human conversion.
	var report struct {
		RequiresConversionReview []string `json:"requiresConversionReview"`
		ExcludedDrafts           []string `json:"excludedDrafts"`
	}
	readJSON(t, filepath.Join(fixtures, "expected", "review-report.json"), &report)
	var excluded []string
	for _, e := range p.Excluded {
		excluded = append(excluded, e.SourceID)
	}
	if !slices.Equal(excluded, report.ExcludedDrafts) {
		t.Errorf("excluded = %q, want %q", excluded, report.ExcludedDrafts)
	}
	for _, id := range report.RequiresConversionReview {
		found := false
		for _, a := range p.Articles {
			for _, v := range a.Variants {
				if v.SourceID == id {
					found = slices.ContainsFunc(v.Findings, func(f Finding) bool {
						return f.Level == "review" && (f.Code == "html-source" || f.Code == "unsupported-syntax")
					})
				}
			}
		}
		if !found {
			t.Errorf("%s has no conversion review finding", id)
		}
	}
	if len(p.Blockers) != 0 {
		t.Errorf("blockers = %+v", p.Blockers)
	}
	if review := readOutput(t, out, "review.md"); !strings.Contains(review, "synthetic-ja-html") && !strings.Contains(review, "HTML conversion review") {
		t.Errorf("review.md does not list the HTML entry:\n%s", review)
	}

	// Plan, with its own renderer, accepts omitted output streams. Without
	// decisions no image is owned, so nothing is fetched.
	t.Run("default streams", func(t *testing.T) {
		if err := Plan(PlanOptions{Dir: dir, Config: filepath.Join(dir, "cfgb.yaml"), Input: "snapshot", Out: filepath.Join(dir, "plan-defaults"), Force: true}); err != nil {
			t.Fatal(err)
		}
	})
}

// exampleConverter installs the renderer once for a test and returns its
// migration script runner. Without Node.js or a package manager the test is
// skipped unless CFGB_REQUIRE_EXAMPLE=1.
func exampleConverter(t *testing.T) func(mode string, job, result any) error {
	t.Helper()
	renderer, err := build.PrepareRenderer(io.Discard, io.Discard)
	if err != nil {
		var exit *build.ExitError
		if errors.As(err, &exit) && exit.Code == 2 && os.Getenv("CFGB_REQUIRE_EXAMPLE") != "1" {
			t.Skipf("renderer toolchain unavailable: %v", err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := renderer.Remove(); err != nil {
			t.Error(err)
		}
	})
	return func(mode string, job, result any) error { return runConverter(renderer, io.Discard, mode, job, result) }
}

// examplePlan plans snapshot for the repository at repo with the corpus
// decisions and its owned image, and returns the plan directory.
func examplePlan(t *testing.T, repo, snapshot, fixtures string, convert func(mode string, job, result any) error) string {
	t.Helper()
	asset, err := os.ReadFile(filepath.Join(fixtures, "input", "shared.png"))
	if err != nil {
		t.Fatal(err)
	}
	assets := newFakeServer()
	assets.ok("https://assets.example.invalid/owned/shared.png", string(asset))
	out := filepath.Join(repo, "plan")
	err = plan(PlanOptions{
		Dir: repo, Config: filepath.Join(repo, "cfgb.yaml"), Input: snapshot, Decisions: filepath.Join(fixtures, "decisions"), Out: out, Force: true,
	}, planEnv{convert: convert, client: &http.Client{Transport: assets}})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func mapsEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}
