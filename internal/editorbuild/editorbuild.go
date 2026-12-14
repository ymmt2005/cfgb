// Package editorbuild holds the browser editor's Cloudflare Build Output,
// which a release embeds for cfgb deploy-editor.
package editorbuild

import (
	"embed"
	"errors"
	"io/fs"
)

// files holds editor.tar.gz in a release build. The release workflow writes
// it from the editor's build before GoReleaser runs; see docs/development.md.
//
//go:embed all:files
var files embed.FS

// Archive returns the gzipped tar of the editor's Build Output, holding
// worker.config.json, bundle/ and assets/, or nil when this build has none.
func Archive() ([]byte, error) {
	raw, err := files.ReadFile("files/editor.tar.gz")
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return raw, err
}
