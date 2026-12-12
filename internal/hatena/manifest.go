package hatena

import (
	"cmp"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"regexp"
	"runtime"
	"slices"

	"github.com/ymmt2005/cfgb/internal/build"
)

// Repository paths of migration state, relative to the cfgb.yaml directory.
// The manifest is committed provenance; the work directory is not.
const (
	ManifestPath  = "migration/hatena/manifest.json"
	WorkDir       = ".cfgb-work/hatena"
	JournalPath   = WorkDir + "/apply-journal.json"
	ConflictsPath = WorkDir + "/conflicts.json"
)

// Manifest records the last successful application of each imported entry.
type Manifest struct {
	SchemaVersion int             `json:"schemaVersion"`
	Entries       []ManifestEntry `json:"entries"`
}

// ManifestEntry pairs the source and target hashes of one successful
// application. Both are updated together, and never on a conflict.
type ManifestEntry struct {
	SourceID   string `json:"sourceId"`
	SourceURL  string `json:"sourceUrl"`
	Locale     string `json:"locale"`
	SourceHash string `json:"sourceHash"`
	ArticleKey string `json:"articleKey"`
	TargetURL  string `json:"targetUrl"`
	TargetHash string `json:"targetHash"`
}

// ConflictReport lists observations and proposals for entries apply did not
// write. It never establishes ownership of a target.
type ConflictReport struct {
	SchemaVersion int        `json:"schemaVersion"`
	Conflicts     []Conflict `json:"conflicts"`
}

// Conflict is one entry apply left untouched. Reasons: unowned-target,
// source-and-target-changed and concurrent-edit.
type Conflict struct {
	SourceID              string `json:"sourceId"`
	SourceURL             string `json:"sourceUrl"`
	Locale                string `json:"locale"`
	ArticleKey            string `json:"articleKey"`
	TargetURL             string `json:"targetUrl"`
	Reason                string `json:"reason"`
	ObservedSourceHash    string `json:"observedSourceHash"`
	ObservedTargetHash    string `json:"observedTargetHash,omitempty"`
	ProposedTargetHash    string `json:"proposedTargetHash,omitempty"`
	LastAppliedSourceHash string `json:"lastAppliedSourceHash,omitempty"`
	LastAppliedTargetHash string `json:"lastAppliedTargetHash,omitempty"`
}

// journal is written after every target is staged and before the first
// rename. Each op's Before (empty when the target was absent) and After hashes
// let a later apply decide whether the rename happened.
type journal struct {
	SchemaVersion int         `json:"schemaVersion"`
	Ops           []journalOp `json:"ops"`
}

type journalOp struct {
	Path   string        `json:"path"`
	Before string        `json:"before,omitempty"`
	After  string        `json:"after"`
	Entry  ManifestEntry `json:"entry"`
}

func manifestError(format string, args ...any) error {
	return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_MANIFEST: "+format, args...)}
}

// readOptional reads a file under root, reporting an absent file as nil bytes.
func readOptional(root *os.Root, name string) ([]byte, error) {
	raw, err := root.ReadFile(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, &build.ExitError{Code: 3, Err: fmt.Errorf("read %s: %w", name, err)}
	}
	return raw, nil
}

// loadManifest reads the manifest, keyed by source ID. An absent manifest is
// empty.
func loadManifest(r *repository) (map[string]ManifestEntry, error) {
	raw, err := readOptional(r.root, r.state(ManifestPath))
	if err != nil || raw == nil {
		return map[string]ManifestEntry{}, err
	}
	var m Manifest
	if err := decodeStrict(raw, &m); err != nil {
		return nil, manifestError("%s: %v", ManifestPath, err)
	}
	if m.SchemaVersion != 1 {
		return nil, manifestError("%s: unsupported schemaVersion %d", ManifestPath, m.SchemaVersion)
	}
	entries := map[string]ManifestEntry{}
	for _, e := range m.Entries {
		if _, dup := entries[e.SourceID]; dup {
			return nil, manifestError("%s: source %s is recorded twice", ManifestPath, e.SourceID)
		}
		entries[e.SourceID] = e
	}
	return entries, nil
}

// readJournal reads the journal of an interrupted apply, or nil.
func readJournal(r *repository) (*journal, error) {
	raw, err := readOptional(r.root, r.state(JournalPath))
	if err != nil || raw == nil {
		return nil, err
	}
	var j journal
	if err := decodeStrict(raw, &j); err != nil {
		return nil, manifestError("%s: %v", JournalPath, err)
	}
	if j.SchemaVersion != 1 {
		return nil, manifestError("%s: unsupported schemaVersion %d", JournalPath, j.SchemaVersion)
	}
	return &j, nil
}

// encodeManifest orders entries by article key, then the default locale first,
// then locale, so that the same applications give the same bytes.
func encodeManifest(entries map[string]ManifestEntry, defaultLocale string) ([]byte, error) {
	list := make([]ManifestEntry, 0, len(entries))
	for _, e := range entries {
		list = append(list, e)
	}
	slices.SortFunc(list, func(a, b ManifestEntry) int {
		return cmp.Or(cmp.Compare(a.ArticleKey, b.ArticleKey), compareLocales(a.Locale, b.Locale, defaultLocale), cmp.Compare(a.SourceID, b.SourceID))
	})
	return indentJSON(Manifest{SchemaVersion: 1, Entries: list})
}

// compareLocales orders the default locale first, then the others by tag.
func compareLocales(a, b, defaultLocale string) int {
	if a == b {
		return 0
	}
	if a == defaultLocale {
		return -1
	}
	if b == defaultLocale {
		return 1
	}
	return cmp.Compare(a, b)
}

// indentJSON renders CFGB-owned JSON with a trailing newline.
func indentJSON(value any) ([]byte, error) {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("encode %T: %w", value, err)
	}
	return append(raw, '\n'), nil
}

// tempPattern matches the temporary siblings stageRooted creates: a dot, the
// final name, ".cfgb-" and ten base32 characters.
var tempPattern = regexp.MustCompile(`^\..+\.cfgb-[A-Z2-7]{10}$`)

// stageRooted writes raw to a new temporary sibling of name under root, syncs
// it to storage so that a later rename cannot expose an empty file, and
// returns the temporary name. Parent directories are created as needed.
func stageRooted(root *os.Root, name string, raw []byte, mode fs.FileMode) (temp string, err error) {
	if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
		return "", fmt.Errorf("create %s: %w", path.Dir(name), err)
	}
	temp = path.Join(path.Dir(name), "."+path.Base(name)+".cfgb-"+rand.Text()[:10])
	f, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return "", fmt.Errorf("create %s: %w", temp, err)
	}
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); closeErr != nil {
		err = errors.Join(err, closeErr)
	}
	if err != nil {
		err = fmt.Errorf("write %s: %w", temp, err)
		if removeErr := root.Remove(temp); removeErr != nil {
			err = errors.Join(err, fmt.Errorf("remove %s: %w", temp, removeErr))
		}
		return "", err
	}
	return temp, nil
}

// writeRooted durably replaces name under root through a temporary sibling
// and rename.
func writeRooted(root *os.Root, name string, raw []byte, mode fs.FileMode) error {
	temp, err := stageRooted(root, name, raw, mode)
	if err != nil {
		return err
	}
	if err := root.Rename(temp, name); err != nil {
		err = fmt.Errorf("rename %s: %w", temp, err)
		if removeErr := root.Remove(temp); removeErr != nil {
			err = errors.Join(err, fmt.Errorf("remove %s: %w", temp, removeErr))
		}
		return err
	}
	return syncDir(root, path.Dir(name))
}

// syncDir makes renames in dir durable. Windows cannot sync a directory
// handle; its file system commits renames without one.
func syncDir(root *os.Root, dir string) (err error) {
	if runtime.GOOS == "windows" {
		return nil
	}
	f, err := root.Open(dir)
	if err != nil {
		return fmt.Errorf("open %s: %w", dir, err)
	}
	defer func() {
		if closeErr := f.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close %s: %w", dir, closeErr))
		}
	}()
	if err := f.Sync(); err != nil {
		return fmt.Errorf("sync %s: %w", dir, err)
	}
	return nil
}

// removeStaleTemps removes temporary siblings that an interrupted run left in
// dir. An absent dir has none.
func removeStaleTemps(root *os.Root, dir string) (err error) {
	f, err := root.Open(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("open %s: %w", dir, err)
	}
	entries, err := f.ReadDir(-1)
	if closeErr := f.Close(); closeErr != nil {
		err = errors.Join(err, closeErr)
	}
	if err != nil {
		return fmt.Errorf("read %s: %w", dir, err)
	}
	for _, e := range entries {
		if !e.Type().IsRegular() || !tempPattern.MatchString(e.Name()) {
			continue
		}
		if err := root.Remove(path.Join(dir, e.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("remove %s: %w", path.Join(dir, e.Name()), err)
		}
	}
	return nil
}

// presentUnreadable is what observe reports for a path that holds something
// other than a readable file, such as a directory or a dangling symlink. It
// never equals a file hash, so such a target is never replaced: without a
// manifest entry it is an unowned-target conflict, like any present file.
const presentUnreadable = "present"

// observe returns the sha256: hash of the file at name under root, following
// symlinks inside root like build; "" when nothing is there; or
// presentUnreadable. A symlink that leaves root fails as in build.
func observe(root *os.Root, name string) (string, error) {
	if _, err := root.Lstat(name); errors.Is(err, fs.ErrNotExist) {
		return "", nil
	} else if err != nil {
		return "", &build.ExitError{Code: 3, Err: fmt.Errorf("inspect %s: %w", name, err)}
	}
	info, err := root.Stat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return presentUnreadable, nil
	}
	if err != nil {
		return "", &build.ExitError{Code: 3, Err: fmt.Errorf("inspect %s: %w", name, err)}
	}
	if !info.Mode().IsRegular() {
		return presentUnreadable, nil
	}
	raw, err := root.ReadFile(name)
	if err != nil {
		return "", &build.ExitError{Code: 3, Err: fmt.Errorf("read %s: %w", name, err)}
	}
	return prefixedDigest(raw), nil
}

// fileHash is observed in the form the conflict report records: a file hash,
// or "" otherwise.
func fileHash(observed string) string {
	if observed == presentUnreadable {
		return ""
	}
	return observed
}

// Rerun actions for a planned variant.
const (
	actionCreate    = "create"     // the target is absent and unowned
	actionReplace   = "replace"    // the target still has the last applied bytes
	actionRecord    = "record"     // the target already has the proposed bytes
	actionUnchanged = "unchanged"  // already applied with these bytes
	actionLocalEdit = "local-edit" // the source is unchanged; keep the edited target
	actionConflict  = "conflict"   // keep the target and report it
)

// classify decides what applying a proposed target means for one variant.
// observed comes from observe; last is the manifest's record of the entry, or
// nil.
func classify(source, proposed, observed string, last *ManifestEntry) (action, reason string) {
	switch {
	case last == nil && observed == "":
		return actionCreate, ""
	case last == nil:
		// Only the manifest establishes ownership, even of identical bytes.
		return actionConflict, "unowned-target"
	case observed == proposed && last.SourceHash == source && last.TargetHash == proposed:
		return actionUnchanged, ""
	case observed == proposed:
		return actionRecord, ""
	case observed == last.TargetHash:
		// Nobody edited the target since the last application, so the reviewed
		// proposal replaces it, whether the source or the decisions changed.
		return actionReplace, ""
	case last.SourceHash == source:
		return actionLocalEdit, ""
	default:
		return actionConflict, "source-and-target-changed"
	}
}
