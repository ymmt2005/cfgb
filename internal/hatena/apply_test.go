package hatena

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
)

// applyFixture plans the full-decision fixture and returns the repository,
// snapshot and plan directories.
func applyFixture(t *testing.T) (repo, snapshot, out string) {
	t.Helper()
	repo, snapshot, _ = planFixture(t, fullDecisions)
	out = replan(t, repo, snapshot, defaultCanned())
	return repo, snapshot, out
}

func replan(t *testing.T, repo, snapshot string, conv *cannedConverter) string {
	t.Helper()
	out, err := runPlan(t, repo, snapshot, "decisions", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func runApply(repo, out string, dryRun bool, env applyEnv) (string, error) {
	var stdout bytes.Buffer
	err := apply(ApplyOptions{Dir: repo, Config: filepath.Join(repo, "cfgb.yaml"), Plan: out, DryRun: dryRun, Stdout: &stdout}, env)
	return stdout.String(), err
}

func mustApply(t *testing.T, repo, out string) string {
	t.Helper()
	stdout, err := runApply(repo, out, false, applyEnv{})
	if err != nil {
		t.Fatal(err)
	}
	return stdout
}

// treeState maps each file under the repository's content root and migration
// directories to its bytes and modification time.
func treeState(t *testing.T, repo string) map[string]string {
	t.Helper()
	state := map[string]string{}
	for _, dir := range []string{"src", "migration", WorkDir} {
		err := filepath.WalkDir(filepath.Join(repo, dir), func(name string, d fs.DirEntry, err error) error {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			if err != nil || d.IsDir() {
				return err
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			raw, err := os.ReadFile(name)
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(repo, name)
			if err != nil {
				return err
			}
			state[filepath.ToSlash(rel)] = info.ModTime().Format(time.RFC3339Nano) + " " + string(raw)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return state
}

func readManifest(t *testing.T, repo string) map[string]ManifestEntry {
	t.Helper()
	var m Manifest
	readJSON(t, filepath.Join(repo, filepath.FromSlash(ManifestPath)), &m)
	entries := map[string]ManifestEntry{}
	for _, e := range m.Entries {
		entries[e.SourceID] = e
	}
	return entries
}

func putFile(t *testing.T, name, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// editSource replaces the body of one snapshot entry and its recorded hash,
// as a later inventory of an edited post would.
func editSource(t *testing.T, snapshot, id, body string) {
	t.Helper()
	index := filepath.Join(snapshot, InventoryFile)
	var inv Snapshot
	readJSON(t, index, &inv)
	sha := digest([]byte(body))
	file := "objects/" + sha
	putFile(t, filepath.Join(snapshot, filepath.FromSlash(file)), body)
	found := false
	for _, b := range inv.Blogs {
		for _, e := range b.Entries {
			if e.ID == id {
				*e.Content = Body{Type: e.Content.Type, SHA256: sha, Bytes: len(body), File: file}
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("no entry %s", id)
	}
	raw, err := json.Marshal(inv)
	if err != nil {
		t.Fatal(err)
	}
	putFile(t, index, string(raw))
}

func exitCode(err error) int {
	var exit *build.ExitError
	if errors.As(err, &exit) {
		return exit.Code
	}
	return -1
}

var (
	jaIntro   = filepath.Join("src", "content", "posts", "2020", "2020-01-02-intro", "ja.md")
	enIntro   = filepath.Join("src", "content", "posts", "2020", "2020-01-02-intro", "en.md")
	jaNext    = filepath.Join("src", "content", "posts", "2020", "2020-02-03-next", "ja.md")
	sideIntro = filepath.Join("src", "content", "posts", "2020", "2020-01-02-intro", ".cfgb.json")
)

func TestApplyWritesPlanAndReruns(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	p := readPlan(t, out)

	// A dry run writes nothing.
	stdout, err := runApply(repo, out, true, applyEnv{})
	if err != nil || !strings.Contains(stdout, "would apply") || !strings.Contains(stdout, "3 created") {
		t.Fatalf("dry run: %q, %v", stdout, err)
	}
	if _, err := os.Stat(filepath.Join(repo, "src")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("dry run created content: %v", err)
	}

	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "3 created, 0 replaced, 0 recorded, 0 unchanged, 0 local edits kept, 0 conflicts") {
		t.Errorf("stdout = %q", stdout)
	}
	for _, a := range p.Articles {
		for _, v := range a.Variants {
			staged := readOutput(t, out, filepath.Join("content", v.File.Path))
			if got := readOutput(t, repo, path.Join("src/content", v.File.Path)); got != staged {
				t.Errorf("%s =\n%s\nwant\n%s", v.File.Path, got, staged)
			}
		}
		for _, asset := range a.Assets {
			if got := readOutput(t, repo, path.Join("src/content", asset.Path)); got != string(pngBytes) {
				t.Errorf("asset %s not written", asset.Path)
			}
		}
		staged := readOutput(t, out, filepath.Join("content", a.Sidecar.Path))
		if got := readOutput(t, repo, path.Join("src/content", a.Sidecar.Path)); got != staged {
			t.Errorf("sidecar %s =\n%s\nwant\n%s", a.Sidecar.Path, got, staged)
		}
	}
	m := readManifest(t, repo)
	ja := m["ja-1"]
	if len(m) != 3 || ja.ArticleKey != "2020/2020-01-02-intro" || ja.TargetURL != "/ja/posts/intro/" ||
		ja.TargetHash != prefixedDigest([]byte(readOutput(t, repo, jaIntro))) || ja.SourceHash != p.Articles[0].Variants[0].SourceHash {
		t.Errorf("manifest = %+v", m)
	}
	// The manifest lists the default locale first within an article.
	if raw := readOutput(t, repo, ManifestPath); strings.Index(raw, `"ja-1"`) > strings.Index(raw, `"en-1"`) {
		t.Errorf("manifest order:\n%s", raw)
	}
	for _, name := range []string{JournalPath, ConflictsPath} {
		if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(name))); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s: %v", name, err)
		}
	}

	// Applying the same plan again, or a new plan of the same snapshot,
	// changes neither bytes nor dates.
	before := treeState(t, repo)
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "0 created, 0 replaced, 0 recorded, 3 unchanged") {
		t.Errorf("rerun stdout = %q", stdout)
	}
	out = replan(t, repo, snapshot, defaultCanned())
	for _, a := range readPlan(t, out).Articles {
		for _, v := range a.Variants {
			if v.Action != actionUnchanged || v.LastApplied == nil {
				t.Errorf("%s replanned as %s", v.SourceID, v.Action)
			}
		}
	}
	mustApply(t, repo, out)
	if after := treeState(t, repo); !maps.Equal(before, after) {
		t.Errorf("rerun changed the tree:\n%v\n%v", before, after)
	}
}

func TestApplyKeepsLocalEdits(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	edited := readOutput(t, repo, jaIntro) + "\nHuman paragraph.\n"
	putFile(t, filepath.Join(repo, jaIntro), edited)
	if err := os.Remove(filepath.Join(repo, jaNext)); err != nil {
		t.Fatal(err)
	}
	manifest := readOutput(t, repo, ManifestPath)
	out = replan(t, repo, snapshot, defaultCanned())
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "1 unchanged, 2 local edits kept, 0 conflicts") {
		t.Errorf("stdout = %q", stdout)
	}
	if got := readOutput(t, repo, jaIntro); got != edited {
		t.Errorf("edited target replaced:\n%s", got)
	}
	// A deleted target stays deleted.
	if _, err := os.Stat(filepath.Join(repo, jaNext)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("deleted target: %v", err)
	}
	if got := readOutput(t, repo, ManifestPath); got != manifest {
		t.Errorf("manifest changed:\n%s", got)
	}
}

func TestApplyReplacesUneditedTargets(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	// Keep a summary record that summary generation added to the sidecar.
	side := readOutput(t, repo, sideIntro)
	summary := `"summary": {"sourceHash": "sha256:` + strings.Repeat("a", 64) + `", "outputHash": "sha256:` + strings.Repeat("b", 64) + `", "provider": "p", "model": "m", "promptVersion": "1"},`
	side = strings.Replace(side, `"ja": {`, `"ja": {`+summary, 1)
	putFile(t, filepath.Join(repo, sideIntro), side)
	// An image replaced by hand, for example with an optimized copy, is kept.
	asset := "src/content/posts/2020/2020-01-02-intro/assets/" + digest(pngBytes)[:16] + ".png"
	putFile(t, filepath.Join(repo, asset), "optimized")

	editSource(t, snapshot, "ja-1", "one, edited")
	conv := defaultCanned()
	analyzed := conv.analyzed["ja-1"]
	analyzed.markdown += "\n\nEdited upstream."
	conv.analyzed["ja-1"] = analyzed
	out = replan(t, repo, snapshot, conv)
	var ja Variant
	for _, v := range readPlan(t, out).Articles[0].Variants {
		if v.SourceID == "ja-1" {
			ja = v
		}
	}
	if ja.Action != actionReplace || !slices.ContainsFunc(ja.Findings, func(f Finding) bool { return f.Code == "asset-modified" }) {
		t.Fatalf("ja-1 = %+v", ja)
	}
	// Planning writes nothing to the repository.
	if strings.Contains(readOutput(t, repo, jaIntro), "Edited upstream.") {
		t.Fatal("plan wrote the target")
	}
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "0 created, 1 replaced, 0 recorded, 2 unchanged") {
		t.Errorf("stdout = %q", stdout)
	}
	got := readOutput(t, repo, jaIntro)
	if !strings.Contains(got, "Edited upstream.") {
		t.Errorf("target not replaced:\n%s", got)
	}
	if readOutput(t, repo, asset) != "optimized" {
		t.Error("an edited asset was replaced")
	}
	if m := readManifest(t, repo)["ja-1"]; m.SourceHash != ja.SourceHash || m.TargetHash != prefixedDigest([]byte(got)) {
		t.Errorf("manifest entry = %+v", m)
	}
	var merged sidecar
	readJSON(t, filepath.Join(repo, sideIntro), &merged)
	if merged.Variants["ja"].Summary == nil || merged.Variants["ja"].Summary.Model != "m" || merged.Variants["ja"].Import.SourceHash != ja.SourceHash {
		t.Errorf("sidecar = %s", readOutput(t, repo, sideIntro))
	}
}

func TestApplyReportsConflicts(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	last := readManifest(t, repo)["ja-1"]
	manifest := readOutput(t, repo, ManifestPath)
	side := readOutput(t, repo, sideIntro)
	edited := readOutput(t, repo, jaIntro) + "\nHuman edit.\n"
	putFile(t, filepath.Join(repo, jaIntro), edited)
	editSource(t, snapshot, "ja-1", "one, edited")
	conv := defaultCanned()
	analyzed := conv.analyzed["ja-1"]
	analyzed.markdown += "\n\nUpstream edit."
	conv.analyzed["ja-1"] = analyzed
	out = replan(t, repo, snapshot, conv)
	if len(readPlan(t, out).Blockers) != 0 {
		t.Fatal("a conflict must not block the plan")
	}
	_, err := runApply(repo, out, false, applyEnv{})
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "E_CONFLICT") {
		t.Fatalf("err = %v", err)
	}
	var report ConflictReport
	readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
	want := Conflict{
		SourceID: "ja-1", SourceURL: last.SourceURL, Locale: "ja", ArticleKey: last.ArticleKey, TargetURL: last.TargetURL,
		Reason: "source-and-target-changed", ObservedSourceHash: prefixedDigest([]byte("one, edited")),
		ObservedTargetHash:    prefixedDigest([]byte(edited)),
		ProposedTargetHash:    prefixedDigest([]byte(readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-01-02-intro", "ja.md")))),
		LastAppliedSourceHash: last.SourceHash, LastAppliedTargetHash: last.TargetHash,
	}
	if len(report.Conflicts) != 1 || report.Conflicts[0] != want {
		t.Errorf("report = %+v\nwant %+v", report.Conflicts, want)
	}
	if readOutput(t, repo, jaIntro) != edited || readOutput(t, repo, ManifestPath) != manifest ||
		readOutput(t, repo, sideIntro) != side {
		t.Error("a conflict changed the target, manifest or sidecar")
	}

	// Resolving the conflict by hand removes the report on the next apply.
	putFile(t, filepath.Join(repo, jaIntro), readOutput(t, out, "content/posts/2020/2020-01-02-intro/ja.md"))
	out = replan(t, repo, snapshot, conv)
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "1 recorded, 2 unchanged") {
		t.Errorf("stdout = %q", stdout)
	}
	if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(ConflictsPath))); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("stale report: %v", err)
	}
}

func TestApplyLeavesUnownedTargets(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	putFile(t, filepath.Join(repo, enIntro), "Unrelated pre-existing content.\n")
	out := replan(t, repo, snapshot, defaultCanned())
	_, err := runApply(repo, out, false, applyEnv{})
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "E_CONFLICT") {
		t.Fatalf("err = %v", err)
	}
	if readOutput(t, repo, enIntro) != "Unrelated pre-existing content.\n" {
		t.Error("unowned target replaced")
	}
	m := readManifest(t, repo)
	if _, ok := m["en-1"]; ok || len(m) != 2 {
		t.Errorf("manifest = %+v", m)
	}
	var report ConflictReport
	readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
	if c := report.Conflicts; len(c) != 1 || c[0].Reason != "unowned-target" || c[0].LastAppliedSourceHash != "" ||
		c[0].ObservedTargetHash != prefixedDigest([]byte("Unrelated pre-existing content.\n")) {
		t.Errorf("report = %+v", c)
	}
	// The sidecar records only the variant that was written.
	var side sidecar
	readJSON(t, filepath.Join(repo, sideIntro), &side)
	if _, ok := side.Variants["en"]; ok || side.Variants["ja"].Import == nil {
		t.Errorf("sidecar = %+v", side)
	}
	// A rerun reports the same conflict without rewriting anything.
	before := treeState(t, repo)
	if _, err := runApply(repo, replan(t, repo, snapshot, defaultCanned()), false, applyEnv{}); exitCode(err) != 1 {
		t.Fatalf("rerun err = %v", err)
	}
	if after := treeState(t, repo); !maps.Equal(before, after) {
		t.Errorf("rerun changed the tree:\n%v\n%v", before, after)
	}
}

func TestApplyDetectsEditsAfterPlanning(t *testing.T) {
	repo, _, out := applyFixture(t)
	putFile(t, filepath.Join(repo, jaNext), "Written after the plan.\n")
	_, err := runApply(repo, out, false, applyEnv{})
	if exitCode(err) != 1 {
		t.Fatalf("err = %v", err)
	}
	var report ConflictReport
	readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
	if c := report.Conflicts; len(c) != 1 || c[0].SourceID != "ja-2" || c[0].Reason != "concurrent-edit" {
		t.Errorf("report = %+v", c)
	}
	if readOutput(t, repo, jaNext) != "Written after the plan.\n" {
		t.Error("target replaced")
	}
}

func TestApplyResumesFromJournal(t *testing.T) {
	interrupted := errors.New("interrupted")
	for _, tc := range []struct {
		name   string
		edit   func(t *testing.T, repo string)
		stdout string
		code   int
	}{
		{"matching writes are recorded", func(*testing.T, string) {}, "0 created, 0 replaced, 0 recorded, 3 unchanged", 0},
		{"an edit after the rename is a conflict", func(t *testing.T, repo string) {
			putFile(t, filepath.Join(repo, jaNext), "Edited after the interruption.\n")
		}, "2 unchanged, 0 local edits kept, 1 conflicts", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo, _, out := applyFixture(t)
			_, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }})
			if !errors.Is(err, interrupted) {
				t.Fatalf("err = %v", err)
			}
			if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(JournalPath))); err != nil {
				t.Fatalf("journal: %v", err)
			}
			if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(ManifestPath))); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("manifest before recovery: %v", err)
			}
			tc.edit(t, repo)
			stdout, err := runApply(repo, out, false, applyEnv{})
			if !strings.Contains(stdout, tc.stdout) || (tc.code == 0) != (err == nil) || (err != nil && exitCode(err) != tc.code) {
				t.Fatalf("stdout = %q, err = %v", stdout, err)
			}
			m := readManifest(t, repo)
			if _, ok := m["ja-1"]; !ok {
				t.Errorf("recovered manifest = %+v", m)
			}
			if _, ok := m["ja-2"]; ok == (tc.code != 0) {
				t.Errorf("ja-2 recorded = %t", ok)
			}
			if tc.code != 0 {
				var report ConflictReport
				readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
				if c := report.Conflicts; len(c) != 1 || c[0].SourceID != "ja-2" || c[0].Reason != "concurrent-edit" {
					t.Errorf("report = %+v", c)
				}
			}
			if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(JournalPath))); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("journal remains: %v", err)
			}
			// No temporary files are left beside the targets.
			err = filepath.WalkDir(filepath.Join(repo, "src"), func(name string, d fs.DirEntry, err error) error {
				if err == nil && strings.Contains(d.Name(), ".cfgb-") {
					t.Errorf("temporary file %s", name)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestApplyRejectsUnusablePlans(t *testing.T) {
	t.Run("missing", func(t *testing.T) {
		repo, _, _ := planFixture(t, fullDecisions)
		if _, err := runApply(repo, "nope", false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_HATENA_PLAN") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("no plan flag", func(t *testing.T) {
		repo, _, _ := planFixture(t, fullDecisions)
		if _, err := runApply(repo, "", false, applyEnv{}); exitCode(err) != 2 {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("edited staged file", func(t *testing.T) {
		repo, _, out := applyFixture(t)
		putFile(t, filepath.Join(out, "content", "posts", "2020", "2020-02-03-next", "ja.md"), "edited")
		_, err := runApply(repo, out, false, applyEnv{})
		if exitCode(err) != 1 || !strings.Contains(err.Error(), "differs from the plan") {
			t.Errorf("err = %v", err)
		}
		if _, err := os.Stat(filepath.Join(repo, "src")); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("content written: %v", err)
		}
	})
	t.Run("blockers", func(t *testing.T) {
		repo, snapshot, _ := planFixture(t, map[string]string{
			"entries.yaml": "schemaVersion: 1\nentries:\n- {sourceId: ja-1, slug: same}\n- {sourceId: ja-2, slug: same}\n",
		})
		out := replan(t, repo, snapshot, defaultCanned())
		if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_HATENA_BLOCKED") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("unstaged groups", func(t *testing.T) {
		// Groups that share an article key are a blocker, and only the first
		// is staged.
		decisions := maps.Clone(fullDecisions)
		decisions["pairs.yaml"] = "schemaVersion: 1\napproved:\n- ja: ja-1\n  en: en-1\n  articleKey: 2020/2020-02-03-next\nrejected: []\n"
		repo, snapshot, _ := planFixture(t, decisions)
		out := replan(t, repo, snapshot, defaultCanned())
		if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_HATENA_BLOCKED") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("moved target", func(t *testing.T) {
		repo, snapshot, out := applyFixture(t)
		mustApply(t, repo, out)
		decisions := strings.Replace(fullDecisions["entries.yaml"], "slug: next", "slug: renamed", 1)
		putFile(t, filepath.Join(repo, "decisions", "entries.yaml"), decisions)
		out = replan(t, repo, snapshot, defaultCanned())
		var codes []string
		for _, b := range readPlan(t, out).Blockers {
			codes = append(codes, b.SourceID+" "+b.Code)
		}
		if !slices.Equal(codes, []string{"ja-2 applied-target-moved"}) {
			t.Errorf("blockers = %q", codes)
		}
	})
	t.Run("undecodable manifest", func(t *testing.T) {
		repo, _, out := applyFixture(t)
		putFile(t, filepath.Join(repo, filepath.FromSlash(ManifestPath)), `{"schemaVersion": 1, "entries": [], "extra": 1}`)
		if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_HATENA_MANIFEST") {
			t.Errorf("err = %v", err)
		}
		if _, err := os.Stat(filepath.Join(repo, "src")); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("content root created: %v", err)
		}
	})
}

func TestClassify(t *testing.T) {
	last := &ManifestEntry{SourceHash: "s0", TargetHash: "t0"}
	for _, tc := range []struct {
		source, proposed, observed string
		last                       *ManifestEntry
		action, reason             string
	}{
		{"s0", "t0", "", nil, actionCreate, ""},
		{"s0", "t0", "t0", nil, actionConflict, "unowned-target"},
		{"s0", "t0", "x", nil, actionConflict, "unowned-target"},
		{"s0", "t0", "t0", last, actionUnchanged, ""},
		{"s1", "t1", "t1", last, actionRecord, ""},
		{"s1", "t1", "t0", last, actionReplace, ""},
		{"s0", "t1", "t0", last, actionReplace, ""},
		{"s0", "t0", "x", last, actionLocalEdit, ""},
		{"s0", "t0", "", last, actionLocalEdit, ""},
		{"s1", "t1", "x", last, actionConflict, "source-and-target-changed"},
		{"s1", "t1", "", last, actionConflict, "source-and-target-changed"},
	} {
		action, reason := classify(tc.source, tc.proposed, tc.observed, tc.last)
		if action != tc.action || reason != tc.reason {
			t.Errorf("classify(%s, %s, %q, %v) = %s %s, want %s %s", tc.source, tc.proposed, tc.observed, tc.last, action, reason, tc.action, tc.reason)
		}
	}
}

// An apply interrupted again while recovering keeps what the first one
// finished.
func TestApplyRecordsRecoveryBeforeItsOwnWrites(t *testing.T) {
	interrupted := errors.New("interrupted")
	repo, _, out := applyFixture(t)
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	// The first apply had not renamed ja-2's target yet.
	if err := os.Remove(filepath.Join(repo, jaNext)); err != nil {
		t.Fatal(err)
	}
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	if m := readManifest(t, repo); len(m) != 2 {
		t.Errorf("manifest after recovery = %+v", m)
	}
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "3 unchanged, 0 local edits kept, 0 conflicts") {
		t.Errorf("stdout = %q", stdout)
	}
	if m := readManifest(t, repo); len(m) != 3 {
		t.Errorf("manifest = %+v", m)
	}
}

// A target put in place by hand from the plan gets the images it references.
func TestApplyRecordWritesMissingImages(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	conv := defaultCanned()
	conv.analyzed["ja-2"] = cannedEntry{
		markdown: "## Next\n\n![i](https://img.example.invalid/owned.png)\n",
		urls:     []urlRef{{URL: "https://img.example.invalid/owned.png", Kind: "image"}},
		headings: []string{"next"}, fragments: map[string]string{"old": "next"},
	}
	out = replan(t, repo, snapshot, conv)
	putFile(t, filepath.Join(repo, jaNext), readOutput(t, out, "content/posts/2020/2020-02-03-next/ja.md"))
	out = replan(t, repo, snapshot, conv)
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "1 recorded") {
		t.Errorf("stdout = %q", stdout)
	}
	if got := readOutput(t, repo, "src/content/posts/2020/2020-02-03-next/assets/"+digest(pngBytes)[:16]+".png"); got != string(pngBytes) {
		t.Error("image not written")
	}
}

// Symlinks inside the repository are followed like build follows them; a
// directory or a dangling symlink at a target is a present, unreadable entry
// that is never replaced.
func TestApplyFollowsRepositorySymlinks(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	asset := filepath.Join(repo, "src", "content", "posts", "2020", "2020-01-02-intro", "assets", digest(pngBytes)[:16]+".png")
	for name, link := range map[string]string{
		asset:                          filepath.Join("..", "..", "..", "..", "shared", "image.png"),
		filepath.Join(repo, enIntro):   filepath.Join("..", "..", "..", "shared", "en.md"),
		filepath.Join(repo, sideIntro): filepath.Join("..", "..", "..", "shared", "intro.json"),
	} {
		target := filepath.Join(filepath.Dir(name), link)
		putFile(t, target, readOutput(t, "", name))
		if err := os.Remove(name); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(link, name); err != nil {
			t.Fatal(err)
		}
	}
	out = replan(t, repo, snapshot, defaultCanned())
	p := readPlan(t, out)
	for _, v := range p.Articles[0].Variants {
		if v.Action != actionUnchanged || slices.ContainsFunc(v.Findings, func(f Finding) bool { return f.Code == "asset-modified" }) {
			t.Errorf("%s = %+v", v.SourceID, v)
		}
	}
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "3 unchanged, 0 local edits kept, 0 conflicts") {
		t.Errorf("stdout = %q", stdout)
	}

	// Without a manifest entry, a directory or a dangling symlink is an
	// unowned target; the other entries are still applied.
	for name, occupy := range map[string]func(string) error{
		"directory": func(target string) error { return os.MkdirAll(filepath.Join(target, "x"), 0o755) },
		"dangling":  func(target string) error { return os.Symlink("missing.md", target) },
	} {
		t.Run(name, func(t *testing.T) {
			repo, snapshot, _ := planFixture(t, fullDecisions)
			target := filepath.Join(repo, enIntro)
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := occupy(target); err != nil {
				t.Fatal(err)
			}
			out := replan(t, repo, snapshot, defaultCanned())
			if en := readPlan(t, out).Articles[0].Variants[1]; en.Action != actionConflict || en.Reason != "unowned-target" {
				t.Errorf("en-1 = %+v", en)
			}
			stdout, err := runApply(repo, out, false, applyEnv{})
			if exitCode(err) != 1 || !strings.Contains(stdout, "2 created") {
				t.Fatalf("stdout = %q, err = %v", stdout, err)
			}
			var report ConflictReport
			readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
			if c := report.Conflicts; len(c) != 1 || c[0].SourceID != "en-1" || c[0].ObservedTargetHash != "" {
				t.Errorf("report = %+v", c)
			}
		})
	}
}

// The content root resolves against the repository, as in build, so it may
// lie outside the cfgb.yaml directory.
func TestApplyContentRootOutsideConfigDirectory(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	blog := filepath.Join(repo, "blog")
	config := strings.NewReplacer("root: src/content", "root: ../src/content", "topics: src/data", "topics: ../src/data").Replace(planConfig)
	putFile(t, filepath.Join(blog, "cfgb.yaml"), config)
	out := filepath.Join(repo, "plan")
	conv := defaultCanned()
	assets := newFakeServer()
	assets.ok("https://img.example.invalid/owned.png", string(pngBytes))
	err := plan(PlanOptions{Dir: blog, Input: snapshot, Decisions: "../decisions", Out: out, Force: true},
		planEnv{convert: conv.convert, client: &http.Client{Transport: assets}})
	if err != nil {
		t.Fatal(err)
	}
	var stdout bytes.Buffer
	if err := apply(ApplyOptions{Dir: blog, Plan: out, Stdout: &stdout}, applyEnv{}); err != nil || !strings.Contains(stdout.String(), "3 created") {
		t.Fatalf("stdout = %q, err = %v", stdout.String(), err)
	}
	if _, err := os.Stat(filepath.Join(repo, jaIntro)); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(filepath.Join(blog, filepath.FromSlash(ManifestPath))); err != nil {
		t.Error(err)
	}
}

// A dry run reports what the real run does, including for an absent
// absolute content root.
func TestApplyDryRunMatchesAbsentAbsoluteContentRoot(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	content := filepath.Join(repo, "absolute", "content")
	putFile(t, filepath.Join(repo, "cfgb.yaml"), strings.Replace(planConfig, "root: src/content", "root: "+content, 1))
	out := replan(t, repo, snapshot, defaultCanned())
	for _, dryRun := range []bool{true, false} {
		stdout, err := runApply(repo, out, dryRun, applyEnv{})
		if err != nil || !strings.Contains(stdout, "3 created") {
			t.Fatalf("dry run %t: stdout = %q, err = %v", dryRun, stdout, err)
		}
	}
	if _, err := os.Stat(filepath.Join(content, "posts", "2020", "2020-01-02-intro", "ja.md")); err != nil {
		t.Error(err)
	}
}

// Plan reads the journal of an interrupted apply like apply does.
func TestPlanCountsJournaledTargets(t *testing.T) {
	interrupted := errors.New("interrupted")
	repo, snapshot, out := applyFixture(t)
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	for _, a := range readPlan(t, replan(t, repo, snapshot, defaultCanned())).Articles {
		for _, v := range a.Variants {
			if v.Action != actionUnchanged {
				t.Errorf("%s replanned as %s %s", v.SourceID, v.Action, v.Reason)
			}
		}
	}
}

// Temporary files left by an apply stopped while staging are removed.
func TestApplyRemovesStaleTemporaryFiles(t *testing.T) {
	repo, _, out := applyFixture(t)
	dir := filepath.Join(repo, "src", "content", "posts", "2020", "2020-01-02-intro")
	stale := filepath.Join(dir, ".ja.md.cfgb-ABCDEFGH23")
	other := filepath.Join(dir, ".notes.cfgb-backup")
	putFile(t, stale, "partial")
	putFile(t, other, "mine")
	mustApply(t, repo, out)
	if _, err := os.Stat(stale); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("stale file: %v", err)
	}
	if readOutput(t, "", other) != "mine" {
		t.Error("an unrelated file was removed")
	}
}

// A manifest change after planning that changes a variant's action is a
// concurrent edit, even when the target is unchanged.
func TestApplyDetectsManifestChangesAfterPlanning(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	edited := readOutput(t, repo, jaIntro) + "\nHuman paragraph.\n"
	putFile(t, filepath.Join(repo, jaIntro), edited)
	out = replan(t, repo, snapshot, defaultCanned())
	// Someone records the edited target as applied after planning, so the
	// manifest would now replace the edit the plan kept.
	m := readManifest(t, repo)
	ja := m["ja-1"]
	ja.TargetHash = prefixedDigest([]byte(edited))
	m["ja-1"] = ja
	raw, err := encodeManifest(m, "ja")
	if err != nil {
		t.Fatal(err)
	}
	putFile(t, filepath.Join(repo, filepath.FromSlash(ManifestPath)), string(raw))
	if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 {
		t.Fatalf("err = %v", err)
	}
	if readOutput(t, repo, jaIntro) != edited {
		t.Error("the edited target was replaced")
	}
}

// A recovery conflict keeps the prior record, even when a plan made after
// the edit proposes the edited bytes; the next apply records them.
func TestApplyKeepsRecordOfRecoveryConflict(t *testing.T) {
	interrupted := errors.New("interrupted")
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	before := readManifest(t, repo)["ja-2"]
	withNext := func(markdown string) *cannedConverter {
		conv := defaultCanned()
		conv.analyzed["ja-2"] = cannedEntry{markdown: markdown, headings: []string{"next"}, fragments: map[string]string{"old": "next"}}
		return conv
	}
	editSource(t, snapshot, "ja-2", "two, revised")
	out = replan(t, repo, snapshot, withNext("## Next\n\nSecond version.\n"))
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	// The interrupted write is then replaced by hand with what a later plan
	// proposes.
	third := withNext("## Next\n\nThird version.\n")
	putFile(t, filepath.Join(repo, jaNext), readOutput(t, replan(t, repo, snapshot, third), "content/posts/2020/2020-02-03-next/ja.md"))
	out = replan(t, repo, snapshot, third)
	articles := readPlan(t, out).Articles
	if v := articles[slices.IndexFunc(articles, func(a Article) bool { return a.Variants[0].SourceID == "ja-2" })].Variants[0]; v.Action != actionRecord {
		t.Fatalf("ja-2 planned as %s %s", v.Action, v.Reason)
	}
	stdout, err := runApply(repo, out, false, applyEnv{})
	if exitCode(err) != 1 || !strings.Contains(stdout, "0 recorded") {
		t.Fatalf("stdout = %q, err = %v", stdout, err)
	}
	if got := readManifest(t, repo)["ja-2"]; got != before {
		t.Errorf("ja-2 manifest entry = %+v, want the prior %+v", got, before)
	}
	var report ConflictReport
	readJSON(t, filepath.Join(repo, filepath.FromSlash(ConflictsPath)), &report)
	if c := report.Conflicts; len(c) != 1 || c[0].SourceID != "ja-2" || c[0].Reason != "concurrent-edit" {
		t.Errorf("report = %+v", c)
	}
	if stdout := mustApply(t, repo, out); !strings.Contains(stdout, "1 recorded") {
		t.Errorf("next apply: %q", stdout)
	}
}

// A check that fails after recovery leaves the journal and manifest as they
// were: nothing is written before an exit-1 error.
func TestApplyRecoveryWaitsForEveryCheck(t *testing.T) {
	interrupted := errors.New("interrupted")
	repo, _, out := applyFixture(t)
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	putFile(t, filepath.Join(repo, sideIntro), "{")
	if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 || !strings.Contains(err.Error(), "E_HATENA_MANIFEST") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(JournalPath))); err != nil {
		t.Errorf("journal: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repo, filepath.FromSlash(ManifestPath))); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("manifest written: %v", err)
	}
}

// A manifest entry moved after planning is a concurrent edit, even when the
// old target still has the last applied bytes.
func TestApplyDetectsMovedManifestEntries(t *testing.T) {
	repo, snapshot, out := applyFixture(t)
	mustApply(t, repo, out)
	conv := defaultCanned()
	conv.analyzed["ja-2"] = cannedEntry{markdown: "## Next\n\nRevised.\n", headings: []string{"next"}, fragments: map[string]string{"old": "next"}}
	editSource(t, snapshot, "ja-2", "two, revised")
	out = replan(t, repo, snapshot, conv)
	target := readOutput(t, repo, jaNext)
	m := readManifest(t, repo)
	moved := m["ja-2"]
	moved.ArticleKey, moved.TargetURL = "2020/2020-02-03-moved", "/ja/posts/moved/"
	m["ja-2"] = moved
	raw, err := encodeManifest(m, "ja")
	if err != nil {
		t.Fatal(err)
	}
	putFile(t, filepath.Join(repo, filepath.FromSlash(ManifestPath)), string(raw))
	if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 {
		t.Fatalf("err = %v", err)
	}
	if readOutput(t, repo, jaNext) != target {
		t.Error("the old target was replaced")
	}
	if got := readManifest(t, repo)["ja-2"]; got != moved {
		t.Errorf("ja-2 manifest entry = %+v, want the moved %+v", got, moved)
	}
}

// The conflict report has one order, whether recovery or the plan found the
// conflict, so an identical rerun leaves it unchanged.
func TestApplyConflictReportOrderIsStable(t *testing.T) {
	interrupted := errors.New("interrupted")
	repo, snapshot, _ := planFixture(t, fullDecisions)
	putFile(t, filepath.Join(repo, enIntro), "mine\n")
	out := replan(t, repo, snapshot, defaultCanned())
	if _, err := runApply(repo, out, false, applyEnv{afterRenames: func() error { return interrupted }}); !errors.Is(err, interrupted) {
		t.Fatalf("err = %v", err)
	}
	putFile(t, filepath.Join(repo, jaNext), "Edited after the interruption.\n")
	if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 {
		t.Fatalf("err = %v", err)
	}
	report := filepath.Join(repo, filepath.FromSlash(ConflictsPath))
	first := readOutput(t, "", report)
	var parsed ConflictReport
	readJSON(t, report, &parsed)
	if c := parsed.Conflicts; len(c) != 2 || c[0].SourceID != "en-1" || c[1].SourceID != "ja-2" {
		t.Fatalf("report = %+v", c)
	}
	if _, err := runApply(repo, out, false, applyEnv{}); exitCode(err) != 1 {
		t.Fatalf("err = %v", err)
	}
	if readOutput(t, "", report) != first {
		t.Error("an identical rerun rewrote the conflict report")
	}
}
