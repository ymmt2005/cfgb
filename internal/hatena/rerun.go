package hatena

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"

	"github.com/ymmt2005/cfgb/internal/build"
	"github.com/ymmt2005/cfgb/internal/config"
)

// repository addresses the content repository through one os.Root at its
// root, as build does: symlinks are followed anywhere inside the repository,
// and the content root may be outside the cfgb.yaml directory.
type repository struct {
	root *os.Root
	// base is the cfgb.yaml directory and content the content root, both
	// relative to root.
	base, content string
}

func openRepository(cfg *config.File) (*repository, error) {
	dir := filepath.Dir(cfg.Path())
	base, err := build.RepoRelative(cfg.Root(), dir, ".")
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("locate %s: %w", dir, err)}
	}
	content, err := build.RepoRelative(cfg.Root(), dir, cfg.Content.Root)
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("locate content root: %w", err)}
	}
	root, err := os.OpenRoot(cfg.Root())
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open repository: %w", err)}
	}
	return &repository{root: root, base: base, content: content}, nil
}

func (r *repository) close() error {
	if err := r.root.Close(); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("close repository: %w", err)}
	}
	return nil
}

// state names a migration state file, such as the manifest.
func (r *repository) state(name string) string { return path.Join(r.base, name) }

// target names a file under the content root.
func (r *repository) target(name string) string { return path.Join(r.content, name) }

// observe hashes the content file name; see observe.
func (r *repository) observe(name string) (string, error) {
	return observe(r.root, r.target(name))
}

// loadState reads the manifest and applies a journal left by an interrupted
// apply: a journaled target that already has its new bytes counts as applied.
// The journal's other targets are left to apply.
func (r *repository) loadState() (map[string]ManifestEntry, *journal, error) {
	manifest, err := loadManifest(r)
	if err != nil {
		return nil, nil, err
	}
	j, err := readJournal(r)
	if err != nil || j == nil {
		return manifest, nil, err
	}
	for _, op := range j.Ops {
		current, err := r.observe(op.Path)
		if err != nil {
			return nil, nil, err
		}
		if current == op.After {
			manifest[op.Entry.SourceID] = op.Entry
		}
	}
	return manifest, j, nil
}

// classifyRepository classifies every planned target against the repository
// and its migration state.
func (p *planner) classifyRepository(cfg *config.File) (err error) {
	r, err := openRepository(cfg)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, r.close()) }()
	manifest, _, err := r.loadState()
	if err != nil {
		return err
	}
	return p.classifyTargets(r, manifest)
}

// classifyTargets renders each variant's article and compares it with the
// current target and the manifest's last application.
func (p *planner) classifyTargets(r *repository, manifest map[string]ManifestEntry) error {
	for _, g := range p.groups {
		for _, v := range g.variants {
			raw, err := v.articleFile()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			v.file = raw
			target := path.Join("posts", g.key, v.entry.Locale+".md")
			if v.observed, err = r.observe(target); err != nil {
				return err
			}
			if last, ok := manifest[v.entry.ID]; ok {
				v.last = &last
				if last.ArticleKey != g.key || last.TargetURL != v.route || last.Locale != v.entry.Locale {
					v.note("blocker", "applied-target-moved",
						"applied as %s (%s), but the plan proposes %s (%s); keep the applied slug and article key, or move the article and its manifest entry yourself",
						path.Join("posts", last.ArticleKey, last.Locale+".md"), last.TargetURL, target, v.route)
				}
			}
			v.action, v.reason = classify(v.entry.sourceHash(), prefixedDigest(raw), v.observed, v.last)
			switch v.action {
			case actionLocalEdit:
				v.note("info", "local-edit", "%s was edited after the last apply and the source is unchanged; apply keeps it", target)
			case actionConflict:
				v.note("review", "conflict-"+v.reason, "apply keeps %s and reports a conflict (%s)", target, v.reason)
			}
		}
		for _, a := range g.assets {
			observed, err := r.observe(a.Path)
			if err != nil {
				return err
			}
			if observed != "" && observed != "sha256:"+a.SHA256 {
				g.variants[0].note("review", "asset-modified", "%s differs from the downloaded image; apply keeps it", a.Path)
			}
		}
	}
	return nil
}
