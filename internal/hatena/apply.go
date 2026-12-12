package hatena

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/ymmt2005/cfgb/internal/build"
)

// ApplyOptions configure `cfgb import hatena apply`. Plan is relative to the
// directory of the selected cfgb.yaml.
type ApplyOptions struct {
	Dir    string
	Config string
	Plan   string
	DryRun bool
	Stdout io.Writer
	Stderr io.Writer
}

// Apply writes a reviewed plan into the content repository. It writes only
// targets whose preconditions still hold, records each success in the
// manifest, and reports conflicts under .cfgb-work/hatena/.
func Apply(opts ApplyOptions) error {
	return apply(opts, applyEnv{})
}

// applyEnv lets a test stop apply after its renames, before the manifest
// write, as a crash would.
type applyEnv struct {
	afterRenames func() error
}

func planError(format string, args ...any) error {
	return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_PLAN: "+format, args...)}
}

// stagedPlan is plan.json with the staged bytes it names, checked against
// their recorded hashes.
type stagedPlan struct {
	MigrationPlan
	files map[string][]byte // by content-relative path
}

func loadPlan(dir string) (result *stagedPlan, err error) {
	root, err := os.OpenRoot(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, planError("%s has no %s; run cfgb import hatena plan", dir, PlanFile)
	}
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open plan: %w", err)}
	}
	defer func() {
		if closeErr := root.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close plan: %w", closeErr)})
		}
	}()
	raw, err := readOptional(root, PlanFile)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, planError("%s has no %s; run cfgb import hatena plan", dir, PlanFile)
	}
	p := &stagedPlan{files: map[string][]byte{}}
	if err := decodeStrict(raw, &p.MigrationPlan); err != nil {
		return nil, planError("%s: %v", filepath.Join(dir, PlanFile), err)
	}
	if p.SchemaVersion != 1 {
		return nil, planError("%s: unsupported schemaVersion %d", filepath.Join(dir, PlanFile), p.SchemaVersion)
	}
	load := func(rel, sha string) error {
		raw, err := readOptional(root, path.Join("content", rel))
		if err != nil {
			return err
		}
		if raw == nil {
			return planError("%s: staged file %s is missing", dir, rel)
		}
		if digest(raw) != sha {
			return planError("%s: staged file %s differs from the plan; plan again instead of editing it", dir, rel)
		}
		p.files[rel] = raw
		return nil
	}
	for _, a := range p.Articles {
		for _, v := range a.Variants {
			if err := load(v.File.Path, v.File.SHA256); err != nil {
				return nil, err
			}
		}
		if err := load(a.Sidecar.Path, a.Sidecar.SHA256); err != nil {
			return nil, err
		}
		for _, asset := range a.Assets {
			if err := load(asset.Path, asset.SHA256); err != nil {
				return nil, err
			}
		}
	}
	return p, nil
}

// applyState is what one apply run decides and writes.
type applyState struct {
	repo, content *os.Root
	defaultLocale string
	manifest      map[string]ManifestEntry
	conflicts     []Conflict
	counts        map[string]int
	ops           []journalOp
	records       []ManifestEntry
	writes        []pendingWrite
}

// pendingWrite is a staged file under the content root and its final name.
type pendingWrite struct {
	name, temp string
	raw        []byte
}

func apply(opts ApplyOptions, env applyEnv) (err error) {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Stderr == nil {
		opts.Stderr = io.Discard
	}
	if opts.Plan == "" {
		return &build.ExitError{Code: 2, Err: errors.New("cfgb import hatena apply requires --plan DIR")}
	}
	cfg, err := build.LoadConfig(opts.Dir, opts.Config)
	if err != nil {
		return err
	}
	base := filepath.Dir(cfg.Path())
	planDir := opts.Plan
	if !filepath.IsAbs(planDir) {
		planDir = filepath.Join(base, planDir)
	}
	plan, err := loadPlan(planDir)
	if err != nil {
		return err
	}
	if len(plan.Blockers) > 0 {
		return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_BLOCKED: the plan has %d blockers; see %s", len(plan.Blockers), filepath.Join(planDir, "review.md"))}
	}
	s := &applyState{defaultLocale: cfg.Site.DefaultLocale, counts: map[string]int{}}
	if s.repo, err = os.OpenRoot(base); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("open repository: %w", err)}
	}
	defer func() {
		if closeErr := s.repo.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close repository: %w", closeErr)})
		}
	}()
	if !opts.DryRun && !filepath.IsAbs(cfg.Content.Root) {
		if err := s.repo.MkdirAll(filepath.ToSlash(filepath.Clean(cfg.Content.Root)), 0o755); err != nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("create content root: %w", err)}
		}
	}
	if s.content, err = openContentRoot(s.repo, base, cfg.Content.Root); err != nil {
		return err
	}
	if s.content != nil {
		defer func() {
			if closeErr := s.content.Close(); closeErr != nil {
				err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close content root: %w", closeErr)})
			}
		}()
	} else if !opts.DryRun {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("content root %s does not exist", cfg.Content.Root)}
	}
	if s.manifest, err = loadManifest(s.repo); err != nil {
		return err
	}
	recovered, err := s.recover()
	if err != nil {
		return err
	}
	for _, a := range plan.Articles {
		if err := s.decide(plan, a); err != nil {
			return err
		}
	}
	if opts.DryRun {
		return s.finish(opts.Stdout, planDir, true)
	}
	if err := s.write(env); err != nil {
		return err
	}
	if recovered || len(s.ops) > 0 || len(s.records) > 0 {
		for _, e := range s.records {
			s.manifest[e.SourceID] = e
		}
		raw, err := encodeManifest(s.manifest, s.defaultLocale)
		if err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
		if err := s.writeIfChanged(s.repo, ManifestPath, raw); err != nil {
			return err
		}
	}
	if err := removeOptional(s.repo, JournalPath); err != nil {
		return err
	}
	if err := s.writeConflicts(); err != nil {
		return err
	}
	return s.finish(opts.Stdout, planDir, false)
}

// recover finishes an interrupted apply. A target that has its journaled new
// bytes is recorded in the manifest; one that still has its old bytes was not
// renamed; anything else was changed by someone else and is a conflict. The
// manifest is written by the caller, before the journal is removed.
func (s *applyState) recover() (bool, error) {
	raw, err := readOptional(s.repo, JournalPath)
	if err != nil || raw == nil {
		return false, err
	}
	var j journal
	if err := decodeStrict(raw, &j); err != nil || j.SchemaVersion != 1 {
		if err == nil {
			err = fmt.Errorf("unsupported schemaVersion %d", j.SchemaVersion)
		}
		return false, manifestError("%s: %v", JournalPath, err)
	}
	if s.content == nil {
		return false, manifestError("%s names targets, but the content root does not exist", JournalPath)
	}
	for _, op := range j.Ops {
		current, err := targetHash(s.content, op.Path)
		if err != nil {
			return false, err
		}
		switch current {
		case op.After:
			s.records = append(s.records, op.Entry)
		case op.Before:
		default:
			s.conflict(op.Entry, "concurrent-edit", current, op.After)
		}
	}
	// The recovered entries are part of the manifest this run starts from.
	for _, e := range s.records {
		s.manifest[e.SourceID] = e
	}
	s.records = nil
	return true, nil
}

func (s *applyState) conflict(e ManifestEntry, reason, observed, proposed string) {
	c := Conflict{
		SourceID: e.SourceID, SourceURL: e.SourceURL, Locale: e.Locale, ArticleKey: e.ArticleKey, TargetURL: e.TargetURL,
		Reason: reason, ObservedSourceHash: e.SourceHash, ObservedTargetHash: observed, ProposedTargetHash: proposed,
	}
	if last, ok := s.manifest[e.SourceID]; ok {
		c.LastAppliedSourceHash, c.LastAppliedTargetHash = last.SourceHash, last.TargetHash
	}
	s.conflicts = append(s.conflicts, c)
	s.counts[actionConflict]++
}

// decide checks each variant of an article against the current target and
// manifest, and stages its writes. A target that changed since the plan, or
// a manifest that no longer gives the planned action, is a concurrent edit.
func (s *applyState) decide(plan *stagedPlan, a Article) error {
	write := false
	current := map[string]bool{} // locales whose import record is current
	for _, v := range a.Variants {
		entry := ManifestEntry{
			SourceID: v.SourceID, SourceURL: v.SourceURL, Locale: v.Locale, SourceHash: v.SourceHash,
			ArticleKey: a.ArticleKey, TargetURL: v.TargetURL, TargetHash: "sha256:" + v.File.SHA256,
		}
		observed := ""
		if s.content != nil {
			var err error
			if observed, err = targetHash(s.content, v.File.Path); err != nil {
				return err
			}
		}
		var last *ManifestEntry
		if e, ok := s.manifest[v.SourceID]; ok {
			last = &e
		}
		action, reason := classify(v.SourceHash, entry.TargetHash, observed, last)
		if action != actionUnchanged && (observed != v.ObservedTargetHash || action != v.Action) {
			action, reason = actionConflict, "concurrent-edit"
		}
		switch action {
		case actionCreate, actionReplace:
			s.ops = append(s.ops, journalOp{Path: v.File.Path, Before: observed, After: entry.TargetHash, Entry: entry})
			s.writes = append(s.writes, pendingWrite{name: v.File.Path, raw: plan.files[v.File.Path]})
			write = true
			current[v.Locale] = true
		case actionRecord:
			s.records = append(s.records, entry)
			current[v.Locale] = true
		case actionUnchanged:
			current[v.Locale] = true
		case actionConflict:
			s.conflict(entry, reason, observed, entry.TargetHash)
			continue
		}
		s.counts[action]++
	}
	if write {
		for _, asset := range a.Assets {
			observed, err := s.observe(asset.Path)
			if err != nil {
				return err
			}
			if observed == "" {
				s.writes = append(s.writes, pendingWrite{name: asset.Path, raw: plan.files[asset.Path]})
			}
		}
	}
	return s.mergeSidecar(plan, a, current)
}

func (s *applyState) observe(name string) (string, error) {
	if s.content == nil {
		return "", nil
	}
	return targetHash(s.content, name)
}

// mergeSidecar sets the import records of current variants in the article's
// sidecar from the plan, keeping every other record.
func (s *applyState) mergeSidecar(plan *stagedPlan, a Article, current map[string]bool) error {
	if len(current) == 0 {
		return nil
	}
	var staged sidecar
	if err := decodeStrict(plan.files[a.Sidecar.Path], &staged); err != nil {
		return planError("%s: %v", a.Sidecar.Path, err)
	}
	merged := sidecar{SchemaVersion: 1, Variants: map[string]sidecarVariant{}}
	var existing []byte
	if s.content != nil {
		var err error
		if existing, err = readOptional(s.content, a.Sidecar.Path); err != nil {
			return err
		}
	}
	if existing != nil {
		if err := decodeStrict(existing, &merged); err != nil || merged.SchemaVersion != 1 {
			if err == nil {
				err = fmt.Errorf("unsupported schemaVersion %d", merged.SchemaVersion)
			}
			return manifestError("%s: %v", a.Sidecar.Path, err)
		}
		if merged.Variants == nil {
			merged.Variants = map[string]sidecarVariant{}
		}
	}
	for locale := range current {
		record := merged.Variants[locale]
		record.Import = staged.Variants[locale].Import
		merged.Variants[locale] = record
	}
	raw, err := indentJSON(merged)
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if !bytes.Equal(raw, existing) {
		s.writes = append(s.writes, pendingWrite{name: a.Sidecar.Path, raw: raw})
	}
	return nil
}

// write stages every file, journals the targets, then renames assets,
// targets and sidecars into place. After a failed rename the journal stays
// for the next apply to recover.
func (s *applyState) write(env applyEnv) (err error) {
	staged := 0
	defer func() {
		if err == nil {
			return
		}
		for _, w := range s.writes[:staged] {
			if w.temp == "" {
				continue
			}
			if removeErr := s.content.Remove(w.temp); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
				err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("remove %s: %w", w.temp, removeErr)})
			}
		}
	}()
	// Assets first and sidecars last, so a written target never lacks its
	// images and provenance follows the content.
	slices.SortStableFunc(s.writes, func(a, b pendingWrite) int { return writeOrder(a.name) - writeOrder(b.name) })
	for i := range s.writes {
		temp, err := stageRooted(s.content, s.writes[i].name, s.writes[i].raw, 0o644)
		if err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
		s.writes[i].temp = temp
		staged = i + 1
	}
	if len(s.ops) > 0 {
		raw, err := indentJSON(journal{SchemaVersion: 1, Ops: s.ops})
		if err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
		if err := writeRooted(s.repo, JournalPath, raw, 0o644); err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
	}
	for i := range s.writes {
		w := &s.writes[i]
		if err := s.content.Rename(w.temp, w.name); err != nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("rename %s: %w", w.temp, err)}
		}
		w.temp = ""
	}
	if env.afterRenames != nil {
		return env.afterRenames()
	}
	for _, op := range s.ops {
		s.records = append(s.records, op.Entry)
	}
	return nil
}

func writeOrder(name string) int {
	switch {
	case strings.Contains(name, "/assets/"):
		return 0
	case path.Base(name) == ".cfgb.json":
		return 2
	default:
		return 1
	}
}

func (s *applyState) writeIfChanged(root *os.Root, name string, raw []byte) error {
	existing, err := readOptional(root, name)
	if err != nil {
		return err
	}
	if existing != nil && bytes.Equal(existing, raw) {
		return nil
	}
	if err := writeRooted(root, name, raw, 0o644); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	return nil
}

func removeOptional(root *os.Root, name string) error {
	if err := root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("remove %s: %w", name, err)}
	}
	return nil
}

// writeConflicts replaces the conflict report, or removes an earlier report
// when this run has none.
func (s *applyState) writeConflicts() error {
	if len(s.conflicts) == 0 {
		return removeOptional(s.repo, ConflictsPath)
	}
	raw, err := indentJSON(ConflictReport{SchemaVersion: 1, Conflicts: s.conflicts})
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if err := writeRooted(s.repo, ConflictsPath, raw, 0o644); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	return nil
}

func (s *applyState) finish(stdout io.Writer, planDir string, dryRun bool) error {
	verb := "applied"
	if dryRun {
		verb = "would apply"
	}
	if _, err := fmt.Fprintf(stdout, "%s %s: %d created, %d replaced, %d recorded, %d unchanged, %d local edits kept, %d conflicts\n",
		verb, planDir, s.counts[actionCreate], s.counts[actionReplace], s.counts[actionRecord], s.counts[actionUnchanged],
		s.counts[actionLocalEdit], s.counts[actionConflict]); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("write apply result: %w", err)}
	}
	if len(s.conflicts) == 0 {
		return nil
	}
	where := "see " + ConflictsPath
	if dryRun {
		where = "apply writes them to " + ConflictsPath
	}
	return &build.ExitError{Code: 1, Err: fmt.Errorf("E_CONFLICT: %d targets were left unchanged; %s", len(s.conflicts), where)}
}
