package hatena

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/ymmt2005/cfgb/internal/build"
)

// sourceEntry is one captured entry with its bodies, for planning.
type sourceEntry struct {
	Entry
	Locale    string
	BlogID    string
	Body      string
	Formatted string
}

// contentType is the entry's source syntax; empty without a captured body.
func (e sourceEntry) contentType() string {
	if e.Content == nil {
		return ""
	}
	return e.Content.Type
}

// sourceHash identifies the captured source body.
func (e sourceEntry) sourceHash() string {
	return prefixedDigest([]byte(e.Body))
}

// postedAt is the entry's posting date. In Hatena's AtomPub, updated is the
// date the author sets (the one /entry/YYYY/MM/DD/hhmmss paths use); published
// is when the entry was first saved, used only when updated is missing.
func (e sourceEntry) postedAt() *time.Time {
	return cmp.Or(e.Updated, e.Published)
}

// editedAt is the last modification time, app:edited, when it is later than
// the posting date.
func (e sourceEntry) editedAt() *time.Time {
	posted := e.postedAt()
	if e.Edited == nil || posted == nil || !e.Edited.After(*posted) {
		return nil
	}
	return e.Edited
}

func snapshotError(format string, args ...any) error {
	return &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: "+format, args...)}
}

// decodeStrict decodes one JSON value, rejecting unknown fields and trailing
// data.
func decodeStrict(raw []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return err
	}
	if decoder.More() {
		return fmt.Errorf("unexpected data after the JSON value")
	}
	if _, err := decoder.Token(); err != io.EOF {
		return fmt.Errorf("unexpected data after the JSON value")
	}
	return nil
}

// loadedSnapshot is a complete inventory with the bodies it records.
type loadedSnapshot struct {
	Snapshot
	entries []sourceEntry
	// inventoryHash is the SHA-256 of inventory.json.
	inventoryHash string
}

// loadSnapshot reads a complete inventory and the bodies it records, checking
// each body against its SHA-256. Every file is read through an os.Root.
func loadSnapshot(dir string) (loaded loadedSnapshot, err error) {
	missing := func() error {
		return snapshotError("%s has no %s; run cfgb import hatena inventory", dir, InventoryFile)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return loadedSnapshot{}, missing()
		}
		return loadedSnapshot{}, &build.ExitError{Code: 3, Err: fmt.Errorf("open snapshot: %w", err)}
	}
	defer func() {
		if closeErr := root.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close snapshot: %w", closeErr)})
		}
	}()
	raw, err := root.ReadFile(InventoryFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return loadedSnapshot{}, missing()
		}
		return loadedSnapshot{}, &build.ExitError{Code: 3, Err: err}
	}
	loaded.inventoryHash = digest(raw)
	if err := decodeStrict(raw, &loaded.Snapshot); err != nil {
		return loadedSnapshot{}, snapshotError("%s: %w", InventoryFile, err)
	}
	if loaded.SchemaVersion != 1 {
		return loadedSnapshot{}, snapshotError("%s: unsupported schemaVersion %d", InventoryFile, loaded.SchemaVersion)
	}
	for _, blog := range loaded.Blogs {
		for _, entry := range blog.Entries {
			item := sourceEntry{Entry: entry, Locale: blog.Locale, BlogID: blog.BlogID}
			if item.Body, err = readBody(root, entry.ID, entry.Content); err != nil {
				return loadedSnapshot{}, err
			}
			if item.Formatted, err = readBody(root, entry.ID, entry.FormattedContent); err != nil {
				return loadedSnapshot{}, err
			}
			loaded.entries = append(loaded.entries, item)
		}
	}
	return loaded, nil
}

func readBody(root *os.Root, id string, body *Body) (string, error) {
	if body == nil {
		return "", nil
	}
	raw, err := root.ReadFile(filepath.FromSlash(body.File))
	if err != nil {
		return "", &build.ExitError{Code: 3, Err: fmt.Errorf("entry %s: %w", id, err)}
	}
	if digest(raw) != body.SHA256 {
		return "", snapshotError("entry %s: %s does not match its recorded SHA-256", id, body.File)
	}
	return string(raw), nil
}
