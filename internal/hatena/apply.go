package hatena

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"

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

// stagedPlan is plan.json and the plan directory holding the staged files it
// names. Staged bytes are read when they are needed and checked against their
// recorded hashes each time.
type stagedPlan struct {
	MigrationPlan
	dir  string
	root *os.Root
}

// loadPlan reads plan.json, refuses a plan with blockers, and checks every
// staged file it names. A blocked plan need not stage every file.
func loadPlan(dir string) (*stagedPlan, error) {
	root, err := os.OpenRoot(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, planError("%s has no %s; run cfgb import hatena plan", dir, PlanFile)
	}
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open plan: %w", err)}
	}
	p := &stagedPlan{dir: dir, root: root}
	if err := p.load(); err != nil {
		return nil, errors.Join(err, p.close())
	}
	return p, nil
}

func (p *stagedPlan) load() error {
	raw, err := readOptional(p.root, PlanFile)
	if err != nil {
		return err
	}
	if raw == nil {
		return planError("%s has no %s; run cfgb import hatena plan", p.dir, PlanFile)
	}
	if err := decodeStrict(raw, &p.MigrationPlan); err != nil {
		return planError("%s: %v", filepath.Join(p.dir, PlanFile), err)
	}
	if p.SchemaVersion != 1 {
		return planError("%s: unsupported schemaVersion %d", filepath.Join(p.dir, PlanFile), p.SchemaVersion)
	}
	if len(p.Blockers) > 0 {
		return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_BLOCKED: the plan has %d blockers; see %s", len(p.Blockers), filepath.Join(p.dir, "review.md"))}
	}
	for _, a := range p.Articles {
		files := []PlannedFile{a.Sidecar}
		for _, v := range a.Variants {
			files = append(files, v.File)
		}
		for _, asset := range a.Assets {
			files = append(files, PlannedFile{Path: asset.Path, SHA256: asset.SHA256})
		}
		for _, f := range files {
			if _, err := p.read(f.Path, f.SHA256); err != nil {
				return err
			}
		}
	}
	return nil
}

// read returns the staged bytes of the content-relative path rel, checked
// against sha.
func (p *stagedPlan) read(rel, sha string) ([]byte, error) {
	raw, err := readOptional(p.root, path.Join("content", rel))
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, planError("%s: staged file %s is missing", p.dir, rel)
	}
	if digest(raw) != sha {
		return nil, planError("%s: staged file %s differs from the plan; plan again instead of editing it", p.dir, rel)
	}
	return raw, nil
}

func (p *stagedPlan) close() error {
	if err := p.root.Close(); err != nil {
		return &build.ExitError{Code: 3, Err: fmt.Errorf("close plan: %w", err)}
	}
	return nil
}

// applyState is what one apply run decides and writes.
type applyState struct {
	repo          *repository
	plan          *stagedPlan
	defaultLocale string
	manifest      map[string]ManifestEntry
	conflicts     []Conflict
	counts        map[string]int
	ops           []journalOp
	records       []ManifestEntry
	writes        []pendingWrite
}

// Write kinds in rename order: images first and sidecars last, so that a
// written target never lacks its images and provenance follows the content.
const (
	writeAsset = iota
	writeTarget
	writeSidecar
)

// pendingWrite is a file to write under the content root: staged bytes of the
// plan with their hash, or bytes apply built.
type pendingWrite struct {
	name, temp string
	kind       int
	sha        string
	raw        []byte
}

func apply(opts ApplyOptions, env applyEnv) (err error) {
	if opts.Stdout == nil {
		opts.Stdout = io.Discard
	}
	if opts.Plan == "" {
		return &build.ExitError{Code: 2, Err: errors.New("cfgb import hatena apply requires --plan DIR")}
	}
	cfg, err := build.LoadConfig(opts.Dir, opts.Config)
	if err != nil {
		return err
	}
	planDir := opts.Plan
	if !filepath.IsAbs(planDir) {
		planDir = filepath.Join(filepath.Dir(cfg.Path()), planDir)
	}
	plan, err := loadPlan(planDir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, plan.close()) }()
	repo, err := openRepository(cfg)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, repo.close()) }()
	s := &applyState{repo: repo, plan: plan, defaultLocale: cfg.Site.DefaultLocale, counts: map[string]int{}}
	if s.manifest, err = loadManifest(repo); err != nil {
		return err
	}
	j, err := readJournal(repo)
	if err != nil {
		return err
	}
	if j != nil {
		if err := s.recover(j); err != nil {
			return err
		}
	}
	for _, a := range plan.Articles {
		if err := s.decide(a); err != nil {
			return err
		}
	}
	if opts.DryRun {
		return s.finish(opts.Stdout, planDir, true)
	}
	if j != nil {
		// Every check has passed. Record what the interrupted apply
		// finished before this run journals its own writes.
		if err := s.saveManifest(nil); err != nil {
			return err
		}
		if err := removeOptional(repo.root, repo.state(JournalPath)); err != nil {
			return err
		}
	}
	if err := s.write(env); err != nil {
		return err
	}
	if len(s.records) > 0 {
		if err := s.saveManifest(s.records); err != nil {
			return err
		}
	}
	if err := removeOptional(repo.root, repo.state(JournalPath)); err != nil {
		return err
	}
	if err := s.writeConflicts(); err != nil {
		return err
	}
	return s.finish(opts.Stdout, planDir, false)
}

// recover reads the journal of an interrupted apply. A target that has its
// journaled new bytes counts as applied; one that still has its old bytes was
// not renamed; anything else was changed by someone else and is a conflict.
func (s *applyState) recover(j *journal) error {
	for _, op := range j.Ops {
		current, err := s.repo.observe(op.Path)
		if err != nil {
			return err
		}
		switch current {
		case op.After:
			s.manifest[op.Entry.SourceID] = op.Entry
		case op.Before:
		default:
			s.conflict(op.Entry, "concurrent-edit", current, op.After)
		}
	}
	return nil
}

// conflict reports that e's target is left unchanged. An entry is reported
// once, even when both journal recovery and the plan find it.
func (s *applyState) conflict(e ManifestEntry, reason, observed, proposed string) {
	if slices.ContainsFunc(s.conflicts, func(c Conflict) bool { return c.SourceID == e.SourceID }) {
		return
	}
	c := Conflict{
		SourceID: e.SourceID, SourceURL: e.SourceURL, Locale: e.Locale, ArticleKey: e.ArticleKey, TargetURL: e.TargetURL,
		Reason: reason, ObservedSourceHash: e.SourceHash, ObservedTargetHash: fileHash(observed), ProposedTargetHash: proposed,
	}
	if last, ok := s.manifest[e.SourceID]; ok {
		c.LastAppliedSourceHash, c.LastAppliedTargetHash = last.SourceHash, last.TargetHash
	}
	s.conflicts = append(s.conflicts, c)
	s.counts[actionConflict]++
}

// decide checks each variant of an article against the current target and
// manifest, and queues its writes. A target or manifest entry that changed
// since the plan, or a manifest that no longer gives the planned action, is a
// concurrent edit.
func (s *applyState) decide(a Article) error {
	withAssets := false          // whether the article's absent images are written
	current := map[string]bool{} // locales whose import record is current
	for _, v := range a.Variants {
		// Recovery found the interrupted write of this entry edited: its
		// prior record stays, and the next apply decides it afresh.
		if slices.ContainsFunc(s.conflicts, func(c Conflict) bool { return c.SourceID == v.SourceID }) {
			continue
		}
		entry := ManifestEntry{
			SourceID: v.SourceID, SourceURL: v.SourceURL, Locale: v.Locale, SourceHash: v.SourceHash,
			ArticleKey: a.ArticleKey, TargetURL: v.TargetURL, TargetHash: "sha256:" + v.File.SHA256,
		}
		observed, err := s.repo.observe(v.File.Path)
		if err != nil {
			return err
		}
		var last *ManifestEntry
		if e, ok := s.manifest[v.SourceID]; ok {
			last = &e
		}
		action, reason := classify(v.SourceHash, entry.TargetHash, observed, last)
		if action != actionUnchanged && (observed != v.ObservedTargetHash || action != v.Action || !sameManifestEntry(last, v.LastApplied)) {
			action, reason = actionConflict, "concurrent-edit"
		}
		switch action {
		case actionCreate, actionReplace:
			s.ops = append(s.ops, journalOp{Path: v.File.Path, Before: observed, After: entry.TargetHash, Entry: entry})
			s.writes = append(s.writes, pendingWrite{name: v.File.Path, kind: writeTarget, sha: v.File.SHA256})
			withAssets = true
			current[v.Locale] = true
		case actionRecord:
			// The target was put in place by hand, perhaps from the plan;
			// its images may still be missing.
			s.records = append(s.records, entry)
			withAssets = true
			current[v.Locale] = true
		case actionUnchanged:
			current[v.Locale] = true
		case actionConflict:
			s.conflict(entry, reason, observed, entry.TargetHash)
			continue
		}
		s.counts[action]++
	}
	if withAssets {
		for _, asset := range a.Assets {
			observed, err := s.repo.observe(asset.Path)
			if err != nil {
				return err
			}
			if observed == "" {
				s.writes = append(s.writes, pendingWrite{name: asset.Path, kind: writeAsset, sha: asset.SHA256})
			}
		}
	}
	return s.mergeSidecar(a, current)
}

// sameManifestEntry reports whether a and b are both absent or equal.
func sameManifestEntry(a, b *ManifestEntry) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// mergeSidecar sets the import records of current variants in the article's
// sidecar from the plan, keeping every other record.
func (s *applyState) mergeSidecar(a Article, current map[string]bool) error {
	if len(current) == 0 {
		return nil
	}
	raw, err := s.plan.read(a.Sidecar.Path, a.Sidecar.SHA256)
	if err != nil {
		return err
	}
	var staged sidecar
	if err := decodeStrict(raw, &staged); err != nil {
		return planError("%s: %v", a.Sidecar.Path, err)
	}
	merged := sidecar{SchemaVersion: 1, Variants: map[string]sidecarVariant{}}
	existing, err := readOptional(s.repo.root, s.repo.target(a.Sidecar.Path))
	if err != nil {
		return err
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
	if raw, err = indentJSON(merged); err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	if !bytes.Equal(raw, existing) {
		s.writes = append(s.writes, pendingWrite{name: a.Sidecar.Path, kind: writeSidecar, raw: raw})
	}
	return nil
}

// write stages every file, journals the targets, then renames images, targets
// and sidecars into place. After a failed rename the journal stays for the
// next apply to recover.
func (s *applyState) write(env applyEnv) (err error) {
	root := s.repo.root
	if err := s.removeStaleTemps(); err != nil {
		return err
	}
	staged := 0
	defer func() {
		if err == nil {
			return
		}
		for _, w := range s.writes[:staged] {
			if w.temp == "" {
				continue
			}
			if removeErr := root.Remove(w.temp); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
				err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("remove %s: %w", w.temp, removeErr)})
			}
		}
	}()
	slices.SortStableFunc(s.writes, func(a, b pendingWrite) int { return a.kind - b.kind })
	for i := range s.writes {
		w := &s.writes[i]
		raw := w.raw
		if raw == nil {
			if raw, err = s.plan.read(w.name, w.sha); err != nil {
				return err
			}
		}
		temp, err := stageRooted(root, s.repo.target(w.name), raw, 0o644)
		if err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
		w.temp = temp
		staged = i + 1
	}
	if len(s.ops) > 0 {
		raw, err := indentJSON(journal{SchemaVersion: 1, Ops: s.ops})
		if err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
		if err := writeRooted(root, s.repo.state(JournalPath), raw, 0o644); err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
	}
	dirs := map[string]bool{}
	for i := range s.writes {
		w := &s.writes[i]
		name := s.repo.target(w.name)
		if err := root.Rename(w.temp, name); err != nil {
			return &build.ExitError{Code: 3, Err: fmt.Errorf("rename %s: %w", w.temp, err)}
		}
		w.temp = ""
		dirs[path.Dir(name)] = true
	}
	for _, dir := range slices.Sorted(maps.Keys(dirs)) {
		if err := syncDir(root, dir); err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
	}
	if env.afterRenames != nil {
		return env.afterRenames()
	}
	for _, op := range s.ops {
		s.records = append(s.records, op.Entry)
	}
	return nil
}

// removeStaleTemps removes temporary files that an apply stopped while
// staging left in the directories this plan writes to.
func (s *applyState) removeStaleTemps() error {
	dirs := map[string]bool{path.Dir(s.repo.state(JournalPath)): true, path.Dir(s.repo.state(ManifestPath)): true}
	for _, a := range s.plan.Articles {
		dirs[path.Dir(s.repo.target(a.Sidecar.Path))] = true
		for _, asset := range a.Assets {
			dirs[path.Dir(s.repo.target(asset.Path))] = true
		}
	}
	for _, dir := range slices.Sorted(maps.Keys(dirs)) {
		if err := removeStaleTemps(s.repo.root, dir); err != nil {
			return &build.ExitError{Code: 3, Err: err}
		}
	}
	return nil
}

// saveManifest adds records to the manifest and writes it when its bytes
// change.
func (s *applyState) saveManifest(records []ManifestEntry) error {
	for _, e := range records {
		s.manifest[e.SourceID] = e
	}
	raw, err := encodeManifest(s.manifest, s.defaultLocale)
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	return writeIfChanged(s.repo.root, s.repo.state(ManifestPath), raw)
}

func writeIfChanged(root *os.Root, name string, raw []byte) error {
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
	name := s.repo.state(ConflictsPath)
	if len(s.conflicts) == 0 {
		return removeOptional(s.repo.root, name)
	}
	// Recovery reports its conflicts before the plan's; the report has one
	// order, the manifest's, so an identical rerun leaves it unchanged.
	slices.SortFunc(s.conflicts, func(a, b Conflict) int {
		return cmp.Or(cmp.Compare(a.ArticleKey, b.ArticleKey), compareLocales(a.Locale, b.Locale, s.defaultLocale), cmp.Compare(a.SourceID, b.SourceID))
	})
	raw, err := indentJSON(ConflictReport{SchemaVersion: 1, Conflicts: s.conflicts})
	if err != nil {
		return &build.ExitError{Code: 3, Err: err}
	}
	return writeIfChanged(s.repo.root, name, raw)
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
