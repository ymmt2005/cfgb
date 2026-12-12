package hatena

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/goccy/go-yaml"
)

// frontMatter is the article metadata plan writes, in authoring order.
type frontMatter struct {
	Title       string   `yaml:"title"`
	Slug        string   `yaml:"slug"`
	PublishedAt string   `yaml:"publishedAt"`
	UpdatedAt   string   `yaml:"updatedAt,omitempty"`
	Topics      []string `yaml:"topics"`
	Summary     string   `yaml:"summary,omitempty"`
}

// sidecar is an article group's .cfgb.json with import provenance.
type sidecar struct {
	SchemaVersion int                       `json:"schemaVersion"`
	Variants      map[string]sidecarVariant `json:"variants"`
}

// sidecarVariant holds one locale's provenance. Summary is written by
// summary generation; apply keeps it when it updates Import.
type sidecarVariant struct {
	Summary *summaryRecord `json:"summary,omitempty"`
	Import  *importRecord  `json:"import,omitempty"`
}

type summaryRecord struct {
	SourceHash    string `json:"sourceHash"`
	OutputHash    string `json:"outputHash"`
	Provider      string `json:"provider"`
	Model         string `json:"model"`
	PromptVersion string `json:"promptVersion"`
}

type importRecord struct {
	Provider   string `json:"provider"`
	SourceID   string `json:"sourceId"`
	SourceURL  string `json:"sourceUrl"`
	SourceHash string `json:"sourceHash"`
}

func formatTime(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.Format(time.RFC3339)
}

// articleFile renders front matter and the converted body.
func (v *variant) articleFile() ([]byte, error) {
	fm := frontMatter{
		Title:       v.entry.Title,
		Slug:        v.slug,
		PublishedAt: formatTime(v.entry.postedAt()),
		UpdatedAt:   formatTime(v.entry.editedAt()),
		Topics:      v.topics,
		Summary:     v.summary,
	}
	if fm.Topics == nil {
		fm.Topics = []string{}
	}
	meta, err := yaml.MarshalWithOptions(fm, yaml.IndentSequence(false))
	if err != nil {
		return nil, fmt.Errorf("front matter of %s: %w", v.entry.ID, err)
	}
	body := v.markdown
	if body != "" && !strings.HasSuffix(body, "\n") {
		body += "\n"
	}
	return []byte("---\n" + string(meta) + "---\n" + body), nil
}

// write stores the staged content, reports and plan.json under out.
func (p *planner) write(out string, result *MigrationPlan) (err error) {
	if err := os.MkdirAll(out, snapshotDirMode); err != nil {
		return fmt.Errorf("create plan output: %w", err)
	}
	root, err := os.OpenRoot(out)
	if err != nil {
		return fmt.Errorf("open plan output: %w", err)
	}
	defer func() {
		if closeErr := root.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close %s: %w", out, closeErr))
		}
	}()
	// Staged paths come from locales and article keys; the root keeps every
	// write inside out.
	put := func(rel string, raw []byte) error {
		name := filepath.FromSlash(rel)
		if err := root.MkdirAll(filepath.Dir(name), snapshotDirMode); err != nil {
			return fmt.Errorf("create %s: %w", filepath.Join(out, filepath.Dir(name)), err)
		}
		// Root.WriteFile reports a failed Close as well as a failed write.
		if err := root.WriteFile(name, raw, snapshotFileMode); err != nil {
			return fmt.Errorf("write %s: %w", filepath.Join(out, name), err)
		}
		return nil
	}
	staged := map[string]bool{}
	for i, g := range p.groups {
		// Groups that share an article key are a blocker. Only the first is
		// staged, so no proposal overwrites another; the others have no files.
		if staged[g.key] {
			continue
		}
		staged[g.key] = true
		article := &result.Articles[i]
		side := sidecar{SchemaVersion: 1, Variants: map[string]sidecarVariant{}}
		for j, v := range g.variants {
			if err := put(path.Join("content", article.Variants[j].File.Path), v.file); err != nil {
				return err
			}
			side.Variants[v.entry.Locale] = sidecarVariant{Import: &importRecord{
				Provider: "hatena", SourceID: v.entry.ID, SourceURL: v.entry.AlternateURL, SourceHash: v.entry.sourceHash(),
			}}
		}
		raw, err := indentJSON(side)
		if err != nil {
			return err
		}
		rel := path.Join("posts", g.key, ".cfgb.json")
		if err := put(path.Join("content", rel), raw); err != nil {
			return err
		}
		article.Sidecar = PlannedFile{Path: rel, SHA256: digest(raw)}
	}
	for _, g := range p.groups {
		for _, a := range g.assets {
			raw, err := p.assetBytes(a)
			if err != nil {
				return err
			}
			if err := put(path.Join("content", a.Path), raw); err != nil {
				return err
			}
		}
	}
	for _, f := range []struct {
		name string
		raw  []byte
	}{
		{"review.md", p.reviewReport(result)},
		{"candidates.yaml", p.candidatesReport()},
		{"proposed/entries.yaml", p.proposedEntries()},
		{"proposed/categories.yaml", p.proposedCategories()},
		{"proposed/assets.yaml", p.proposedAssets()},
	} {
		if err := put(f.name, f.raw); err != nil {
			return err
		}
	}
	raw, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		return err
	}
	// plan.json is written last; its presence marks a complete plan.
	return writeAtomically(filepath.Join(out, PlanFile), append(raw, '\n'))
}

// quote renders a YAML double-quoted scalar; JSON strings are valid YAML.
func quote(s string) string {
	raw, err := json.Marshal(s)
	if err != nil {
		// json.Marshal of a string cannot fail: it replaces invalid UTF-8
		// with U+FFFD.
		return `""`
	}
	return string(raw)
}

// commentText puts text on one YAML comment line.
func commentText(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func (p *planner) reviewReport(result *MigrationPlan) []byte {
	var b bytes.Buffer
	// bytes.Buffer writes never return errors.
	fmt.Fprintf(&b, "# Hatena migration review\n\n")
	fmt.Fprintf(&b, "Snapshot captured %s. %d articles, %d excluded entries, %d blockers.\n\n",
		result.Snapshot.CapturedAt.Format(time.RFC3339), len(result.Articles), len(result.Excluded), len(result.Blockers))
	fmt.Fprintf(&b, "Against the current content and %s, apply would: %s.\n\n", ManifestPath, result.actionSummary())
	if len(result.Blockers) > 0 {
		fmt.Fprintf(&b, "## Blockers\n\napply refuses this plan until these are resolved.\n\n")
		for _, f := range result.Blockers {
			fmt.Fprintf(&b, "- %s: %s (%s)\n", f.SourceID, f.Message, f.Code)
		}
		b.WriteString("\n")
	}
	if len(result.Excluded) > 0 {
		fmt.Fprintf(&b, "## Excluded\n\n")
		for _, e := range result.Excluded {
			fmt.Fprintf(&b, "- %s (%s): %s\n", e.Title, e.Reason, e.SourceURL)
		}
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "## Articles\n\n")
	for _, a := range result.Articles {
		fmt.Fprintf(&b, "### %s\n\n", a.ArticleKey)
		for _, v := range a.Variants {
			file := v.File.Path
			if file == "" {
				file = "not staged: its article key is used by another group"
			}
			action := v.Action
			if v.Reason != "" {
				action += " (" + v.Reason + ")"
			}
			fmt.Fprintf(&b, "- %s %s: %s, %s\n  %s -> %s\n", v.Locale, quote(v.Title), file, action, v.SourceURL, v.TargetURL)
			info := 0
			for _, f := range v.Findings {
				if f.Level == "info" {
					info++
					continue
				}
				fmt.Fprintf(&b, "  - %s: %s (%s)\n", f.Level, f.Message, f.Code)
			}
			if info > 0 {
				fmt.Fprintf(&b, "  - %d automatic conversions; see plan.json\n", info)
			}
		}
		for _, asset := range a.Assets {
			fmt.Fprintf(&b, "- asset %s from %s\n", asset.Path, asset.SourceURL)
		}
		b.WriteString("\n")
	}
	return b.Bytes()
}

func (p *planner) proposedEntries() []byte {
	var b bytes.Buffer
	// bytes.Buffer writes never return errors.
	b.WriteString("# Proposed entries.yaml: the slug, topics and summary of each planned entry.\n# Copy it to the decisions directory and edit it.\nschemaVersion: 1\nentries:\n")
	for _, v := range p.variantsInOrder() {
		fmt.Fprintf(&b, "# %s %s\n# %s\n- sourceId: %s\n  slug: %s\n", v.entry.Locale, commentText(v.entry.Title), commentText(v.entry.AlternateURL), quote(v.entry.ID), quote(v.slug))
		topics := make([]string, len(v.topics))
		for i, t := range v.topics {
			topics[i] = quote(t)
		}
		fmt.Fprintf(&b, "  topics: [%s]\n  summary: %s\n", strings.Join(topics, ", "), quote(v.summary))
	}
	return b.Bytes()
}

var topicWord = regexp.MustCompile(`[a-z0-9]+`)

func (p *planner) proposedCategories() []byte {
	topicOf := map[[2]string]string{}
	for _, m := range p.decisions.Categories.Mappings {
		topicOf[[2]string{m.Locale, m.Category}] = m.Topic
	}
	keys := slices.SortedFunc(func(yield func([2]string) bool) {
		for k := range p.categories {
			if !yield(k) {
				return
			}
		}
	}, func(a, b [2]string) int { return cmp.Or(cmp.Compare(a[0], b[0]), cmp.Compare(a[1], b[1])) })
	var b bytes.Buffer
	// bytes.Buffer writes never return errors.
	b.WriteString("# Proposed categories.yaml: one topic per Hatena category. Topics must exist in topics.yaml.\n# An empty topic leaves that category unmapped.\nschemaVersion: 1\nmappings:\n")
	for _, k := range keys {
		topic, decided := topicOf[k]
		if !decided {
			topic = strings.Join(topicWord.FindAllString(strings.ToLower(k[1]), -1), "-")
		}
		fmt.Fprintf(&b, "# %d entries\n- locale: %s\n  category: %s\n  topic: %s\n", p.categories[k], quote(k[0]), quote(k[1]), quote(topic))
	}
	return b.Bytes()
}

func (p *planner) proposedAssets() []byte {
	var b bytes.Buffer
	// bytes.Buffer writes never return errors.
	b.WriteString("# Proposed assets.yaml: owned images are downloaded into their articles; others stay remote.\n# Owned means uploaded or controlled by the author, not merely hosted by Hatena.\nschemaVersion: 1\nassets:\n")
	for _, u := range slices.Sorted(func(yield func(string) bool) {
		for k := range p.images {
			if !yield(k) {
				return
			}
		}
	}) {
		owned, decided := p.owned[u]
		note := "decided"
		if !decided {
			owned = p.fotolifeOfUser(u)
			note = "proposed"
			if owned {
				note = "proposed: Fotolife image of the blog's Hatena ID"
			}
		}
		fmt.Fprintf(&b, "# %s; used by %s\n- sourceUrl: %s\n  owned: %t\n", note, strings.Join(p.images[u], ", "), quote(u), owned)
	}
	return b.Bytes()
}

func (p *planner) fotolifeOfUser(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || !strings.HasSuffix(u.Hostname(), ".st-hatena.com") {
		return false
	}
	parts := strings.Split(u.Path, "/")
	return len(parts) > 5 && parts[2] == "fotolife" && p.users[parts[4]]
}

// assetBytes returns the bytes of a fetched asset kept by fetchAssets.
func (p *planner) assetBytes(a PlanAsset) ([]byte, error) {
	raw, ok := p.assetData[a.SHA256]
	if !ok {
		return nil, fmt.Errorf("asset %s was not fetched", a.SourceURL)
	}
	return raw, nil
}

// actionSummary counts the planned variants by apply action.
func (m *MigrationPlan) actionSummary() string {
	counts := map[string]int{}
	for _, a := range m.Articles {
		for _, v := range a.Variants {
			counts[v.Action]++
		}
	}
	return fmt.Sprintf("create %d, replace %d, record %d, leave %d unchanged, keep %d local edits, report %d conflicts",
		counts[actionCreate], counts[actionReplace], counts[actionRecord], counts[actionUnchanged], counts[actionLocalEdit], counts[actionConflict])
}
