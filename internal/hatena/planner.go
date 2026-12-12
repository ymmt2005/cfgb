package hatena

import (
	"cmp"
	"fmt"
	"maps"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/config"
	"github.com/ymmt2005/cfgb/internal/frontmatter"
)

type planner struct {
	cfg         *config.File
	contentRoot string
	siteURL     string
	now         time.Time
	decisions   Decisions
	entryDecs   map[string]EntryDecision
	owned       map[string]bool
	groups      []*group
	excluded    []Excluded
	blockers    []Finding
	byID        map[string]*variant
	urlIndex    map[string]*variant
	sourceHosts map[string]bool
	images      map[string][]string // absolute image URL -> source IDs
	categories  map[[2]string]int   // (locale, category) -> entries
	users       map[string]bool     // Hatena IDs from the snapshot's service URLs
	assetData   map[string][]byte   // fetched asset bytes by SHA-256
}

type group struct {
	key        string
	variants   []*variant
	assets     []PlanAsset
	assetByURL map[string]string
}

type variant struct {
	entry     sourceEntry
	group     *group
	slug      string
	route     string
	topics    []string
	summary   string
	markdown  string
	findings  []Finding
	fragments map[string]string
	headings  []string
	anchors   []string
	urls      []urlRef
}

type urlRef struct {
	URL  string `json:"url"`
	Kind string `json:"kind"`
}

func (v *variant) note(level, code, format string, args ...any) {
	v.findings = append(v.findings, Finding{SourceID: v.entry.ID, Level: level, Code: code, Message: fmt.Sprintf(format, args...)})
}

func decisionError(format string, args ...any) error {
	return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_DECISION: "+format, args...)}
}

// newPlanner checks decisions against the snapshot and settles groups, slugs,
// article keys, routes and topics. Errors are *build.ExitError values.
func newPlanner(cfg *config.File, contentRoot string, snapshot loadedSnapshot, d Decisions) (*planner, error) {
	entries := snapshot.entries
	p := &planner{
		cfg: cfg, contentRoot: contentRoot, now: time.Now(), decisions: d,
		siteURL:   strings.TrimRight(cfg.Site.BaseURL, "/"),
		entryDecs: map[string]EntryDecision{}, owned: map[string]bool{},
		byID: map[string]*variant{}, urlIndex: map[string]*variant{}, sourceHosts: map[string]bool{},
		images: map[string][]string{}, categories: map[[2]string]int{}, users: map[string]bool{}, assetData: map[string][]byte{},
	}
	for _, blog := range snapshot.Blogs {
		if u, err := url.Parse(blog.ServiceURL); err == nil {
			if user, _, ok := strings.Cut(strings.TrimPrefix(u.Path, "/"), "/"); ok {
				p.users[user] = true
			}
		}
	}
	sources := map[string]sourceEntry{}
	for _, e := range entries {
		if _, ok := cfg.Locales[e.Locale]; !ok {
			return nil, decisionError("entry %s is in locale %q, which cfgb.yaml does not enable", e.ID, e.Locale)
		}
		sources[e.ID] = e
		for _, host := range e.hosts() {
			p.sourceHosts[host] = true
		}
	}
	for _, e := range d.Entries.Entries {
		if _, ok := sources[e.SourceID]; !ok {
			return nil, decisionError("entries.yaml: unknown sourceId %q", e.SourceID)
		}
		if _, dup := p.entryDecs[e.SourceID]; dup {
			return nil, decisionError("entries.yaml: sourceId %q appears twice", e.SourceID)
		}
		if strings.Contains(e.Slug, "/") || e.Slug == "." || e.Slug == ".." {
			return nil, decisionError("entries.yaml: %s: slug %q cannot name a directory: it contains / or is . or ..", e.SourceID, e.Slug)
		}
		p.entryDecs[e.SourceID] = e
	}
	for _, a := range d.Assets.Assets {
		if prev, dup := p.owned[a.SourceURL]; dup && prev != a.Owned {
			return nil, decisionError("assets.yaml: %s is both owned and not owned", a.SourceURL)
		}
		p.owned[a.SourceURL] = a.Owned
	}
	topicOf := map[[2]string]string{}
	for _, m := range d.Categories.Mappings {
		k := [2]string{m.Locale, m.Category}
		if prev, dup := topicOf[k]; dup && prev != m.Topic {
			return nil, decisionError("categories.yaml: %s category %q maps to both %q and %q", m.Locale, m.Category, prev, m.Topic)
		}
		topicOf[k] = m.Topic
	}

	included := map[string]bool{}
	for _, e := range entries {
		reason := ""
		switch {
		case e.Draft == "yes":
			reason = "draft"
		case e.Preview == "yes":
			reason = "preview"
		}
		if reason != "" {
			p.excluded = append(p.excluded, Excluded{SourceID: e.ID, SourceURL: e.AlternateURL, Title: e.Title, Reason: reason})
			continue
		}
		included[e.ID] = true
	}

	grouped := map[string]bool{}
	for i, pair := range d.Pairs.Approved {
		g := &group{assetByURL: map[string]string{}, key: pair[pairArticleKey]}
		for _, locale := range slices.Sorted(maps.Keys(pair)) {
			if locale == pairArticleKey {
				continue
			}
			id := pair[locale]
			e, ok := sources[id]
			switch {
			case !ok:
				return nil, decisionError("pairs.yaml: approved[%d]: unknown sourceId %q", i, id)
			case e.Locale != locale:
				return nil, decisionError("pairs.yaml: approved[%d]: %s is a %s entry, not %s", i, id, e.Locale, locale)
			case grouped[id]:
				return nil, decisionError("pairs.yaml: %s is in more than one approved group", id)
			}
			grouped[id] = true
			if included[id] {
				g.variants = append(g.variants, &variant{entry: e, group: g})
			}
		}
		if len(g.variants) > 0 {
			p.groups = append(p.groups, g)
		}
	}
	for _, e := range entries {
		if included[e.ID] && !grouped[e.ID] {
			g := &group{assetByURL: map[string]string{}}
			g.variants = []*variant{{entry: e, group: g}}
			p.groups = append(p.groups, g)
		}
	}

	slugs := map[[2]string]*variant{}
	for _, g := range p.groups {
		for _, v := range g.variants {
			p.byID[v.entry.ID] = v
			dec := p.entryDecs[v.entry.ID]
			v.slug = cmp.Or(dec.Slug, derivedSlug(v.entry))
			v.route = "/" + v.entry.Locale + "/posts/" + v.slug + "/"
			v.summary = dec.Summary
			if k := [2]string{v.entry.Locale, v.slug}; slugs[k] != nil {
				p.blockers = append(p.blockers, Finding{SourceID: v.entry.ID, Level: "blocker", Code: "duplicate-slug",
					Message: fmt.Sprintf("slug %q is also used by %s in %s", v.slug, slugs[k].entry.ID, v.entry.Locale)})
			} else {
				slugs[k] = v
			}
			for _, alias := range v.entry.urlAliases() {
				if key, err := urlKey(alias); err == nil {
					p.urlIndex[key] = v
				}
			}
			for _, c := range v.entry.Categories {
				p.categories[[2]string{v.entry.Locale, c}]++
				if topic := topicOf[[2]string{v.entry.Locale, c}]; topic != "" {
					if !slices.Contains(v.topics, topic) {
						v.topics = append(v.topics, topic)
					}
				} else {
					v.note("review", "unmapped-category", "category %q has no topic mapping", c)
				}
			}
			if len(dec.Topics) > 0 {
				v.topics = slices.Clone(dec.Topics)
			}
			if len(v.topics) == 0 {
				v.note("review", "no-topics", "no topics; add a category mapping or topics in entries.yaml")
			}
			if v.summary == "" {
				v.note("review", "no-summary", "no summary; publication requires one")
			}
		}
		slices.SortFunc(g.variants, func(a, b *variant) int { return cmp.Compare(a.entry.Locale, b.entry.Locale) })
		if g.key == "" {
			g.key = p.derivedKey(g)
		} else if err := checkArticleKey(g.key); err != nil {
			return nil, decisionError("pairs.yaml: %v", err)
		}
	}
	keys := map[string]bool{}
	for _, g := range p.groups {
		if keys[g.key] {
			p.blockers = append(p.blockers, Finding{SourceID: g.variants[0].entry.ID, Level: "blocker", Code: "duplicate-article-key",
				Message: fmt.Sprintf("article key %q is used by more than one group", g.key)})
		}
		keys[g.key] = true
		for _, v := range g.variants {
			target := filepath.Join(contentRoot, "posts", filepath.FromSlash(g.key), v.entry.Locale+".md")
			if _, err := os.Lstat(target); err == nil {
				v.note("blocker", "target-exists", "%s already exists", target)
			} else if !os.IsNotExist(err) {
				return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("check target: %w", err)}
			}
		}
	}
	// Stable, so the first of groups sharing a key stays first.
	slices.SortStableFunc(p.groups, func(a, b *group) int { return cmp.Compare(a.key, b.key) })
	return p, nil
}

var datePath = regexp.MustCompile(`^(\d{4})/(\d{2})/(\d{2})/(\d{6})$`)

// entryPath is the entry's Hatena path after /entry/, and whether it is a
// date path.
func entryPath(e sourceEntry) (string, bool) {
	u, err := url.Parse(e.AlternateURL)
	if err != nil {
		return "", false
	}
	p := strings.TrimPrefix(u.Path, "/entry/")
	return p, datePath.MatchString(p)
}

// hosts are the lowercase host names that serve the entry's blog: the one of
// its URL and, after a move to a custom domain, the hatenablog domain that
// remains its blog ID.
func (e sourceEntry) hosts() []string {
	var hosts []string
	if u, err := url.Parse(e.AlternateURL); err == nil && u.Host != "" {
		hosts = append(hosts, strings.ToLower(u.Hostname()))
	}
	if id := strings.ToLower(e.BlogID); id != "" && !slices.Contains(hosts, id) {
		hosts = append(hosts, id)
	}
	return hosts
}

// urlAliases are the entry's URL under each of its blog's hosts.
func (e sourceEntry) urlAliases() []string {
	u, err := url.Parse(e.AlternateURL)
	if err != nil || u.Host == "" {
		return nil
	}
	var aliases []string
	for _, host := range e.hosts() {
		alias := *u
		alias.Host = host
		if port := u.Port(); port != "" && strings.EqualFold(host, u.Hostname()) {
			alias.Host = host + ":" + port
		}
		aliases = append(aliases, alias.String())
	}
	return aliases
}

// derivedSlug proposes a slug from the entry's Hatena path: a custom path is
// lowercased with other characters as single hyphens; a date path keeps its
// digits. entries.yaml replaces it.
func derivedSlug(e sourceEntry) string {
	p, _ := entryPath(e)
	if m := datePath.FindStringSubmatch(p); m != nil {
		return m[1] + m[2] + m[3] + "-" + m[4]
	}
	var b strings.Builder
	hyphen := false
	for _, r := range strings.ToLower(p) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			if hyphen && b.Len() > 0 {
				b.WriteByte('-')
			}
			b.WriteRune(r)
			hyphen = false
		} else {
			hyphen = true
		}
	}
	if posted := e.postedAt(); b.Len() == 0 && posted != nil {
		return posted.Format("20060102-150405")
	}
	return b.String()
}

// derivedKey names a group <YYYY>/<YYYY-MM-DD>-<slug> from its earliest
// posting date and the slug of the default locale's variant, if any.
func (p *planner) derivedKey(g *group) string {
	slug := g.variants[0].slug
	var first *time.Time
	for _, v := range g.variants {
		if v.entry.Locale == p.cfg.Site.DefaultLocale {
			slug = v.slug
		}
		if t := v.entry.postedAt(); t != nil && (first == nil || t.Before(*first)) {
			first = t
		}
	}
	if first == nil {
		return "0000/" + slug
	}
	return first.Format("2006") + "/" + first.Format("2006-01-02") + "-" + slug
}

func checkArticleKey(key string) error {
	year, name, ok := strings.Cut(key, "/")
	if !ok || !frontmatter.IsYear(year) || name == "" || name == "." || name == ".." || strings.Contains(name, "/") {
		return fmt.Errorf("articleKey %q: want <YYYY>/<article key>", key)
	}
	return nil
}

// urlKey normalizes an absolute URL for lookups: HTTPS, lowercase host without
// a default port, the escaped path and the query. Fragments are separate.
func urlKey(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	if u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
		return "", fmt.Errorf("not an HTTP URL")
	}
	host := strings.ToLower(u.Hostname())
	if port := u.Port(); port != "" && port != "80" && port != "443" {
		host += ":" + port
	}
	unescaped, err := url.PathUnescape(u.EscapedPath())
	if err != nil {
		unescaped = u.Path
	}
	key := "https://" + host + (&url.URL{Path: unescaped}).EscapedPath()
	if u.RawQuery != "" {
		key += "?" + u.RawQuery
	}
	return key, nil
}

func (p *planner) variantsInOrder() []*variant {
	var out []*variant
	for _, g := range p.groups {
		out = append(out, g.variants...)
	}
	return out
}

type analyzeJob struct {
	Entries []analyzeEntry `json:"entries"`
}

type analyzeEntry struct {
	ID        string `json:"id"`
	Type      string `json:"type"`
	Body      string `json:"body"`
	Formatted string `json:"formatted"`
}

type analyzeResult struct {
	Entries []struct {
		ID        string            `json:"id"`
		Markdown  string            `json:"markdown"`
		Findings  []Finding         `json:"findings"`
		Headings  []string          `json:"headings"`
		Anchors   []string          `json:"anchors"`
		Fragments map[string]string `json:"fragments"`
		URLs      []urlRef          `json:"urls"`
	} `json:"entries"`
}

// convert runs the renderer's migration script over every planned entry.
func (p *planner) convert(env planEnv) error {
	job := analyzeJob{Entries: []analyzeEntry{}}
	for _, v := range p.variantsInOrder() {
		job.Entries = append(job.Entries, analyzeEntry{ID: v.entry.ID, Type: v.entry.contentType(), Body: v.entry.Body, Formatted: v.entry.Formatted})
	}
	var result analyzeResult
	if err := env.convert("analyze", job, &result); err != nil {
		return err
	}
	for _, r := range result.Entries {
		v := p.byID[r.ID]
		if v == nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("converter returned unknown entry %q", r.ID)}
		}
		v.markdown, v.headings, v.anchors, v.urls = r.Markdown, r.Headings, r.Anchors, r.URLs
		v.fragments = r.Fragments
		if v.fragments == nil {
			v.fragments = map[string]string{}
		}
		for _, f := range r.Findings {
			v.note(f.Level, f.Code, "%s", f.Message)
		}
	}
	return nil
}

type replacement struct {
	URL      string `json:"url"`
	Absolute string `json:"absolute"`
}

type rewriteJob struct {
	Entries []rewriteEntry `json:"entries"`
}

type rewriteEntry struct {
	ID           string                 `json:"id"`
	Type         string                 `json:"type"`
	Markdown     string                 `json:"markdown"`
	Replacements map[string]replacement `json:"replacements"`
}

type rewriteResult struct {
	Entries []struct {
		ID       string `json:"id"`
		Markdown string `json:"markdown"`
	} `json:"entries"`
}

// rewrite maps every URL that analyze reported and applies the replacements.
func (p *planner) rewrite(env planEnv) error {
	job := rewriteJob{Entries: []rewriteEntry{}}
	for _, v := range p.variantsInOrder() {
		repl := map[string]replacement{}
		for _, ref := range v.urls {
			if r, ok := p.resolve(v, ref); ok {
				repl[ref.Kind+" "+ref.URL] = r
			}
		}
		job.Entries = append(job.Entries, rewriteEntry{ID: v.entry.ID, Type: v.entry.contentType(), Markdown: v.markdown, Replacements: repl})
	}
	var result rewriteResult
	if err := env.convert("rewrite", job, &result); err != nil {
		return err
	}
	for _, r := range result.Entries {
		v := p.byID[r.ID]
		if v == nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("converter returned unknown entry %q", r.ID)}
		}
		v.markdown = r.Markdown
	}
	return nil
}

// resolve maps one URL of v: owned images to their article asset, and links
// to planned entries to their new routes with mapped heading fragments.
func (p *planner) resolve(v *variant, ref urlRef) (replacement, bool) {
	base, err := url.Parse(v.entry.AlternateURL)
	if err != nil {
		return replacement{}, false
	}
	u, err := url.Parse(ref.URL)
	if err != nil {
		return replacement{}, false
	}
	if ref.Kind == "image" {
		abs := base.ResolveReference(u)
		if local, ok := v.group.assetByURL[abs.String()]; ok {
			return replacement{URL: local, Absolute: local}, true
		}
		return fromSource(u, abs)
	}
	if u.Scheme == "" && u.Host == "" && u.Path == "" && u.RawQuery == "" {
		if u.Fragment == "" {
			return replacement{}, false
		}
		id, ok := mapFragment(v, u.Fragment)
		if !ok {
			v.note("blocker", "unresolved-fragment", "in-page link #%s matches no heading or anchor", u.Fragment)
			return replacement{}, false
		}
		return replacement{URL: "#" + id, Absolute: p.siteURL + v.route + "#" + id}, true
	}
	abs := base.ResolveReference(u)
	key, err := urlKey(abs.String())
	if err != nil {
		return replacement{}, false
	}
	target, ok := p.urlIndex[key]
	if !ok {
		// A link to a downloaded image opens the local copy. Autolinks
		// keep their URL: a local asset has no fixed public URL here.
		if local, ok := v.group.assetByURL[abs.String()]; ok {
			return replacement{URL: local}, true
		}
		if p.sourceHosts[strings.ToLower(abs.Hostname())] && strings.HasPrefix(abs.Path, "/entry/") {
			v.note("review", "unmapped-source-link", "%s links to the source blog but matches no planned entry", abs.Redacted())
		}
		return fromSource(u, abs)
	}
	route := target.route
	if abs.Fragment != "" {
		id, ok := mapFragment(target, abs.Fragment)
		if !ok {
			v.note("blocker", "unresolved-fragment", "#%s of %s matches no heading or anchor", abs.Fragment, target.entry.AlternateURL)
			return replacement{}, false
		}
		route += "#" + id
	}
	return replacement{URL: route, Absolute: p.siteURL + route}, true
}

// fromSource keeps a URL that names nothing planned pointing where it did on
// the source blog: a relative reference becomes the absolute URL it resolved
// to there. Absolute URLs and in-page references are kept.
func fromSource(u, abs *url.URL) (replacement, bool) {
	if u.Scheme != "" || u.Host != "" || (u.Path == "" && u.RawQuery == "") {
		return replacement{}, false
	}
	s := abs.String()
	return replacement{URL: s, Absolute: s}, true
}

// mapFragment maps a fragment of v's source URL: an old heading id to its new
// one, and a heading id or an authored anchor (an id or name in raw HTML) to
// itself.
func mapFragment(v *variant, fragment string) (string, bool) {
	if id, ok := v.fragments[fragment]; ok {
		return id, true
	}
	if slices.Contains(v.headings, fragment) || slices.Contains(v.anchors, fragment) {
		return fragment, true
	}
	return "", false
}

// assetPath is the article-relative path of a downloaded asset.
func assetPath(sha, ext string) string {
	return path.Join("assets", sha[:16]+ext)
}
