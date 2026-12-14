package build

import (
	"encoding/json"
	"fmt"
	"io"
)

// EditorSettings writes the browser editor's site settings from the selected
// configuration to stdout as one line of JSON. Dir and Config select the
// configuration as for a build.
func EditorSettings(dir, configPath string, stdout io.Writer) error {
	cfg, err := LoadConfig(dir, configPath)
	if err != nil {
		return err
	}
	site, err := editorSite(cfg)
	if err != nil {
		return &ExitError{Code: 2, Err: err}
	}
	raw, err := json.Marshal(site)
	if err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("encode the editor settings: %w", err)}
	}
	if _, err := stdout.Write(append(raw, '\n')); err != nil {
		return &ExitError{Code: 3, Err: fmt.Errorf("write the editor settings: %w", err)}
	}
	return nil
}
