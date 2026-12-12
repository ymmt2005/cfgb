package hatena

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/version"
)

// PlanFile is the machine-readable plan that apply consumes.
const PlanFile = "plan.json"

// PlanOptions configure `cfgb import hatena plan`. Input, Decisions and Out are
// relative to the directory of the selected cfgb.yaml.
type PlanOptions struct {
	Dir       string
	Config    string
	Input     string
	Decisions string
	Out       string
	Force     bool
	Stdin     io.Reader
	Stdout    io.Writer
	Stderr    io.Writer
}

// Plan reads an inventory snapshot and reviewed decisions, and writes proposed
// content, reports and plan.json. It changes nothing in the content repository.
func Plan(opts PlanOptions) error {
	// The renderer callback uses the streams too, so default them first.
	opts = opts.withDefaultStreams()
	env := planEnv{client: assetClient()}
	var renderer *build.Renderer
	env.convert = func(mode string, job, result any) error {
		if renderer == nil {
			var err error
			if renderer, err = build.PrepareRenderer(opts.Stdout, opts.Stderr); err != nil {
				return err
			}
		}
		return runConverter(renderer, opts.Stderr, mode, job, result)
	}
	err := plan(opts, env)
	if renderer != nil {
		if removeErr := renderer.Remove(); removeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: removeErr})
		}
	}
	return err
}

type planEnv struct {
	// convert runs one mode of the renderer's migration script.
	convert func(mode string, job, result any) error
	client  *http.Client
}

func runConverter(r *build.Renderer, stderr io.Writer, mode string, job, result any) error {
	dir, err := os.MkdirTemp(r.Dir, "migration-")
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	jobPath := filepath.Join(dir, "job.json")
	resultPath := filepath.Join(dir, "result.json")
	raw, err := json.Marshal(job)
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if err := os.WriteFile(jobPath, raw, 0o600); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if err := r.Node(io.Discard, stderr, filepath.Join("src", "migration", "hatena-cli.mjs"), mode, jobPath, resultPath); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	if raw, err = os.ReadFile(resultPath); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if err := json.Unmarshal(raw, result); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("decode %s result: %w", mode, err)}
	}
	return nil
}

// MigrationPlan is plan.json. Paths are slash-separated and relative to the
// content root; staged bytes live under <plan>/content/<path>.
type MigrationPlan struct {
	SchemaVersion int         `json:"schemaVersion"`
	CFGBVersion   string      `json:"cfgbVersion"`
	CreatedAt     time.Time   `json:"createdAt"`
	Snapshot      SnapshotRef `json:"snapshot"`
	Blockers      []Finding   `json:"blockers"`
	Articles      []Article   `json:"articles"`
	Excluded      []Excluded  `json:"excluded"`
	URLMap        []URLMapRow `json:"urlMap"`
}

// SnapshotRef identifies the inventory a plan was made from.
type SnapshotRef struct {
	CapturedAt      time.Time `json:"capturedAt"`
	InventorySHA256 string    `json:"inventorySha256"`
}

// Article is one translation group to write.
type Article struct {
	ArticleKey string      `json:"articleKey"`
	Variants   []Variant   `json:"variants"`
	Assets     []PlanAsset `json:"assets"`
	Sidecar    PlannedFile `json:"sidecar"`
}

// Variant is one locale of an article.
type Variant struct {
	Locale     string      `json:"locale"`
	SourceID   string      `json:"sourceId"`
	SourceURL  string      `json:"sourceUrl"`
	SourceHash string      `json:"sourceHash"`
	Title      string      `json:"title"`
	TargetURL  string      `json:"targetUrl"`
	File       PlannedFile `json:"file"`
	// Action is what apply does: create, replace, record, unchanged,
	// local-edit or conflict (with Reason). ObservedTargetHash is the target's
	// hash when planned, empty if absent, or "present" for a directory or a
	// dangling symlink; apply requires it to be unchanged.
	Action             string         `json:"action"`
	Reason             string         `json:"reason,omitempty"`
	ObservedTargetHash string         `json:"observedTargetHash,omitempty"`
	LastApplied        *ManifestEntry `json:"lastApplied,omitempty"`
	Findings           []Finding      `json:"findings"`
}

// PlannedFile is a staged file and the SHA-256 of its bytes.
type PlannedFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

// PlanAsset is a downloaded owned image stored with an article.
type PlanAsset struct {
	SourceURL string `json:"sourceUrl"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	MIME      string `json:"mime"`
	Bytes     int64  `json:"bytes"`
}

// Finding is a note about one entry. Level is blocker (apply refuses),
// review (needs a human check before publication) or info.
type Finding struct {
	SourceID string `json:"sourceId,omitempty"`
	Level    string `json:"level"`
	Code     string `json:"code"`
	Message  string `json:"message"`
}

// Excluded is an entry left out of the plan.
type Excluded struct {
	SourceID  string `json:"sourceId"`
	SourceURL string `json:"sourceUrl"`
	Title     string `json:"title"`
	Reason    string `json:"reason"`
}

// URLMapRow maps an original article URL to its new route and heading ids.
type URLMapRow struct {
	SourceURL string            `json:"sourceUrl"`
	TargetURL string            `json:"targetUrl"`
	Fragments map[string]string `json:"fragments"`
}

// withDefaultStreams discards output to omitted streams.
func (opts PlanOptions) withDefaultStreams() PlanOptions {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	return opts
}

func plan(opts PlanOptions, env planEnv) (err error) {
	opts = opts.withDefaultStreams()
	if opts.Input == "" {
		return &build.ExitError{Code: 2, Err: fmt.Errorf("cfgb import hatena plan requires --input DIR, the inventory snapshot")}
	}
	if opts.Out == "" {
		return &build.ExitError{Code: 2, Err: fmt.Errorf("cfgb import hatena plan requires --out DIR")}
	}
	cfg, err := build.LoadConfig(opts.Dir, opts.Config)
	if err != nil {
		return err
	}
	base := filepath.Dir(cfg.Path())
	resolve := func(p string) string {
		if p == "" || filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(base, p)
	}
	input, decisionsDir, out := resolve(opts.Input), resolve(opts.Decisions), resolve(opts.Out)
	snapshot, err := loadSnapshot(input)
	if err != nil {
		return err
	}
	decisions, err := loadDecisions(decisionsDir)
	if err != nil {
		return err
	}
	p, err := newPlanner(cfg, snapshot, decisions)
	if err != nil {
		return err
	}
	if err := build.ConfirmReplace("plan", out, opts.Force, opts.Stdin, opts.Stderr); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(opts.Stdout, "planning %d entries\n", len(snapshot.entries)); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("write plan progress: %w", err)}
	}
	if err := p.convert(env); err != nil {
		return err
	}
	if err := p.fetchAssets(env.client, opts.Stdout); err != nil {
		return err
	}
	if err := p.rewrite(env); err != nil {
		return err
	}
	if err := p.classifyRepository(cfg); err != nil {
		return err
	}
	result := p.result(SnapshotRef{CapturedAt: snapshot.CapturedAt, InventorySHA256: snapshot.inventoryHash})
	if err := os.RemoveAll(out); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("reset plan output: %w", err)}
	}
	if err := p.write(out, &result); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	review := 0
	for _, a := range result.Articles {
		for _, v := range a.Variants {
			if slices.ContainsFunc(v.Findings, func(f Finding) bool { return f.Level == "review" }) {
				review++
			}
		}
	}
	if _, err := fmt.Fprintf(opts.Stdout, "plan %s: %d articles, %d entries to review, %d excluded, %d blockers\napply would %s\n",
		out, len(result.Articles), review, len(result.Excluded), len(result.Blockers), result.actionSummary()); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("write plan result: %w", err)}
	}
	return nil
}

func (p *planner) result(ref SnapshotRef) MigrationPlan {
	result := MigrationPlan{
		SchemaVersion: 1,
		CFGBVersion:   version.Version,
		CreatedAt:     p.now.UTC(),
		Snapshot:      ref,
		Blockers:      []Finding{},
		Articles:      []Article{},
		Excluded:      p.excluded,
		URLMap:        []URLMapRow{},
	}
	if result.Excluded == nil {
		result.Excluded = []Excluded{}
	}
	staged := map[string]bool{}
	for _, g := range p.groups {
		article := Article{ArticleKey: g.key, Variants: []Variant{}, Assets: []PlanAsset{}}
		// Only the first group with an article key is staged; see write.
		first := !staged[g.key]
		staged[g.key] = true
		for _, v := range g.variants {
			findings := v.findings
			if findings == nil {
				findings = []Finding{}
			}
			var file PlannedFile
			if first {
				file = PlannedFile{Path: path.Join("posts", g.key, v.entry.Locale+".md"), SHA256: digest(v.file)}
			}
			article.Variants = append(article.Variants, Variant{
				Locale: v.entry.Locale, SourceID: v.entry.ID, SourceURL: v.entry.AlternateURL,
				SourceHash: v.entry.sourceHash(), Title: v.entry.Title,
				TargetURL: v.route, File: file,
				Action: v.action, Reason: v.reason, ObservedTargetHash: v.observed, LastApplied: v.last, Findings: findings,
			})
			for _, f := range findings {
				if f.Level == "blocker" {
					result.Blockers = append(result.Blockers, f)
				}
			}
		}
		article.Assets = append(article.Assets, g.assets...)
		result.Articles = append(result.Articles, article)
	}
	result.Blockers = append(result.Blockers, p.blockers...)
	for _, v := range p.variantsInOrder() {
		result.URLMap = append(result.URLMap, URLMapRow{SourceURL: v.entry.AlternateURL, TargetURL: v.route, Fragments: v.fragments})
	}
	return result
}
