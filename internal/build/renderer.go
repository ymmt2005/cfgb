package build

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// Renderer is an installed copy of the embedded renderer in its own temporary
// workspace, for commands that run renderer scripts without building a site.
type Renderer struct {
	// Dir is the renderer directory; scripts live under Dir/src.
	Dir       string
	workspace string
}

// PrepareRenderer checks the toolchain like build, extracts the renderer into
// a new workspace and installs its dependencies. Call Remove when done. Errors
// are *ExitError values: 2 for an unusable toolchain, 3 for I/O and installs.
func PrepareRenderer(stdout, stderr io.Writer) (r *Renderer, err error) {
	pins, err := loadToolchain()
	if err != nil {
		return nil, &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	tc, err := checkToolchain(pins)
	if err != nil {
		return nil, &ExitError{Code: 2, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	workspace, err := newWorkspace()
	if err != nil {
		return nil, &ExitError{Code: 3, Err: fmt.Errorf("E_TOOLCHAIN: %w", err)}
	}
	r = &Renderer{Dir: filepath.Join(workspace, "renderer"), workspace: workspace}
	defer func() {
		if err != nil {
			if removeErr := r.Remove(); removeErr != nil {
				err = errors.Join(err, &ExitError{Code: 3, Err: removeErr})
			}
		}
	}()
	if err := extractRenderer(r.Dir); err != nil {
		return nil, &ExitError{Code: 3, Err: err}
	}
	if _, err := fmt.Fprintf(stdout, "installing renderer dependencies with %s\n", tc.PackageManager); err != nil {
		return nil, &ExitError{Code: 3, Err: fmt.Errorf("write progress: %w", err)}
	}
	if err := installRenderer(r.Dir, stdout, stderr, tc); err != nil {
		return nil, &ExitError{Code: 3, Err: err}
	}
	return r, nil
}

// Node runs node with args in the renderer directory.
func (r *Renderer) Node(stdout, stderr io.Writer, args ...string) error {
	if err := command(r.Dir, stdout, stderr, nil, "node", args...); err != nil {
		return fmt.Errorf("node %s: %w", args[0], err)
	}
	return nil
}

// Remove deletes the renderer workspace.
func (r *Renderer) Remove() error {
	if err := os.RemoveAll(r.workspace); err != nil {
		return fmt.Errorf("remove renderer workspace %s: %w", r.workspace, err)
	}
	return nil
}
