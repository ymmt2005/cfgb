package hatena

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"

	"github.com/ymmt2005/cfgb/internal/build"
)

// openOptionalRoot opens dir as an os.Root, returning nil when it is absent.
func openOptionalRoot(dir string) (*os.Root, error) {
	root, err := os.OpenRoot(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open %s: %w", dir, err)}
	}
	return root, nil
}

// classifyRepository opens the repository at base and its content root, and
// classifies every planned target against them and the manifest.
func (p *planner) classifyRepository(base, contentRoot string) (err error) {
	repo, err := os.OpenRoot(base)
	if err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("open repository: %w", err)}
	}
	defer func() {
		if closeErr := repo.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close repository: %w", closeErr)})
		}
	}()
	manifest, err := loadManifest(repo)
	if err != nil {
		return err
	}
	content, err := openContentRoot(repo, base, contentRoot)
	if err != nil || content == nil {
		if err != nil {
			return err
		}
		return p.classifyTargets(nil, manifest)
	}
	defer func() {
		if closeErr := content.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close content root: %w", closeErr)})
		}
	}()
	return p.classifyTargets(content, manifest)
}

// openContentRoot opens the configured content root inside the repository,
// or at its absolute path. It returns nil when the directory does not exist.
func openContentRoot(repo *os.Root, base, contentRoot string) (*os.Root, error) {
	if filepath.IsAbs(contentRoot) {
		return openOptionalRoot(contentRoot)
	}
	root, err := repo.OpenRoot(filepath.ToSlash(filepath.Clean(contentRoot)))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open %s: %w", filepath.Join(base, contentRoot), err)}
	}
	return root, nil
}

// classifyTargets renders each variant's article and compares it with the
// current target and the manifest's last application. content is nil when the
// content root does not exist yet.
func (p *planner) classifyTargets(content *os.Root, manifest map[string]ManifestEntry) error {
	for _, g := range p.groups {
		for _, v := range g.variants {
			raw, err := v.articleFile()
			if err != nil {
				return &build.ExitError{Code: 3, Err: err}
			}
			v.file = raw
			target := path.Join("posts", g.key, v.entry.Locale+".md")
			if content != nil {
				if v.observed, err = targetHash(content, target); err != nil {
					return err
				}
			}
			if last, ok := manifest[v.entry.ID]; ok {
				v.last = &last
				if last.ArticleKey != g.key || last.TargetURL != v.route || last.Locale != v.entry.Locale {
					v.note("blocker", "applied-target-moved",
						"applied as %s (%s), but the plan proposes %s (%s); keep the applied slug and article key, or move the article and its manifest entry yourself",
						path.Join("posts", last.ArticleKey, last.Locale+".md"), last.TargetURL, target, v.route)
				}
			}
			source := v.entry.sourceHash()
			v.action, v.reason = classify(source, prefixedDigest(raw), v.observed, v.last)
			switch v.action {
			case actionLocalEdit:
				v.note("info", "local-edit", "%s was edited after the last apply and the source is unchanged; apply keeps it", target)
			case actionConflict:
				v.note("review", "conflict-"+v.reason, "apply keeps %s and reports a conflict (%s)", target, v.reason)
			}
		}
		if content == nil {
			continue
		}
		for _, a := range g.assets {
			observed, err := targetHash(content, a.Path)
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
