package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func TestNewFixedAssignmentFilesAdapterValidatesAndBindsRoot(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	validRoot := fixedAssignmentFilesRootForTest(physicalRoot)
	rootLink := filepath.Join(t.TempDir(), "workspace-link")
	if err := os.Symlink(validRoot.PhysicalRoot, rootLink); err != nil {
		t.Skipf("create root symlink: %v", err)
	}
	for _, test := range []struct {
		name string
		root workspacefiles.WorkspaceRoot
	}{
		{name: "empty"},
		{name: "missing workspace", root: workspacefiles.WorkspaceRoot{LogicalRoot: "/workspace", PhysicalRoot: physicalRoot}},
		{name: "filesystem logical root", root: workspacefiles.WorkspaceRoot{WorkspaceID: "assignment-1", LogicalRoot: "/", PhysicalRoot: physicalRoot}},
		{name: "noncanonical logical root", root: workspacefiles.WorkspaceRoot{WorkspaceID: "assignment-1", LogicalRoot: "/workspace/./repo", PhysicalRoot: physicalRoot}},
		{name: "missing physical root", root: workspacefiles.WorkspaceRoot{WorkspaceID: "assignment-1", LogicalRoot: "/workspace"}},
		{name: "nonexistent physical root", root: workspacefiles.WorkspaceRoot{WorkspaceID: "assignment-1", LogicalRoot: "/workspace", PhysicalRoot: filepath.Join(physicalRoot, "missing")}},
		{name: "symlink physical root", root: workspacefiles.WorkspaceRoot{WorkspaceID: "assignment-1", LogicalRoot: "/workspace", PhysicalRoot: rootLink}},
	} {
		t.Run(test.name, func(t *testing.T) {
			adapter, err := NewFixedAssignmentFilesAdapter(test.root)
			if adapter != nil || !errors.Is(err, ErrFixedAssignmentFileRootInvalid) {
				t.Fatalf("NewFixedAssignmentFilesAdapter() = %#v, %v", adapter, err)
			}
		})
	}

	adapter, err := NewFixedAssignmentFilesAdapter(validRoot)
	if err != nil {
		t.Fatalf("NewFixedAssignmentFilesAdapter(valid) error = %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close() })
	rootFile, err := adapter.root.Open(".")
	if err != nil {
		t.Fatalf("open rooted descriptor: %v", err)
	}
	rootInfo, rootInfoErr := rootFile.Stat()
	kernelInfo, kernelInfoErr := adapter.kernelRoot.Stat()
	_ = rootFile.Close()
	if rootInfoErr != nil || kernelInfoErr != nil || !os.SameFile(rootInfo, kernelInfo) {
		t.Fatalf("root/kernel descriptors differ: root=%#v/%v kernel=%#v/%v", rootInfo, rootInfoErr, kernelInfo, kernelInfoErr)
	}
	mismatched := validRoot
	mismatched.WorkspaceID = "assignment-2"
	_, err = adapter.ListDirectory(context.Background(), mismatched, "/workspace", false)
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ListDirectory(mismatched root) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesAdapterSupportsRootedFileLifecycle(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	ctx := context.Background()

	if _, err := adapter.CreateDirectory(ctx, root, "/workspace/src"); err != nil {
		t.Fatalf("CreateDirectory(src) error = %v", err)
	}
	if _, err := adapter.CreateDirectory(ctx, root, "/workspace/archive"); err != nil {
		t.Fatalf("CreateDirectory(archive) error = %v", err)
	}
	if _, err := adapter.CreateFile(ctx, root, "/workspace/src/main.go"); err != nil {
		t.Fatalf("CreateFile() error = %v", err)
	}
	if _, err := adapter.WriteTextFile(ctx, root, "/workspace/src/main.go", "package main\n"); err != nil {
		t.Fatalf("WriteTextFile() error = %v", err)
	}
	content, err := adapter.ReadFile(ctx, root, "/workspace/src/main.go", 1024)
	if err != nil || string(content.Bytes) != "package main\n" {
		t.Fatalf("ReadFile() = %q, %v", content.Bytes, err)
	}
	listing, err := adapter.ListDirectory(ctx, root, "/workspace/src", false)
	if err != nil || len(listing.Entries) != 1 || listing.Entries[0].Name != "main.go" {
		t.Fatalf("ListDirectory() = %#v, %v", listing, err)
	}
	copied, err := adapter.CopyEntry(ctx, root, "/workspace/src/main.go")
	if err != nil || copied.Path != "/workspace/src/main copy.go" {
		t.Fatalf("CopyEntry() = %#v, %v", copied, err)
	}
	renamed, err := adapter.RenameEntry(ctx, root, copied.Path, "copy.go")
	if err != nil || renamed.Path != "/workspace/src/copy.go" {
		t.Fatalf("RenameEntry() = %#v, %v", renamed, err)
	}
	moved, err := adapter.MoveEntry(ctx, root, renamed.Path, "/workspace/archive")
	if err != nil || moved.Path != "/workspace/archive/copy.go" {
		t.Fatalf("MoveEntry() = %#v, %v", moved, err)
	}
	search, err := adapter.Search(ctx, root, workspacefiles.SearchInput{
		Query:        "copy",
		IncludeKinds: []workspacefiles.EntryKind{workspacefiles.EntryKindFile},
		Limit:        20,
	})
	if err != nil || len(search.Entries) != 1 || search.Entries[0].Path != moved.Path {
		t.Fatalf("Search() = %#v, %v", search, err)
	}
	if err := adapter.DeleteEntry(ctx, root, "/workspace/src", workspacefiles.EntryKindDirectory); err != nil {
		t.Fatalf("DeleteEntry(src) error = %v", err)
	}
	if err := adapter.DeleteEntry(ctx, root, "/workspace/archive", workspacefiles.EntryKindDirectory); err != nil {
		t.Fatalf("DeleteEntry(archive) error = %v", err)
	}
	if _, err := os.Stat(filepath.Join(physicalRoot, "src")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted src stat error = %v, want not exist", err)
	}
}

func TestFixedAssignmentFilesAdapterPinsOriginalRootHandle(t *testing.T) {
	t.Parallel()

	parent := t.TempDir()
	physicalRoot := filepath.Join(parent, "workspace")
	if err := os.Mkdir(physicalRoot, 0o755); err != nil {
		t.Fatalf("create root: %v", err)
	}
	if err := os.WriteFile(filepath.Join(physicalRoot, "value.txt"), []byte("inside"), 0o600); err != nil {
		t.Fatalf("write inside: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	movedRoot := filepath.Join(parent, "workspace-original")
	if err := os.Rename(physicalRoot, movedRoot); err != nil {
		t.Fatalf("move root: %v", err)
	}
	replacement := t.TempDir()
	if err := os.WriteFile(filepath.Join(replacement, "value.txt"), []byte("outside"), 0o600); err != nil {
		t.Fatalf("write replacement: %v", err)
	}
	if err := os.Symlink(replacement, physicalRoot); err != nil {
		t.Skipf("replace root with symlink: %v", err)
	}

	content, err := adapter.ReadFile(context.Background(), root, "/workspace/value.txt", 1024)
	if err != nil {
		t.Fatalf("ReadFile() error = %v", err)
	}
	if got := string(content.Bytes); got != "inside" {
		t.Fatalf("ReadFile() = %q, want pinned inside content", got)
	}
}

func TestFixedAssignmentFilesAdapterRejectsEscapingSymlinkAndMountMismatch(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	outsideRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideRoot, "secret.txt"), []byte("outside-secret"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	if err := os.Symlink(filepath.Join(outsideRoot, "secret.txt"), filepath.Join(physicalRoot, "escape")); err != nil {
		t.Skipf("create escape symlink: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	content, err := adapter.ReadFile(context.Background(), root, "/workspace/escape", 1024)
	if err == nil || string(content.Bytes) == "outside-secret" {
		t.Fatalf("ReadFile(escape) = %q, %v; outside content must never be returned", content.Bytes, err)
	}

	if err := os.WriteFile(filepath.Join(physicalRoot, "inside.txt"), []byte("inside"), 0o600); err != nil {
		t.Fatalf("write inside: %v", err)
	}
	adapter.mountIdentity++
	_, err = adapter.ReadFile(context.Background(), root, "/workspace/inside.txt", 1024)
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(mount mismatch) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesAdapterAllowsRelativeSymlinkOnlyWithinPinnedRoot(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(physicalRoot, "target.txt"), []byte("inside"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	if err := os.Symlink("target.txt", filepath.Join(physicalRoot, "link.txt")); err != nil {
		t.Skipf("create relative symlink: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	content, err := adapter.ReadFile(context.Background(), root, "/workspace/link.txt", 1024)
	if err != nil || string(content.Bytes) != "inside" {
		t.Fatalf("ReadFile(relative symlink) = %q, %v", content.Bytes, err)
	}
	if _, err := adapter.WriteTextFile(context.Background(), root, "/workspace/link.txt", "updated"); err != nil {
		t.Fatalf("WriteTextFile(relative symlink) error = %v", err)
	}
	bytes, err := os.ReadFile(filepath.Join(physicalRoot, "target.txt"))
	if err != nil || string(bytes) != "updated" {
		t.Fatalf("relative symlink target = %q, %v", bytes, err)
	}
}

func TestFixedAssignmentFilesAdapterCopyRejectsDescendantSymlink(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(physicalRoot, "source"), 0o755); err != nil {
		t.Fatalf("create source: %v", err)
	}
	if err := os.WriteFile(filepath.Join(physicalRoot, "source", "file.txt"), []byte("safe"), 0o600); err != nil {
		t.Fatalf("write source: %v", err)
	}
	if err := os.Symlink("file.txt", filepath.Join(physicalRoot, "source", "alias.txt")); err != nil {
		t.Skipf("create source symlink: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	_, err := adapter.CopyEntry(context.Background(), root, "/workspace/source")
	if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
		t.Fatalf("CopyEntry() error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
	}
	partialRoot := filepath.Join(physicalRoot, "source copy")
	if info, statErr := os.Stat(partialRoot); statErr != nil || !info.IsDir() {
		t.Fatalf("bounded partial copy directory = %#v, %v", info, statErr)
	}
	if _, statErr := os.Lstat(filepath.Join(partialRoot, "alias.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("partial copy symlink stat error = %v, want not exist", statErr)
	}
}

func TestFixedAssignmentFilesAdapterCopyAndDeleteRejectFinalSymlink(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	victim := filepath.Join(physicalRoot, "victim")
	if err := os.Mkdir(victim, 0o755); err != nil {
		t.Fatalf("create victim: %v", err)
	}
	protectedPath := filepath.Join(victim, "protected.txt")
	if err := os.WriteFile(protectedPath, []byte("protected"), 0o600); err != nil {
		t.Fatalf("write protected file: %v", err)
	}
	linkPath := filepath.Join(physicalRoot, "source")
	if err := os.Symlink("victim", linkPath); err != nil {
		t.Skipf("create source symlink: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)

	if _, err := adapter.CopyEntry(context.Background(), root, "/workspace/source"); !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
		t.Fatalf("CopyEntry(final symlink) error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
	}
	if err := adapter.DeleteEntry(
		context.Background(),
		root,
		"/workspace/source",
		workspacefiles.EntryKindDirectory,
	); !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
		t.Fatalf("DeleteEntry(final symlink) error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
	}
	if bytes, err := os.ReadFile(protectedPath); err != nil || string(bytes) != "protected" {
		t.Fatalf("protected symlink target = %q, %v", bytes, err)
	}
	if info, err := os.Lstat(linkPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("source symlink after rejected operations = %#v, %v", info, err)
	}
}

func TestFixedAssignmentFilesAdapterCopyDoesNotCleanUpUnownedTarget(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(physicalRoot, "source.txt"), []byte("source"), 0o600); err != nil {
		t.Fatalf("write source: %v", err)
	}
	if err := os.WriteFile(filepath.Join(physicalRoot, "target.txt"), []byte("owned-by-other-operation"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	adapter := mustFixedAssignmentFilesAdapterForTest(t, root)
	parent, err := adapter.openDirectory(root, "/workspace")
	if err != nil {
		t.Fatalf("openDirectory() error = %v", err)
	}
	defer parent.Close()
	parentFile, err := parent.Open(".")
	if err != nil {
		t.Fatalf("open parent descriptor: %v", err)
	}
	defer parentFile.Close()

	created, err := adapter.copyEntryWithinRoot(
		context.Background(),
		parentFile,
		"source.txt",
		parentFile,
		"target.txt",
		"/workspace/source.txt",
	)
	if created || !errors.Is(err, workspacefiles.ErrEntryAlreadyExists) {
		t.Fatalf("copyEntryWithinRoot() = created %v, error %v", created, err)
	}
	bytes, err := os.ReadFile(filepath.Join(physicalRoot, "target.txt"))
	if err != nil || string(bytes) != "owned-by-other-operation" {
		t.Fatalf("target after failed copy = %q, %v", bytes, err)
	}
}

func fixedAssignmentFilesRootForTest(physicalRoot string) workspacefiles.WorkspaceRoot {
	canonicalRoot, err := filepath.EvalSymlinks(physicalRoot)
	if err == nil {
		physicalRoot = filepath.Clean(canonicalRoot)
	}
	return workspacefiles.WorkspaceRoot{
		WorkspaceID:  "assignment-1",
		LogicalRoot:  "/workspace",
		PhysicalRoot: physicalRoot,
	}
}

func mustFixedAssignmentFilesAdapterForTest(
	t *testing.T,
	root workspacefiles.WorkspaceRoot,
) *FixedAssignmentFilesAdapter {
	t.Helper()
	adapter, err := NewFixedAssignmentFilesAdapter(root)
	if err != nil {
		t.Fatalf("NewFixedAssignmentFilesAdapter() error = %v", err)
	}
	t.Cleanup(func() {
		if err := adapter.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
			t.Errorf("Close() error = %v", err)
		}
	})
	return adapter
}
