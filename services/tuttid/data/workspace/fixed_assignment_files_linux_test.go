//go:build linux

package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	"golang.org/x/sys/unix"
)

func TestFixedAssignmentFilesAdapterRejectsBindMountBoundary(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("bind-mount fixture requires CAP_SYS_ADMIN")
	}

	physicalRoot := t.TempDir()
	mountPoint := filepath.Join(physicalRoot, "mounted")
	if err := os.Mkdir(mountPoint, 0o755); err != nil {
		t.Fatalf("create mount point: %v", err)
	}
	source := t.TempDir()
	if err := os.WriteFile(filepath.Join(source, "secret.txt"), []byte("mounted-secret"), 0o600); err != nil {
		t.Fatalf("write mount source: %v", err)
	}
	if err := unix.Mount(source, mountPoint, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("bind-mount fixture lacks CAP_SYS_ADMIN: %v", err)
		}
		t.Fatalf("bind mount: %v", err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(mountPoint, unix.MNT_DETACH); err != nil {
			t.Errorf("unmount fixture: %v", err)
		}
	})

	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	content, err := adapter.ReadFile(context.Background(), root, "/workspace/mounted/secret.txt", 1024)
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(bind mount) = %q, %v; want %v", content.Bytes, err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesRouterRequiresKernelReadOnlyApprovedRoot(t *testing.T) {
	t.Parallel()

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	datasetRoot := fixedAssignmentReadOnlyRootForTest(t.TempDir(), "/workspace/input")
	router, err := NewFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
	)
	if router != nil || !errors.Is(err, ErrFixedAssignmentReadOnlyMountRequired) {
		t.Fatalf("constructor = %#v, %v; want %v", router, err, ErrFixedAssignmentReadOnlyMountRequired)
	}
}

func TestFixedAssignmentFilesRouterReadsReadOnlyBindMountAndRejectsNestedMount(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("read-only bind-mount fixture requires CAP_SYS_ADMIN")
	}

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	datasetSource := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetSource, "dataset.txt"), []byte("dataset"), 0o600); err != nil {
		t.Fatalf("write dataset source: %v", err)
	}
	if err := os.Mkdir(filepath.Join(datasetSource, "nested"), 0o755); err != nil {
		t.Fatalf("create nested mount point: %v", err)
	}
	datasetMount := filepath.Join(t.TempDir(), "dataset")
	if err := os.Mkdir(datasetMount, 0o755); err != nil {
		t.Fatalf("create dataset mount point: %v", err)
	}
	if err := unix.Mount(datasetSource, datasetMount, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("bind-mount fixture lacks CAP_SYS_ADMIN: %v", err)
		}
		t.Fatalf("bind dataset: %v", err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(datasetMount, unix.MNT_DETACH); err != nil {
			t.Errorf("unmount dataset fixture: %v", err)
		}
	})

	nestedSource := t.TempDir()
	if err := os.WriteFile(filepath.Join(nestedSource, "secret.txt"), []byte("nested"), 0o600); err != nil {
		t.Fatalf("write nested source: %v", err)
	}
	nestedMount := filepath.Join(datasetMount, "nested")
	if err := unix.Mount(nestedSource, nestedMount, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("nested bind-mount fixture lacks CAP_SYS_ADMIN: %v", err)
		}
		t.Fatalf("bind nested source: %v", err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(nestedMount, unix.MNT_DETACH); err != nil {
			t.Errorf("unmount nested fixture: %v", err)
		}
	})
	if err := unix.Mount(
		"",
		datasetMount,
		"",
		unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY,
		"",
	); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("read-only remount fixture lacks CAP_SYS_ADMIN: %v", err)
		}
		t.Fatalf("remount dataset read-only: %v", err)
	}

	datasetRoot := fixedAssignmentReadOnlyRootForTest(datasetMount, "/workspace/input")
	router, err := NewFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
	)
	if err != nil {
		t.Fatalf("NewFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })
	if !router.KernelReadOnlyMountsValidated() {
		t.Fatal("Linux fixed router did not retain kernel read-only validation evidence")
	}

	content, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/input/dataset.txt",
		1024,
	)
	if err != nil || string(content.Bytes) != "dataset" {
		t.Fatalf("ReadFile(dataset) = %q, %v", content.Bytes, err)
	}
	if _, err := router.WriteTextFile(
		context.Background(),
		baseRoot,
		"/workspace/input/dataset.txt",
		"changed",
	); !errors.Is(err, workspacefiles.ErrReadOnlyPath) {
		t.Fatalf("WriteTextFile(dataset) error = %v, want %v", err, workspacefiles.ErrReadOnlyPath)
	}
	if _, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/input/nested/secret.txt",
		1024,
	); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(nested mount) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesAdapterRejectsProcMagicLinkMount(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("proc-mount fixture requires CAP_SYS_ADMIN")
	}

	physicalRoot := t.TempDir()
	procMount := filepath.Join(physicalRoot, "proc")
	if err := os.Mkdir(procMount, 0o755); err != nil {
		t.Fatalf("create proc mount point: %v", err)
	}
	if err := unix.Mount("/proc", procMount, "", unix.MS_BIND, ""); err != nil {
		if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
			t.Skipf("proc-mount fixture lacks CAP_SYS_ADMIN: %v", err)
		}
		t.Fatalf("bind proc: %v", err)
	}
	t.Cleanup(func() {
		if err := unix.Unmount(procMount, unix.MNT_DETACH); err != nil {
			t.Errorf("unmount proc fixture: %v", err)
		}
	})

	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	content, err := adapter.ReadFile(context.Background(), root, "/workspace/proc/self/environ", 1024)
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(proc magic path) = %q, %v; want %v", content.Bytes, err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesAdapterCopyNeverFollowsRacedSymlink(t *testing.T) {
	physicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(physicalRoot, "source"), 0o755); err != nil {
		t.Fatalf("create source: %v", err)
	}
	if err := os.WriteFile(filepath.Join(physicalRoot, "source", "safe.txt"), []byte("safe"), 0o600); err != nil {
		t.Fatalf("write safe source: %v", err)
	}
	if err := os.Mkdir(filepath.Join(physicalRoot, "victim"), 0o755); err != nil {
		t.Fatalf("create victim: %v", err)
	}
	if err := os.WriteFile(filepath.Join(physicalRoot, "victim", "protected.txt"), []byte("protected"), 0o600); err != nil {
		t.Fatalf("write protected file: %v", err)
	}
	if err := os.Symlink("victim", filepath.Join(physicalRoot, "swap")); err != nil {
		t.Fatalf("create swap symlink: %v", err)
	}

	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	parentRoot, err := adapter.openDirectory(root, "/workspace")
	if err != nil {
		t.Fatalf("open workspace root: %v", err)
	}
	defer parentRoot.Close()
	parent, err := parentRoot.Open(".")
	if err != nil {
		t.Fatalf("open workspace descriptor: %v", err)
	}
	defer parent.Close()

	exchange := startFixedAssignmentNameExchange(t, parent, "source", "swap", false)
	defer exchange.Stop(t)
	waitForFixedAssignmentExchanges(t, exchange.Count, 100)

	var copied int
	var rejected int
	for attempt := 0; attempt < 2_000; attempt++ {
		created, copyErr := adapter.copyEntryWithinRoot(
			context.Background(),
			parent,
			"source",
			parent,
			"copy",
			"/workspace/source",
		)
		switch {
		case copyErr == nil && created:
			copied++
		case errors.Is(copyErr, workspacefiles.ErrInvalidEntryKind):
			rejected++
		default:
			t.Fatalf("copy attempt %d = created %v, error %v", attempt, created, copyErr)
		}

		if bytes, readErr := os.ReadFile(filepath.Join(physicalRoot, "copy", "protected.txt")); readErr == nil {
			t.Fatalf("copy attempt %d materialized raced symlink target: %q", attempt, bytes)
		} else if !errors.Is(readErr, os.ErrNotExist) {
			t.Fatalf("inspect protected copy after attempt %d: %v", attempt, readErr)
		}
		if err := os.RemoveAll(filepath.Join(physicalRoot, "copy")); err != nil {
			t.Fatalf("remove test copy after attempt %d: %v", attempt, err)
		}
	}
	if copied == 0 || rejected == 0 {
		t.Fatalf("race did not exercise both source kinds: copied=%d rejected=%d exchanges=%d", copied, rejected, exchange.Count.Load())
	}
}

func TestFixedAssignmentFilesAdapterDeleteNeverTraversesRacedSymlink(t *testing.T) {
	physicalRoot := t.TempDir()
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	for attempt := 0; attempt < 200; attempt++ {
		caseRoot := filepath.Join(physicalRoot, "case")
		if err := os.Mkdir(caseRoot, 0o755); err != nil {
			t.Fatalf("create case %d: %v", attempt, err)
		}
		if err := os.Mkdir(filepath.Join(caseRoot, "source"), 0o755); err != nil {
			t.Fatalf("create source %d: %v", attempt, err)
		}
		if err := os.WriteFile(filepath.Join(caseRoot, "source", "safe.txt"), []byte("safe"), 0o600); err != nil {
			t.Fatalf("write source %d: %v", attempt, err)
		}
		if err := os.Mkdir(filepath.Join(caseRoot, "victim"), 0o755); err != nil {
			t.Fatalf("create victim %d: %v", attempt, err)
		}
		protectedPath := filepath.Join(caseRoot, "victim", "protected.txt")
		if err := os.WriteFile(protectedPath, []byte("protected"), 0o600); err != nil {
			t.Fatalf("write protected file %d: %v", attempt, err)
		}
		if err := os.Symlink("victim", filepath.Join(caseRoot, "swap")); err != nil {
			t.Fatalf("create swap symlink %d: %v", attempt, err)
		}
		parent, err := os.Open(caseRoot)
		if err != nil {
			t.Fatalf("open case descriptor %d: %v", attempt, err)
		}

		exchange := startFixedAssignmentNameExchange(t, parent, "source", "swap", true)
		waitForFixedAssignmentExchanges(t, exchange.Count, 32)
		deleteErr := adapter.removeEntry(
			parent,
			"source",
			workspacefiles.LogicalPath("/workspace/case/source"),
			workspacefiles.EntryKindDirectory,
		)
		exchange.Stop(t)
		if closeErr := parent.Close(); closeErr != nil {
			t.Fatalf("close case descriptor %d: %v", attempt, closeErr)
		}
		if deleteErr != nil && !errors.Is(deleteErr, workspacefiles.ErrInvalidEntryKind) &&
			!errors.Is(deleteErr, workspacefiles.ErrEntryNotFound) {
			t.Fatalf("delete attempt %d error = %v", attempt, deleteErr)
		}
		if bytes, readErr := os.ReadFile(protectedPath); readErr != nil || string(bytes) != "protected" {
			t.Fatalf("delete attempt %d touched raced symlink target: %q, %v", attempt, bytes, readErr)
		}
		if !fixedAssignmentTestSymlinkExists(filepath.Join(caseRoot, "source")) &&
			!fixedAssignmentTestSymlinkExists(filepath.Join(caseRoot, "swap")) {
			t.Fatalf("delete attempt %d removed the raced symlink entry", attempt)
		}
		if err := os.RemoveAll(caseRoot); err != nil {
			t.Fatalf("remove case %d: %v", attempt, err)
		}
	}
}

type fixedAssignmentNameExchange struct {
	Count     *atomic.Uint64
	stop      chan struct{}
	done      chan error
	stopOnce  sync.Once
	allowGone bool
}

func startFixedAssignmentNameExchange(
	t *testing.T,
	parent *os.File,
	left string,
	right string,
	allowGone bool,
) *fixedAssignmentNameExchange {
	t.Helper()
	exchange := &fixedAssignmentNameExchange{
		Count:     &atomic.Uint64{},
		stop:      make(chan struct{}),
		done:      make(chan error, 1),
		allowGone: allowGone,
	}
	go func() {
		for {
			select {
			case <-exchange.stop:
				exchange.done <- nil
				return
			default:
			}
			err := unix.Renameat2(
				int(parent.Fd()),
				left,
				int(parent.Fd()),
				right,
				unix.RENAME_EXCHANGE,
			)
			if err == nil {
				exchange.Count.Add(1)
				continue
			}
			if errors.Is(err, unix.EINTR) {
				continue
			}
			if exchange.allowGone && errors.Is(err, unix.ENOENT) {
				exchange.done <- nil
				return
			}
			exchange.done <- err
			return
		}
	}()
	return exchange
}

func (e *fixedAssignmentNameExchange) Stop(t *testing.T) {
	t.Helper()
	e.stopOnce.Do(func() { close(e.stop) })
	if err := <-e.done; err != nil {
		t.Fatalf("exchange entries: %v", err)
	}
}

func waitForFixedAssignmentExchanges(t *testing.T, count *atomic.Uint64, minimum uint64) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for count.Load() < minimum {
		if time.Now().After(deadline) {
			t.Fatalf("name exchange count = %d, want at least %d", count.Load(), minimum)
		}
		runtime.Gosched()
	}
}

func fixedAssignmentTestSymlinkExists(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode()&os.ModeSymlink != 0
}
