package hatena

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"maps"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/goccy/go-yaml"

	"github.com/ymmt2005/cfgb/internal/build"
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

// testBlog is a captured blog: locale, Hatena blog ID and Atom entries.
type testBlog struct {
	locale, id string
	entries    []string
}

// planFixture captures a ja blog and an en blog and returns the repository
// directory and snapshot path.
func planFixture(t *testing.T, decisions map[string]string) (repo, snapshot, decisionsDir string) {
	t.Helper()
	return planRepo(t, decisions, defaultBlogs("ja")...)
}

// defaultBlogs are the fixture's blogs; jaID is the ja blog's ID.
func defaultBlogs(jaID string) []testBlog {
	return []testBlog{
		{"ja", jaID, []string{
			planEntry("ja-1", "https://ja.example.invalid/entry/2020/01/02/030405", "2020-01-02T03:04:05+09:00", "text/x-markdown", "one", "no", "技術", "Go"),
			planEntry("ja-2", "https://ja.example.invalid/entry/2020/02/03/040506", "2020-02-03T04:05:06+09:00", "text/x-markdown", "two", "no", "技術"),
			planEntry("ja-draft", "https://ja.example.invalid/entry/2020/03/01/000000", "2020-03-01T00:00:00+09:00", "text/x-markdown", "draft", "yes"),
		}},
		{"en", "en", []string{
			planEntry("en-1", "https://en.example.invalid/entry/intro", "2020-01-03T03:04:05+09:00", "text/x-markdown", "one", "no", "Engineering"),
		}},
	}
}

// planRepo captures blogs into a new repository with decisions.
func planRepo(t *testing.T, decisions map[string]string, blogs ...testBlog) (repo, snapshot, decisionsDir string) {
	t.Helper()
	run := newTestRun()
	var specs []string
	for _, b := range blogs {
		singlePageBlog(run.server, b.id, feed("", b.entries...))
		specs = append(specs, b.locale+"="+b.id)
	}
	repo = t.TempDir()
	if err := run.inventory(repo, "snapshot", specs...); err != nil {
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
	anchors   []string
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
				"anchors": canned.anchors, "fragments": canned.fragments, "findings": canned.findings,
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
	return runPlanWith(repo, snapshot, decisions, conv, &http.Client{Transport: assets})
}

func runPlanWith(repo, snapshot, decisions string, conv *cannedConverter, client *http.Client) (string, error) {
	out := filepath.Join(repo, "plan")
	var stdout, stderr bytes.Buffer
	err := plan(PlanOptions{
		Dir: repo, Config: filepath.Join(repo, "cfgb.yaml"), Input: snapshot, Decisions: decisions, Out: out,
		Force: true, Stdout: &stdout, Stderr: &stderr,
	}, planEnv{convert: conv.convert, client: client})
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
	// The default locale comes first.
	if len(intro.Variants) != 2 || intro.Variants[0].Locale != "ja" || intro.Variants[0].TargetURL != "/ja/posts/intro/" ||
		intro.Variants[0].File.Path != "posts/2020/2020-01-02-intro/ja.md" || intro.Variants[1].TargetURL != "/en/posts/introduction/" ||
		intro.Variants[0].Action != actionCreate || intro.Variants[0].ObservedTargetHash != "" {
		t.Errorf("variants = %+v", intro.Variants)
	}
	// One owned image shared by both variants is stored once.
	sha := digest(pngBytes)
	if len(intro.Assets) != 1 || intro.Assets[0].Path != "posts/2020/2020-01-02-intro/assets/"+sha[:16]+".png" || intro.Assets[0].MIME != "image/png" {
		t.Errorf("assets = %+v", intro.Assets)
	}
	ja := readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-01-02-intro", "ja.md"))
	want := "---\ntitle: Title ja-1\nslug: intro\npublishedAt: \"2020-01-02T03:04:05+09:00\"\ntopics:\n- software-engineering\n- go\nsummary: \"A summary: with colon\"\n---\n" +
		"## Intro\n\n[next](/ja/posts/next/#next)\n\n![i](./assets/" + sha[:16] + ".png)\n\n![o](https://img.example.invalid/other.png)\n"
	if ja != want {
		t.Errorf("ja.md =\n%s\nwant\n%s", ja, want)
	}
	if got := digest([]byte(ja)); intro.Variants[0].File.SHA256 != got {
		t.Errorf("recorded hash %s, file hash %s", intro.Variants[0].File.SHA256, got)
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
	// An existing target without a manifest entry is a conflict, not a blocker.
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
	p := readPlan(t, out)
	var codes []string
	for _, b := range p.Blockers {
		codes = append(codes, b.SourceID+" "+b.Code)
	}
	slices.Sort(codes)
	want := []string{"ja-1 unresolved-fragment", "ja-2 duplicate-slug"}
	if !slices.Equal(codes, want) {
		t.Errorf("blockers = %q, want %q", codes, want)
	}
	var en Variant
	for _, a := range p.Articles {
		for _, v := range a.Variants {
			if v.SourceID == "en-1" {
				en = v
			}
		}
	}
	if en.Action != actionConflict || en.Reason != "unowned-target" || en.ObservedTargetHash != prefixedDigest([]byte("mine")) {
		t.Errorf("en-1 = %+v", en)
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
		{"slug with a slash", "entries.yaml", "schemaVersion: 1\nentries:\n- {sourceId: ja-1, slug: ../../escaped}\n", `slug "../../escaped" cannot name a directory`},
		{"dot-dot slug", "entries.yaml", "schemaVersion: 1\nentries:\n- {sourceId: ja-2, slug: ..}\n", `slug ".." cannot name a directory`},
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

	// An image the client refuses to fetch stays remote.
	refused := "http://127.0.0.1:9/owned.png"
	repo, snapshot, _ = planFixture(t, map[string]string{
		"assets.yaml": "schemaVersion: 1\nassets:\n- {sourceUrl: '" + refused + "', owned: true}\n",
	})
	conv := defaultCanned()
	conv.analyzed["ja-2"] = cannedEntry{markdown: "![i](" + refused + ")\n", urls: []urlRef{{URL: refused, Kind: "image"}}}
	out, err = runPlanWith(repo, snapshot, "decisions", conv, assetClient())
	if err != nil {
		t.Fatal(err)
	}
	articles := readPlan(t, out).Articles
	next := articles[slices.IndexFunc(articles, func(a Article) bool { return a.Variants[0].SourceID == "ja-2" })]
	if len(next.Assets) != 0 || !slices.ContainsFunc(next.Variants[0].Findings, func(f Finding) bool {
		return f.Code == "asset-unavailable" && strings.Contains(f.Message, "refused: non-public address 127.0.0.1")
	}) {
		t.Errorf("article = %+v", next)
	}
}

// Hatena's updated is the posting date the author sets; app:edited is the
// last modification.
func TestPlanUsesPostingDates(t *testing.T) {
	entry := func(id, path, published, updated, edited string) string {
		return fmt.Sprintf(`<entry><id>%[1]s</id><link rel="alternate" type="text/html" href="https://ja.example.invalid/entry/%[2]s"/><title>Title %[1]s</title><published>%[3]s</published><updated>%[4]s</updated><app:edited>%[5]s</app:edited><content type="text/x-markdown">x</content><app:control><app:draft>no</app:draft></app:control></entry>`,
			id, path, published, updated, edited)
	}
	repo, snapshot, _ := planRepo(t, nil, testBlog{"ja", "ja", []string{
		entry("backdated", "2008/01/01/000000", "2013-09-02T11:28:23+09:00", "2008-01-01T00:00:00+09:00", "2013-09-03T00:00:00+09:00"),
		entry("unedited", "2020/05/06/070809", "2020-05-06T07:08:09+09:00", "2020-05-06T07:08:09+09:00", "2020-05-06T07:08:09+09:00"),
	}})
	out, err := runPlan(t, repo, snapshot, "", &cannedConverter{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	if keys := []string{p.Articles[0].ArticleKey, p.Articles[1].ArticleKey}; !slices.Equal(keys, []string{"2008/2008-01-01-20080101-000000", "2020/2020-05-06-20200506-070809"}) {
		t.Fatalf("article keys = %q", keys)
	}
	backdated := readOutput(t, out, filepath.Join("content", "posts", "2008", "2008-01-01-20080101-000000", "ja.md"))
	if !strings.Contains(backdated, "publishedAt: \"2008-01-01T00:00:00+09:00\"\nupdatedAt: \"2013-09-03T00:00:00+09:00\"\n") {
		t.Errorf("backdated entry =\n%s", backdated)
	}
	if unedited := readOutput(t, out, filepath.Join("content", "posts", "2020", "2020-05-06-20200506-070809", "ja.md")); strings.Contains(unedited, "updatedAt") {
		t.Errorf("unedited entry =\n%s", unedited)
	}
}

// After a move to a custom domain, links that still use the hatenablog
// domain (the blog ID) are mapped like links to the custom domain.
func TestPlanMapsLinksThroughTheBlogID(t *testing.T) {
	repo, snapshot, _ := planRepo(t, nil, defaultBlogs("ja.hatenablog.example")...)
	conv := defaultCanned()
	conv.analyzed["ja-1"] = cannedEntry{
		markdown: "[next](https://ja.hatenablog.example/entry/2020/02/03/040506) [gone](https://ja.hatenablog.example/entry/2019/01/01/000000)",
		urls: []urlRef{
			{URL: "https://ja.hatenablog.example/entry/2020/02/03/040506", Kind: "link"},
			{URL: "https://ja.hatenablog.example/entry/2019/01/01/000000", Kind: "link"},
		},
	}
	out, err := runPlan(t, repo, snapshot, "", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	ja := readOutput(t, out, filepath.Join("content", p.Articles[0].Variants[0].File.Path))
	if !strings.Contains(ja, "[next](/ja/posts/20200203-040506/)") {
		t.Errorf("ja-1 =\n%s", ja)
	}
	if !slices.ContainsFunc(p.Articles[0].Variants[0].Findings, func(f Finding) bool {
		return f.Code == "unmapped-source-link" && strings.Contains(f.Message, "2019/01/01")
	}) {
		t.Errorf("findings = %+v", p.Articles[0].Variants[0].Findings)
	}
}

// Links to an id or anchor name in raw HTML resolve like heading links.
func TestPlanResolvesAuthoredAnchors(t *testing.T) {
	repo, snapshot, _ := planFixture(t, nil)
	conv := defaultCanned()
	conv.analyzed["ja-1"] = cannedEntry{
		markdown: "[here](#top) [there](https://ja.example.invalid/entry/2020/02/03/040506#detail)",
		urls: []urlRef{
			{URL: "#top", Kind: "link"},
			{URL: "https://ja.example.invalid/entry/2020/02/03/040506#detail", Kind: "link"},
		},
		anchors: []string{"top"},
	}
	conv.analyzed["ja-2"] = cannedEntry{markdown: "<a id=\"detail\"></a>", anchors: []string{"detail"}}
	out, err := runPlan(t, repo, snapshot, "", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	if len(p.Blockers) != 0 {
		t.Errorf("blockers = %+v", p.Blockers)
	}
	if ja := readOutput(t, out, filepath.Join("content", p.Articles[0].Variants[0].File.Path)); !strings.Contains(ja, "[there](/ja/posts/20200203-040506/#detail)") {
		t.Errorf("ja-1 =\n%s", ja)
	}
}

// An entry without a captured body is planned with an empty one.
func TestPlanEntryWithoutContent(t *testing.T) {
	repo, snapshot, _ := planRepo(t, nil, testBlog{"ja", "ja", []string{
		`<entry><id>empty</id><link rel="alternate" type="text/html" href="https://ja.example.invalid/entry/empty"/><title>Empty</title><updated>2020-01-02T03:04:05+09:00</updated><app:control><app:draft>no</app:draft></app:control></entry>`,
	}})
	out, err := runPlan(t, repo, snapshot, "", &cannedConverter{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if v := readPlan(t, out).Articles[0].Variants[0]; v.SourceHash != prefixedDigest(nil) {
		t.Errorf("variant = %+v", v)
	}
}

// The proposed decision files load as decisions and keep what plan proposed,
// whatever the titles and categories contain.
func TestPlanProposalsAreDecisionFiles(t *testing.T) {
	odd := `C: #"x" 'y'`
	entry := func(id, title string) string {
		return fmt.Sprintf(`<entry><id>%[1]s</id><link rel="alternate" type="text/html" href="https://ja.example.invalid/entry/%[1]s"/><title>%[2]s</title><updated>2020-01-02T03:04:05+09:00</updated><category term="%[3]s"/><content type="text/x-markdown">x</content><app:control><app:draft>no</app:draft></app:control></entry>`,
			id, html.EscapeString(title), html.EscapeString(odd))
	}
	repo, snapshot, _ := planRepo(t, nil,
		testBlog{"ja", "ja", []string{entry("ja-odd", "Title: \"quoted\" #1\n- second: line")}},
		testBlog{"en", "en", []string{entry("en-odd", "Title: \"quoted\" #1\n- second: line")}},
	)
	conv := &cannedConverter{analyzed: map[string]cannedEntry{
		"ja-odd": {markdown: "![i](https://img.example.invalid/owned.png)", urls: []urlRef{{URL: "https://img.example.invalid/owned.png", Kind: "image"}}},
	}}
	out, err := runPlan(t, repo, snapshot, "", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	d, err := loadDecisions(filepath.Join(out, "proposed"))
	if err != nil {
		t.Fatal(err)
	}
	var slugs []string
	for _, e := range d.Entries.Entries {
		slugs = append(slugs, e.SourceID+" "+e.Slug)
	}
	if !slices.Equal(slugs, []string{"en-odd en-odd", "ja-odd ja-odd"}) {
		t.Errorf("entries = %q", slugs)
	}
	if len(d.Categories.Mappings) != 2 || d.Categories.Mappings[0].Category != odd || d.Categories.Mappings[0].Topic != "c-x-y" {
		t.Errorf("categories = %+v", d.Categories.Mappings)
	}
	if len(d.Assets.Assets) != 1 || d.Assets.Assets[0].SourceURL != "https://img.example.invalid/owned.png" {
		t.Errorf("assets = %+v", d.Assets.Assets)
	}
	var candidates struct {
		Candidates []map[string]any `yaml:"candidates"`
	}
	if err := yaml.Unmarshal([]byte(readOutput(t, out, "candidates.yaml")), &candidates); err != nil || len(candidates.Candidates) != 1 {
		t.Errorf("candidates = %+v, %v", candidates, err)
	}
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
  signals: ["en links to ja", "1 shared outbound links", "posted within 7 days"]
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
		posted := mustTime(t, "2020-01-02T03:04:05+09:00")
		if got := derivedSlug(sourceEntry{Entry: Entry{AlternateURL: alternate, Updated: &posted}}); got != want {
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
		// An .svg URL that serves something else is not an image.
		{"Service temporarily unavailable", "/a.svg", "", ""},
		{`<?xml version="1.0"?><error>gone</error>`, "/a.svg", "", ""},
		{"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?>\n<!DOCTYPE svg [<!ENTITY ns \"http://www.w3.org/2000/svg\">]>\n<svg xmlns=\"&ns;\"/>",
			"/a.svg", "image/svg+xml", ".svg"},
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

// A failed converter run or an unusable result is an I/O failure (exit 3).
func TestRunConverterFailures(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the node stub is a shell script")
	}
	for _, tc := range []struct {
		name, script, want string
	}{
		{"node fails", "exit 1", "E_TOOLCHAIN: node src/migration/hatena-cli.mjs"},
		{"no result", "exit 0", "result.json"},
		{"bad result", `printf 'not json' > "$4"`, "decode analyze result"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tools := t.TempDir()
			if err := os.WriteFile(filepath.Join(tools, "node"), []byte("#!/bin/sh\n"+tc.script+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", tools)
			var result analyzeResult
			err := runConverter(&build.Renderer{Dir: t.TempDir()}, io.Discard, "analyze", analyzeJob{}, &result)
			requireExit(t, err, 3, tc.want)
		})
	}
}

// Locales name staged files; none is written outside the plan directory.
func TestPlanKeepsStagedFilesInsideItsOutput(t *testing.T) {
	escape := "../../../../../escaped"
	repo, snapshot, _ := planRepo(t, nil, testBlog{"ja", "ja", nil}, testBlog{escape, "x", []string{
		planEntry("x-1", "https://x.example.invalid/entry/a", "2020-01-02T03:04:05+09:00", "text/x-markdown", "x", "no"),
	}})
	config := strings.Replace(planConfig, "  en:\n    label: English\n", "  en:\n    label: English\n  "+quote(escape)+":\n    label: X\n", 1)
	if err := os.WriteFile(filepath.Join(repo, "cfgb.yaml"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := runPlan(t, repo, snapshot, "", &cannedConverter{analyzed: map[string]cannedEntry{}}, nil)
	requireExit(t, err, 3, "escapes")
	matches, globErr := filepath.Glob(filepath.Join(repo, "escaped*"))
	if globErr != nil {
		t.Fatal(globErr)
	}
	if len(matches) != 0 {
		t.Errorf("written outside the plan: %q", matches)
	}
}

// Groups that share an article key are a blocker, and the staged files of
// the first are not overwritten by the others.
func TestPlanStagesOneGroupPerArticleKey(t *testing.T) {
	decisions := maps.Clone(fullDecisions)
	decisions["pairs.yaml"] = "schemaVersion: 1\napproved:\n- ja: ja-1\n  en: en-1\n  articleKey: 2020/2020-02-03-next\nrejected: []\n"
	repo, snapshot, _ := planFixture(t, decisions)
	out, err := runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
	if err != nil {
		t.Fatal(err)
	}
	p := readPlan(t, out)
	if !slices.ContainsFunc(p.Blockers, func(f Finding) bool { return f.Code == "duplicate-article-key" }) {
		t.Fatalf("blockers = %+v", p.Blockers)
	}
	unstaged := 0
	for _, a := range p.Articles {
		if a.Sidecar.Path == "" {
			unstaged++
			if !slices.ContainsFunc(a.Variants, func(v Variant) bool { return v.File.Path == "" }) {
				t.Errorf("unstaged article with files: %+v", a)
			}
			continue
		}
		files := []PlannedFile{a.Sidecar}
		for _, v := range a.Variants {
			files = append(files, v.File)
		}
		for _, f := range files {
			if got := digest([]byte(readOutput(t, out, filepath.Join("content", f.Path)))); got != f.SHA256 {
				t.Errorf("%s: staged %s, plan records %s", f.Path, got, f.SHA256)
			}
		}
	}
	if unstaged != 1 {
		t.Errorf("unstaged articles = %d, want 1", unstaged)
	}
	if review := readOutput(t, out, "review.md"); !strings.Contains(review, "not staged: its article key is used by another group") {
		t.Errorf("review.md =\n%s", review)
	}
}

// Relative URLs that name nothing planned keep pointing at the source blog,
// and links to a downloaded image open the local copy.
func TestPlanResolvesUnplannedAndImageLinks(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	conv := defaultCanned()
	owned := "https://img.example.invalid/owned.png"
	conv.analyzed["ja-2"] = cannedEntry{
		markdown: "## Next\n\n![p](/images/photo.png) [gone](/entry/missing) [up](../about) [same](#next)\n\n[![i](" + owned + ")](" + owned + ")\n",
		urls: []urlRef{
			{URL: "/images/photo.png", Kind: "image"}, {URL: "/entry/missing", Kind: "link"},
			{URL: "../about", Kind: "link"}, {URL: "#next", Kind: "link"},
			{URL: owned, Kind: "image"}, {URL: owned, Kind: "link"},
		},
		headings: []string{"next"}, fragments: map[string]string{"old": "next"},
	}
	out, err := runPlan(t, repo, snapshot, "decisions", conv, nil)
	if err != nil {
		t.Fatal(err)
	}
	var job rewriteEntry
	for _, e := range conv.rewrites {
		if e.ID == "ja-2" {
			job = e
		}
	}
	local := "./" + assetPath(digest(pngBytes), ".png")
	want := map[string]replacement{
		"image /images/photo.png": {URL: "https://ja.example.invalid/images/photo.png", Absolute: "https://ja.example.invalid/images/photo.png"},
		"link /entry/missing":     {URL: "https://ja.example.invalid/entry/missing", Absolute: "https://ja.example.invalid/entry/missing"},
		"link ../about":           {URL: "https://ja.example.invalid/entry/2020/02/about", Absolute: "https://ja.example.invalid/entry/2020/02/about"},
		"link #next":              {URL: "#next", Absolute: "https://new.example.invalid/ja/posts/next/#next"},
		"image " + owned:          {URL: local, Absolute: local},
		"link " + owned:           {URL: local},
	}
	if !maps.Equal(job.Replacements, want) {
		t.Errorf("replacements = %+v\nwant %+v", job.Replacements, want)
	}
	articles := readPlan(t, out).Articles
	next := articles[slices.IndexFunc(articles, func(a Article) bool { return a.Variants[0].SourceID == "ja-2" })]
	if !slices.ContainsFunc(next.Variants[0].Findings, func(f Finding) bool {
		return f.Code == "unmapped-source-link" && strings.Contains(f.Message, "/entry/missing")
	}) {
		t.Errorf("findings = %+v", next.Variants[0].Findings)
	}
}

// A planned slug that an existing article at another path uses is a blocker:
// build would reject the pair. The article's own path is not a collision.
func TestPlanBlocksSlugsOfExistingArticles(t *testing.T) {
	repo, snapshot, _ := planFixture(t, fullDecisions)
	out, err := runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
	if err != nil {
		t.Fatal(err)
	}
	intro := readOutput(t, out, "content/posts/2020/2020-01-02-intro/ja.md")
	putFile(t, filepath.Join(repo, "src", "content", "posts", "2019", "2019-05-01-existing", "ja.md"), intro)
	// The planned target itself already holds the same article.
	putFile(t, filepath.Join(repo, "src", "content", "posts", "2020", "2020-01-02-intro", "en.md"),
		readOutput(t, out, "content/posts/2020/2020-01-02-intro/en.md"))
	out, err = runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var codes []string
	for _, b := range readPlan(t, out).Blockers {
		codes = append(codes, b.SourceID+" "+b.Code+": "+b.Message)
	}
	if want := []string{`ja-1 slug-exists: slug "intro" is already used in ja by posts/2019/2019-05-01-existing`}; !slices.Equal(codes, want) {
		t.Errorf("blockers = %q, want %q", codes, want)
	}
}

// Existing articles are found through symlinked year and key directories, as
// build stages them, and an article at the planned path does not hide another
// one with the same slug.
func TestPlanFindsEveryExistingSlug(t *testing.T) {
	for _, tc := range []struct {
		name  string
		place func(t *testing.T, repo, article string)
		want  string
	}{
		{"symlinked year", func(t *testing.T, repo, article string) {
			putFile(t, filepath.Join(repo, "archive", "2019", "2019-05-01-existing", "ja.md"), article)
			if err := os.Symlink(filepath.Join("..", "..", "..", "archive", "2019"), filepath.Join(repo, "src", "content", "posts", "2019")); err != nil {
				t.Fatal(err)
			}
		}, "posts/2019/2019-05-01-existing"},
		{"symlinked key", func(t *testing.T, repo, article string) {
			putFile(t, filepath.Join(repo, "archive", "existing", "ja.md"), article)
			if err := os.MkdirAll(filepath.Join(repo, "src", "content", "posts", "2019"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(filepath.Join("..", "..", "..", "..", "archive", "existing"), filepath.Join(repo, "src", "content", "posts", "2019", "2019-05-01-existing")); err != nil {
				t.Fatal(err)
			}
		}, "posts/2019/2019-05-01-existing"},
		{"planned path listed last", func(t *testing.T, repo, article string) {
			putFile(t, filepath.Join(repo, "src", "content", "posts", "2019", "2019-05-01-existing", "ja.md"), article)
			putFile(t, filepath.Join(repo, jaIntro), article)
		}, "posts/2019/2019-05-01-existing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo, snapshot, _ := planFixture(t, fullDecisions)
			out, err := runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(repo, "src", "content", "posts"), 0o755); err != nil {
				t.Fatal(err)
			}
			tc.place(t, repo, readOutput(t, out, "content/posts/2020/2020-01-02-intro/ja.md"))
			out, err = runPlan(t, repo, snapshot, "decisions", defaultCanned(), nil)
			if err != nil {
				t.Fatal(err)
			}
			blockers := readPlan(t, out).Blockers
			if len(blockers) != 1 || blockers[0].Code != "slug-exists" || !strings.HasSuffix(blockers[0].Message, "by "+tc.want) {
				t.Errorf("blockers = %+v", blockers)
			}
		})
	}
}
