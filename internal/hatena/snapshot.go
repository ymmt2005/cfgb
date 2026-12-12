package hatena

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/ymmt2005/cfgb/internal/build"
)

// sourceEntry is one captured entry with its bodies, for planning.
type sourceEntry struct {
	Entry
	Locale    string
	Body      string
	Formatted string
}

// loadSnapshot reads a complete inventory and the bodies it records, checking
// each body against its SHA-256. Every file is read through an os.Root.
func loadSnapshot(dir string) (snapshot Snapshot, entries []sourceEntry, err error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Snapshot{}, nil, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: %s has no %s; run cfgb import hatena inventory", dir, InventoryFile)}
		}
		return Snapshot{}, nil, &build.ExitError{Code: 3, Err: fmt.Errorf("open snapshot: %w", err)}
	}
	defer func() {
		if closeErr := root.Close(); closeErr != nil {
			err = errors.Join(err, &build.ExitError{Code: 3, Err: fmt.Errorf("close snapshot: %w", closeErr)})
		}
	}()
	raw, err := readRooted(root, InventoryFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Snapshot{}, nil, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: %s has no %s; run cfgb import hatena inventory", dir, InventoryFile)}
		}
		return Snapshot{}, nil, &build.ExitError{Code: 3, Err: err}
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&snapshot); err != nil {
		return Snapshot{}, nil, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: %s: %w", InventoryFile, err)}
	}
	if snapshot.SchemaVersion != 1 {
		return Snapshot{}, nil, &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: %s: unsupported schemaVersion %d", InventoryFile, snapshot.SchemaVersion)}
	}
	for _, blog := range snapshot.Blogs {
		for _, entry := range blog.Entries {
			item := sourceEntry{Entry: entry, Locale: blog.Locale}
			if item.Body, err = readBody(root, entry.ID, entry.Content); err != nil {
				return Snapshot{}, nil, err
			}
			if item.Formatted, err = readBody(root, entry.ID, entry.FormattedContent); err != nil {
				return Snapshot{}, nil, err
			}
			entries = append(entries, item)
		}
	}
	return snapshot, entries, nil
}

func readBody(root *os.Root, id string, body *Body) (string, error) {
	if body == nil {
		return "", nil
	}
	raw, err := readRooted(root, filepath.FromSlash(body.File))
	if err != nil {
		return "", &build.ExitError{Code: 3, Err: fmt.Errorf("entry %s: %w", id, err)}
	}
	if sum := sha256.Sum256(raw); hex.EncodeToString(sum[:]) != body.SHA256 {
		return "", &build.ExitError{Code: 1, Err: fmt.Errorf("E_HATENA_SNAPSHOT: entry %s: %s does not match its recorded SHA-256", id, body.File)}
	}
	return string(raw), nil
}

func readRooted(root *os.Root, name string) (raw []byte, err error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", name, err)
	}
	defer func() {
		if closeErr := f.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close %s: %w", name, closeErr))
		}
	}()
	if raw, err = io.ReadAll(f); err != nil {
		return nil, fmt.Errorf("read %s: %w", name, err)
	}
	return raw, nil
}
