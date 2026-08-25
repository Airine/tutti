//go:build darwin || linux

package workspace

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	"golang.org/x/sys/unix"
)

func TestFixedAssignmentFilesAdapterRejectsFIFOWithoutBlocking(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := unix.Mkfifo(filepath.Join(physicalRoot, "pipe"), 0o600); err != nil {
		t.Fatalf("create fifo: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	done := make(chan error, 1)
	go func() {
		_, err := adapter.ReadFile(context.Background(), root, "/workspace/pipe", 1024)
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
			t.Fatalf("ReadFile(fifo) error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ReadFile(fifo) blocked")
	}
}
