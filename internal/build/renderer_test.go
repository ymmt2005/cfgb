package build

import (
	"bytes"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

// A failed install must remove the workspace and keep its cause. The stub
// npm refuses every install.
func TestPrepareRendererRemovesWorkspaceAfterFailure(t *testing.T) {
	stubBuildProbes(t)
	writeErr := errors.New("stdout closed")
	for _, tc := range []struct {
		name   string
		stdout io.Writer
		cause  string
	}{
		{"progress write", &failingWriteCloser{writeErr: writeErr}, "stdout closed"},
		{"install", &bytes.Buffer{}, "npm"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			t.Setenv("TMPDIR", tmp)
			r, err := PrepareRenderer(tc.stdout, io.Discard)
			var exit *ExitError
			if r != nil || !errors.As(err, &exit) || exit.Code != 3 || !strings.Contains(err.Error(), tc.cause) {
				t.Fatalf("PrepareRenderer = %v, %v", r, err)
			}
			left, err := os.ReadDir(tmp)
			if err != nil {
				t.Fatal(err)
			}
			if len(left) != 0 {
				t.Fatalf("workspace left behind: %v", left)
			}
		})
	}
}
