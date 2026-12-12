package hatena

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// conflictCase is one entry of the corpus input/conflict-inputs.json.
type conflictCase struct {
	ID             string         `json:"id"`
	SourceBody     string         `json:"sourceBody"`
	ObservedTarget string         `json:"observedTarget"`
	ProposedTarget string         `json:"proposedTarget"`
	PriorEntry     *ManifestEntry `json:"priorEntry"`
	ExpectedReport string         `json:"expectedReport"`
}

// TestExampleHatenaApply replays the corpus restart and conflict scenarios
// through plan and apply with the installed renderer. The expected site
// holds the publishable variants; the entries that need conversion review
// are applied too, with their findings in the plan.
func TestExampleHatenaApply(t *testing.T) {
	fixtures, dir, _ := exampleSnapshot(t)
	convert := exampleConverter(t)
	var inputs struct {
		SchemaVersion int            `json:"schemaVersion"`
		Cases         []conflictCase `json:"cases"`
	}
	readJSON(t, filepath.Join(fixtures, "input", "conflict-inputs.json"), &inputs)
	cases := map[string]conflictCase{}
	for _, c := range inputs.Cases {
		cases[c.ID] = c
	}
	expectedSite := filepath.Join(fixtures, "expected", "site")
	var expectedManifest Manifest
	readJSON(t, filepath.Join(expectedSite, filepath.FromSlash(ManifestPath)), &expectedManifest)
	jaIntro := filepath.Join("src", "content", "posts", "2020", "2020-01-02-imported-intro", "ja.md")
	sidecarPath := filepath.Join("src", "content", "posts", "2020", "2020-01-02-imported-intro", ".cfgb.json")

	// newRepo returns a content repository and a private copy of the snapshot.
	newRepo := func(t *testing.T) (repo, snapshot string) {
		repo = t.TempDir()
		putFile(t, filepath.Join(repo, "cfgb.yaml"), planConfig)
		snapshot = filepath.Join(t.TempDir(), "snapshot")
		if err := os.CopyFS(snapshot, os.DirFS(filepath.Join(dir, "snapshot"))); err != nil {
			t.Fatal(err)
		}
		return repo, snapshot
	}
	checkSite := func(t *testing.T, repo string) {
		t.Helper()
		err := filepath.WalkDir(filepath.Join(expectedSite, "src"), func(name string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			rel, err := filepath.Rel(expectedSite, name)
			if err != nil {
				return err
			}
			if got, want := readFile(t, filepath.Join(repo, rel)), readFile(t, name); got != want {
				t.Errorf("%s =\n%s\nwant\n%s", rel, got, want)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		m := readManifest(t, repo)
		for _, want := range expectedManifest.Entries {
			if m[want.SourceID] != want {
				t.Errorf("manifest entry %s = %+v, want %+v", want.SourceID, m[want.SourceID], want)
			}
		}
		// The shared image is stored once.
		assets, err := os.ReadDir(filepath.Join(repo, "src", "content", "posts", "2020", "2020-01-02-imported-intro", "assets"))
		if err != nil || len(assets) != 1 {
			t.Errorf("assets = %v, %v", assets, err)
		}
	}
	checkReport := func(t *testing.T, repo string, c conflictCase) {
		t.Helper()
		var got, want ConflictReport
		readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &got)
		readJSON(t, filepath.Join(fixtures, "input", filepath.FromSlash(c.ExpectedReport)), &want)
		if len(got.Conflicts) != len(want.Conflicts) || got.Conflicts[0] != want.Conflicts[0] {
			t.Errorf("conflicts = %+v\nwant %+v", got.Conflicts, want.Conflicts)
		}
	}

	t.Run("initial import and identical rerun", func(t *testing.T) {
		repo, snapshot := newRepo(t)
		out := examplePlan(t, repo, snapshot, fixtures, convert)
		mustApply(t, repo, out)
		checkSite(t, repo)
		before := treeState(t, repo)
		mustApply(t, repo, examplePlan(t, repo, snapshot, fixtures, convert))
		if after := treeState(t, repo); len(after) != len(before) {
			t.Errorf("rerun changed the tree")
		} else {
			for name, state := range before {
				if after[name] != state {
					t.Errorf("rerun changed %s", name)
				}
			}
		}
	})

	t.Run("manual target edit", func(t *testing.T) {
		repo, snapshot := newRepo(t)
		mustApply(t, repo, examplePlan(t, repo, snapshot, fixtures, convert))
		edited := readFile(t, filepath.Join(repo, jaIntro)) + "\nHuman paragraph.\n"
		putFile(t, filepath.Join(repo, jaIntro), edited)
		stdout := mustApply(t, repo, examplePlan(t, repo, snapshot, fixtures, convert))
		if !strings.Contains(stdout, "1 local edits kept, 0 conflicts") || readFile(t, filepath.Join(repo, jaIntro)) != edited {
			t.Errorf("stdout = %q", stdout)
		}
	})

	t.Run("source and target edit", func(t *testing.T) {
		c := cases["source-and-target-changed"]
		repo, snapshot := newRepo(t)
		mustApply(t, repo, examplePlan(t, repo, snapshot, fixtures, convert))
		if got := readManifest(t, repo)[c.PriorEntry.SourceID]; got != *c.PriorEntry {
			t.Fatalf("baseline entry = %+v, want %+v", got, *c.PriorEntry)
		}
		manifest := readFile(t, filepath.Join(repo, filepath.FromSlash(ManifestPath)))
		sidecar := readFile(t, filepath.Join(repo, sidecarPath))
		editSource(t, snapshot, c.PriorEntry.SourceID, c.SourceBody)
		putFile(t, filepath.Join(repo, jaIntro), c.ObservedTarget)
		out := examplePlan(t, repo, snapshot, fixtures, convert)
		if got := readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-01-02-imported-intro", "ja.md")); got != c.ProposedTarget {
			t.Errorf("proposed target =\n%s\nwant\n%s", got, c.ProposedTarget)
		}
		if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_CONFLICT") {
			t.Fatalf("err = %v", err)
		}
		checkReport(t, repo, c)
		if readFile(t, filepath.Join(repo, jaIntro)) != c.ObservedTarget || readFile(t, filepath.Join(repo, filepath.FromSlash(ManifestPath))) != manifest ||
			readFile(t, filepath.Join(repo, sidecarPath)) != sidecar {
			t.Error("a conflict changed the target, manifest or sidecar")
		}
	})

	t.Run("source only edit", func(t *testing.T) {
		c := cases["source-and-target-changed"]
		repo, snapshot := newRepo(t)
		mustApply(t, repo, examplePlan(t, repo, snapshot, fixtures, convert))
		before := readFile(t, filepath.Join(repo, jaIntro))
		editSource(t, snapshot, c.PriorEntry.SourceID, c.SourceBody)
		out := examplePlan(t, repo, snapshot, fixtures, convert)
		if readFile(t, filepath.Join(repo, jaIntro)) != before {
			t.Fatal("plan wrote the target")
		}
		if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "1 replaced") || readFile(t, filepath.Join(repo, jaIntro)) != c.ProposedTarget {
			t.Errorf("stdout = %q", stdout)
		}
	})

	t.Run("occupied unowned target", func(t *testing.T) {
		c := cases["unowned-target"]
		repo, snapshot := newRepo(t)
		putFile(t, filepath.Join(repo, jaIntro), c.ObservedTarget)
		out := examplePlan(t, repo, snapshot, fixtures, convert)
		if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_CONFLICT") {
			t.Fatalf("err = %v", err)
		}
		checkReport(t, repo, c)
		if readFile(t, filepath.Join(repo, jaIntro)) != c.ObservedTarget {
			t.Error("unowned target replaced")
		}
		if _, ok := readManifest(t, repo)["synthetic-ja-001"]; ok {
			t.Error("a manifest entry was created for the unowned target")
		}
		var side sidecar
		readJSON(t, filepath.Join(repo, sidecarPath), &side)
		if _, ok := side.Variants["ja"]; ok {
			t.Errorf("sidecar records the unowned target: %+v", side)
		}
	})

	t.Run("interrupted apply", func(t *testing.T) {
		repo, snapshot := newRepo(t)
		out := examplePlan(t, repo, snapshot, fixtures, convert)
		interrupted := errors.New("interrupted")
		if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
			t.Fatalf("err = %v", err)
		}
		mustApply(t, repo, out)
		checkSite(t, repo)
	})
}
