package hatena

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const planConfig = `schemaVersion: 1
site:
  title: Test
  baseUrl: https://new.example.invalid
  defaultLocale: ja
  timezone: Asia/Tokyo
locales:
  ja:
    label: 日本語
  en:
    label: English
content:
  root: src/content
  topics: src/data/topics.yaml
`

// planEntry is an Atom entry with an explicit alternate URL and categories.
func planEntry(id, alternate, published, contentType, content, draft string, categories ...string) string {
	var cats string
	for _, c := range categories {
		cats += `<category term="` + c + `"/>`
	}
	return fmt.Sprintf(`<entry><id>%s</id><link rel="alternate" type="text/html" href="%s"/><title>Title %s</title><published>%s</published><updated>%s</updated>%s<content type="%s">%s</content><hatena:formatted-content type="text/html">&lt;h2 id="old"&gt;x&lt;/h2&gt;</hatena:formatted-content><app:control><app:draft>%s</app:draft><app:preview>no</app:preview></app:control></entry>`,
		id, alternate, id, published, published, cats, contentType, html.EscapeString(content), draft)
}

// planFixture captures a ja blog and an en blog and returns the repository
// directory and snapshot path.
func planFixture(t *testing.T, decisions map[string]string) (repo, snapshot, decisionsDir string) {
	t.Helper()
	run := newTestRun()
	singlePageBlog(run.server, "ja", feed("",
		planEntry("ja-1", "https://ja.example.invalid/entry/2020/01/02/030405", "2020-01-02T03:04:05+09:00", "text/x-markdown", "one", "no", "技術", "Go"),
		planEntry("ja-2", "https://ja.example.invalid/entry/2020/02/03/040506", "2020-02-03T04:05:06+09:00", "text/x-markdown", "two", "no", "技術"),
		planEntry("ja-draft", "https://ja.example.invalid/entry/2020/03/01/000000", "2020-03-01T00:00:00+09:00", "text/x-markdown", "draft", "yes"),
	))
	singlePageBlog(run.server, "en", feed("",
		planEntry("en-1", "https://en.example.invalid/entry/intro", "2020-01-03T03:04:05+09:00", "text/x-markdown", "one", "no", "Engineering"),
	))
	repo = t.TempDir()
	if err := run.inventory(repo, "snapshot", "ja=ja", "en=en"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "cfgb.yaml"), []byte(planConfig), 0o644); err != nil {
		t.Fatal(err)
	}
	decisionsDir = filepath.Join(repo, "decisions")
	if err := os.MkdirAll(decisionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range decisions {
		if err := os.WriteFile(filepath.Join(decisionsDir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return repo, filepath.Join(repo, "snapshot"), decisionsDir
}

var fullDecisions = map[string]string{
	"pairs.yaml": "schemaVersion: 1\napproved:\n- ja: ja-1\n  en: en-1\n  articleKey: 2020/2020-01-02-intro\nrejected: []\n",
	"categories.yaml": "schemaVersion: 1\nmappings:\n- {locale: ja, category: 技術, topic: software-engineering}\n" +
		"- {locale: ja, category: Go, topic: go}\n- {locale: en, category: Engineering, topic: software-engineering}\n",
	"entries.yaml": "schemaVersion: 1\nentries:\n- {sourceId: ja-1, slug: intro, summary: 'A summary: with colon'}\n" +
		"- {sourceId: ja-2, slug: next}\n- {sourceId: en-1, slug: introduction, topics: [english]}\n",
	"assets.yaml": "schemaVersion: 1\nassets:\n- {sourceUrl: 'https://img.example.invalid/owned.png', owned: true}\n" +
		"- {sourceUrl: 'https://img.example.invalid/other.png', owned: false}\n",
}

// cannedConverter stands in for the renderer script: analyze returns fixed
// results per entry, rewrite substitutes each replaced destination.
type cannedConverter struct {
	analyzed map[string]cannedEntry
	rewrites []rewriteEntry
}

type cannedEntry struct {
	markdown  string
	urls      []urlRef
	headings  []string
	fragments map[string]string
	findings  []Finding
}

func (c *cannedConverter) convert(mode string, job, result any) error {
	var raw []byte
	var err error
	switch mode {
	case "analyze":
		var out struct {
			Entries []map[string]any `json:"entries"`
		}
		for _, e := range job.(analyzeJob).Entries {
			canned := c.analyzed[e.ID]
			if canned.markdown == "" {
				canned.markdown = e.Body
			}
			out.Entries = append(out.Entries, map[string]any{
				"id": e.ID, "markdown": canned.markdown, "urls": canned.urls, "headings": canned.headings,
				"fragments": canned.fragments, "findings": canned.findings,
			})
		}
		raw, err = json.Marshal(out)
	case "rewrite":
		var out struct {
			Entries []map[string]string `json:"entries"`
		}
		for _, e := range job.(rewriteJob).Entries {
			c.rewrites = append(c.rewrites, e)
			md := e.Markdown
			for key, r := range e.Replacements {
				_, u, _ := strings.Cut(key, " ")
				md = strings.ReplaceAll(md, "("+u+")", "("+r.URL+")")
			}
			out.Entries = append(out.Entries, map[string]string{"id": e.ID, "markdown": md})
		}
		raw, err = json.Marshal(out)
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, result)
}

var pngBytes = append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 32)...)

func defaultCanned() *cannedConverter {
	return &cannedConverter{analyzed: map[string]cannedEntry{
		"ja-1": {
			markdown: "## Intro\n\n[next](https://ja.example.invalid/entry/2020/02/03/040506#old)\n\n![i](https://img.example.invalid/owned.png)\n\n![o](https://img.example.invalid/other.png)",
			urls: []urlRef{
				{URL: "https://ja.example.invalid/entry/2020/02/03/040506#old", Kind: "link"},
				{URL: "https://img.example.invalid/owned.png", Kind: "image"},
				{URL: "https://img.example.invalid/other.png", Kind: "image"},
			},
			headings: []string{"intro"}, fragments: map[string]string{"old": "intro"},
		},
		"ja-2": {markdown: "## Next\n", headings: []string{"next"}, fragments: map[string]string{"old": "next"}},
		"en-1": {
			markdown: "## Intro\n\n![i](https://img.example.invalid/owned.png)\n",
			urls:     []urlRef{{URL: "https://img.example.invalid/owned.png", Kind: "image"}},
		},
	}}
}

func runPlan(t *testing.T, repo, snapshot, decisions string, conv *cannedConverter, assets *fakeServer) (string, error) {
	t.Helper()
	if assets == nil {
		assets = newFakeServer()
		assets.ok("https://img.example.invalid/owned.png", string(pngBytes))
	}
	out := filepath.Join(repo, "plan")
	var stdout, stderr bytes.Buffer
	err := plan(PlanOptions{
		Dir: repo, Config: filepath.Join(repo, "cfgb.yaml"), Input: snapshot, Decisions: decisions, Out: out,
		Force: true, Stdout: &stdout, Stderr: &stderr,
	}, planEnv{convert: conv.convert, client: &http.Client{Transport: assets}})
	return out, err
}

func readPlan(t *testing.T, out string) MigrationPlan {
	t.Helper()
	var p MigrationPlan
	readJSON(t, filepath.Join(out, PlanFile), &p)
	return p
}

func TestPlanWritesProposedArticles(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	conv := defaultCanned()
	out, err := runPlan(t, repo, snapshot, "decisions", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	if len(p.Blockers) != 0 {
		t.Errorf("blockers = %+v", p.Blockers)
	}
	if len(p.Excluded) != 1 || p.Excluded[0].SourceID != "ja-draft" || p.Excluded[0].Reason != "draft" {
		t.Errorf("excluded = %+v", p.Excluded)
	}
	var keys []string
	for _, a := range p.Articles {
		keys = append(keys, a.ArticleKey)
	}
	if !slices.Equal(keys, []string{"2020/2020-01-02-intro", "2020/2020-02-03-next"}) {
		t.Fatalf("article keys = %q", keys)
	}
	intro := p.Articles[0]
	if len(intro.Variants) != 2 || intro.Variants[0].Locale != "en" || intro.Variants[0].TargetURL != "/en/posts/introduction/" ||
		intro.Variants[1].TargetURL != "/ja/posts/intro/" || intro.Variants[1].File.Path != "posts/2020/2020-01-02-intro/ja.md" {
		t.Errorf("variants = %+v", intro.Variants)
	}
	// One owned image shared by both variants is stored once.
	sha := sha256Hex(pngBytes)
	if len(intro.Assets) != 1 || intro.Assets[0].Path != "posts/2020/2020-01-02-intro/assets/"+sha[:16]+".png" || intro.Assets[0].MIME != "image/png" {
		t.Errorf("assets = %+v", intro.Assets)
	}
	ja := readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-01-02-intro", "ja.md"))
	want := "---\ntitle: Title ja-1\nslug: intro\npublishedAt: \"2020-01-02T03:04:05+09:00\"\ntopics:\n- software-engineering\n- go\nsummary: \"A summary: with colon\"\n---\n" +
		"## Intro\n\n[next](/ja/posts/next/#next)\n\n![i](./assets/" + sha[:16] + ".png)\n\n![o](https://img.example.invalid/other.png)\n"
	if ja != want {
		t.Errorf("ja.md =\n%s\nwant\n%s", ja, want)
	}
	if got := sha256Hex([]byte(ja)); intro.Variants[1].File.SHA256 != got {
		t.Errorf("recorded hash %s, file hash %s", intro.Variants[1].File.SHA256, got)
	}
	if en := readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-01-02-intro", "en.md")); !strings.Contains(en, "topics:\n- english\n") {
		t.Errorf("en.md = %s", en)
	}
	var side sidecar
	readJSON(t, filepath.Join(out, "content", "posts", "2020", "2020-01-02-intro", ".cfgb.json"), &side)
	if side.Variants["ja"].Import.SourceID != "ja-1" || !strings.HasPrefix(side.Variants["en"].Import.SourceHash, "sha256:") {
		t.Errorf("sidecar = %+v", side)
	}
	if got := readOutput(t, out, filepath.Join("content", intro.Assets[0].Path)); got != string(pngBytes) {
		t.Errorf("asset bytes differ")
	}
	if len(p.URLMap) != 3 || p.URLMap[0].Fragments == nil {
		t.Errorf("url map = %+v", p.URLMap)
	}
	for _, name := range []string{"review.md", "candidates.yaml", "proposed/entries.yaml", "proposed/categories.yaml", "proposed/assets.yaml"} {
		if _, err := os.Stat(filepath.Join(out, name)); err != nil {
			t.Error(err)
		}
	}
	if assets := readOutput(t, out, filepath.Join("proposed", "assets.yaml")); !strings.Contains(assets, "# decided; used by ja-1\n- sourceUrl: \"https://img.example.invalid/other.png\"\n  owned: false\n") {
		t.Errorf("proposed assets =\n%s", assets)
	}
	findings := map[string]bool{}
	for _, v := range intro.Variants {
		for _, f := range v.Findings {
			findings[v.Locale+" "+f.Code] = true
		}
	}
	if findings["ja no-summary"] || !findings["en no-summary"] || findings["ja remote-image"] {
		t.Errorf("findings = %v", findings)
	}
}

func TestPlanBlockers(t *testing.T) {
	repo, snapshot, _ := planFixture(t, map[string]string{
		"entries.yaml": "schemaVersion: 1\nentries:\n- {sourceId: ja-1, slug: same}\n- {sourceId: ja-2, slug: same}\n",
	})
	// An existing target is not replaced by this plan.
	existing := filepath.Join(repo, "src", "content", "posts", "2020", "2020-01-03-intro")
	if err := os.MkdirAll(existing, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(existing, "en.md"), []byte("mine"), 0o644); err != nil {
		t.Fatal(err)
	}
	conv := defaultCanned()
	conv.analyzed["ja-2"] = cannedEntry{markdown: "## Next\n", headings: []string{"next"}}
	out, err := runPlan(t, repo, snapshot, "decisions", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	var codes []string
	for _, b := range readPlan(t, out).Blockers {
		codes = append(codes, b.SourceID+" "+b.Code)
	}
	slices.Sort(codes)
	want := []string{"en-1 target-exists", "ja-1 unresolved-fragment", "ja-2 duplicate-slug"}
	if !slices.Equal(codes, want) {
		t.Errorf("blockers = %q, want %q", codes, want)
	}
}

func TestPlanRejectsInconsistentDecisions(t *testing.T) {
	for _, tc := range []struct {
		name, file, body, want string
	}{
		{"unknown pair source", "pairs.yaml", "schemaVersion: 1\napproved:\n- {ja: nope}\n", `unknown sourceId "nope"`},
		{"pair locale", "pairs.yaml", "schemaVersion: 1\napproved:\n- {en: ja-1}\n", "ja-1 is a ja entry, not en"},
		{"two groups", "pairs.yaml", "schemaVersion: 1\napproved:\n- {ja: ja-1, en: en-1}\n- {ja: ja-1}\n", "more than one approved group"},
		{"article key", "pairs.yaml", "schemaVersion: 1\napproved:\n- {ja: ja-1, articleKey: intro}\n", `articleKey "intro"`},
		{"unknown entry", "entries.yaml", "schemaVersion: 1\nentries:\n- {sourceId: nope, slug: x}\n", `unknown sourceId "nope"`},
		{"duplicate entry", "entries.yaml", "schemaVersion: 1\nentries:\n- {sourceId: ja-1}\n- {sourceId: ja-1}\n", "appears twice"},
		{"category conflict", "categories.yaml", "schemaVersion: 1\nmappings:\n- {locale: ja, category: Go, topic: a}\n- {locale: ja, category: Go, topic: b}\n", `maps to both "a" and "b"`},
		{"asset conflict", "assets.yaml", "schemaVersion: 1\nassets:\n- {sourceUrl: u, owned: true}\n- {sourceUrl: u, owned: false}\n", "both owned and not owned"},
		{"unknown field", "pairs.yaml", "schemaVersion: 1\napprove: []\n", "unknown field"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo, snapshot, _ := planFixture(t, map[string]string{tc.file: tc.body})
			out, err := runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
			requireExit(t, err, 1, tc.want)
			if _, err := os.Stat(out); !os.IsNotExist(err) {
				t.Errorf("output was written: %v", err)
			}
		})
	}
}

func TestPlanRejectsUnusableInputs(t *testing.T) {
	repo, snapshot, _ := planFixture(t, nil)
	conv := defaultCanned()
	var stdout bytes.Buffer
	run := func(input, out string) error {
		return plan(PlanOptions{Dir: repo, Config: filepath.Join(repo, "cfgb.yaml"), Input: input, Out: out, Force: true, Stdout: &stdout},
			planEnv{convert: conv.convert, client: &http.Client{Transport: newFakeServer()}})
	}
	requireExit(t, run("", "plan"), 2, "requires --input")
	requireExit(t, run("snapshot", ""), 2, "requires --out")
	requireExit(t, run("decisions", "plan"), 1, "E_HATENA_SNAPSHOT")
	// A changed body no longer matches the inventory.
	var snap Snapshot
	readJSON(t, filepath.Join(snapshot, InventoryFile), &snap)
	if err := os.WriteFile(filepath.Join(snapshot, filepath.FromSlash(snap.Blogs[0].Entries[0].Content.File)), []byte("edited"), 0o600); err != nil {
		t.Fatal(err)
	}
	requireExit(t, run("snapshot", "plan"), 1, "does not match its recorded SHA-256")
	// A blog locale that cfgb.yaml does not enable cannot be written.
	repo2, snapshot2, _ := planFixture(t, nil)
	if err := os.WriteFile(filepath.Join(repo2, "cfgb.yaml"), []byte(strings.Replace(planConfig, "  en:\n    label: English\n", "", 1)), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := runPlan(t, repo2, snapshot2, "", conv, nil)
	requireExit(t, err, 1, `locale "en", which cfgb.yaml does not enable`)
}

func TestPlanKeepsUnavailableAssetsRemote(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	assets := newFakeServer()
	assets.add("https://img.example.invalid/owned.png", fakeResponse{status: http.StatusNotFound})
	out, err := runPlan(t, repo, snapshot, "decisions", defaultCanned(), assets)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	if len(p.Articles[0].Assets) != 0 {
		t.Errorf("assets = %+v", p.Articles[0].Assets)
	}
	if !slices.ContainsFunc(p.Articles[0].Variants[1].Findings, func(f Finding) bool {
		return f.Code == "asset-unavailable" && strings.Contains(f.Message, "404")
	}) {
		t.Errorf("findings = %+v", p.Articles[0].Variants[1].Findings)
	}

	// A transport failure stops the plan.
	assets = newFakeServer()
	assets.add("https://img.example.invalid/owned.png", fakeResponse{err: errors.New("connection reset")})
	_, err = runPlan(t, repo, snapshot, "decisions", defaultCanned(), assets)
	requireExit(t, err, 3, "connection reset")
}

func TestPlanCandidates(t *testing.T) {
	repo, snapshot, _ := planFixture(t, nil)
	conv := defaultCanned()
	// en-1 links to ja-1; both share an outbound link.
	conv.analyzed["en-1"] = cannedEntry{markdown: "x", urls: []urlRef{
		{URL: "https://ja.example.invalid/entry/2020/01/02/030405", Kind: "link"},
		{URL: "https://shared.example.invalid/", Kind: "link"},
	}}
	ja1 := conv.analyzed["ja-1"]
	ja1.urls = append(ja1.urls, urlRef{URL: "https://shared.example.invalid/", Kind: "link"})
	conv.analyzed["ja-1"] = ja1
	out, err := runPlan(t, repo, snapshot, "", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := readOutput(t, out, "candidates.yaml")
	if !strings.Contains(got, `- score: 5
  signals: ["en links to ja", "1 shared outbound links", "published within 7 days"]
  # en Title en-1
  en: "en-1"
  # ja Title ja-1
  ja: "ja-1"
`) || strings.Count(got, "- score:") != 1 {
		t.Errorf("candidates =\n%s", got)
	}
	// The same inputs give the same report.
	again, err := runPlan(t, repo, snapshot, "", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	if readOutput(t, again, "candidates.yaml") != got {
		t.Error("candidate report is not deterministic")
	}
}

func TestDerivedSlug(t *testing.T) {
	for alternate, want := range map[string]string{
		"https://b.example/entry/2020/01/02/030405":                             "20200102-030405",
		"https://b.example/entry/rootless-squid":                                "rootless-squid",
		"https://b.example/entry/2021/07/25/Caching_Unstructured_Objects_using": "2021-07-25-caching-unstructured-objects-using",
		"https://b.example/entry/%E6%97%A5%E6%9C%AC":                            "20200102-030405",
	} {
		published := mustTime(t, "2020-01-02T03:04:05+09:00")
		if got := derivedSlug(sourceEntry{Entry: Entry{AlternateURL: alternate, Published: &published}}); got != want {
			t.Errorf("derivedSlug(%s) = %q, want %q", alternate, got, want)
		}
	}
}

func TestURLKey(t *testing.T) {
	for raw, want := range map[string]string{
		"http://B.example:80/entry/a?x=1#frag": "https://b.example/entry/a?x=1",
		"https://b.example/entry/%e6%97%a5":    "https://b.example/entry/%E6%97%A5",
		"https://b.example/entry/日":            "https://b.example/entry/%E6%97%A5",
		"https://b.example:8443/entry/a":       "https://b.example:8443/entry/a",
	} {
		if got, err := urlKey(raw); err != nil || got != want {
			t.Errorf("urlKey(%s) = %q, %v; want %q", raw, got, err, want)
		}
	}
	if _, err := urlKey("mailto:a@b.example"); err == nil {
		t.Error("mailto accepted")
	}
}

func TestPublicAddress(t *testing.T) {
	for addr, want := range map[string]bool{
		"93.184.216.34": true, "2606:2800:220:1::1": true,
		"127.0.0.1": false, "10.1.2.3": false, "192.168.0.1": false, "169.254.169.254": false,
		"100.64.0.1": false, "::1": false, "fd00::1": false, "fe80::1": false, "::ffff:127.0.0.1": false, "0.0.0.0": false,
	} {
		if got := publicAddress(netip.MustParseAddr(addr)); got != want {
			t.Errorf("publicAddress(%s) = %v", addr, got)
		}
	}
}

func TestImageType(t *testing.T) {
	for _, tc := range []struct {
		raw, path, mime, ext string
	}{
		{string(pngBytes), "/a", "image/png", ".png"},
		{"\xff\xd8\xff\xe0", "/a.jpg", "image/jpeg", ".jpg"},
		{`<svg xmlns="http://www.w3.org/2000/svg"/>`, "/a.SVG", "image/svg+xml", ".svg"},
		{`<svg xmlns="http://www.w3.org/2000/svg"/>`, "/a.txt", "", ""},
		{"<html></html>", "/a.png", "", ""},
	} {
		if mime, ext := imageType([]byte(tc.raw), tc.path); mime != tc.mime || ext != tc.ext {
			t.Errorf("imageType(%q) = %s %s", tc.path, mime, ext)
		}
	}
}

func mustTime(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}
