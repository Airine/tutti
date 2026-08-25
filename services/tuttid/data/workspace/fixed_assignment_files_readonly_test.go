package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func TestFixedAssignmentFilesRouterReadsApprovedRootAndRejectsMutations(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	datasetPhysicalRoot := t.TempDir()
	shadowDatasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "base.txt"), []byte("base"), 0o600); err != nil {
		t.Fatalf("write base file: %v", err)
	}
	if err := os.Mkdir(filepath.Join(datasetPhysicalRoot, "nested"), 0o755); err != nil {
		t.Fatalf("create dataset directory: %v", err)
	}
	datasetPath := filepath.Join(datasetPhysicalRoot, "dataset.txt")
	if err := os.WriteFile(datasetPath, []byte("immutable dataset"), 0o600); err != nil {
		t.Fatalf("write dataset file: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	datasetRoot := fixedAssignmentReadOnlyRootForTest(datasetPhysicalRoot, "/workspace/input")
	shadowDatasetRoot := fixedAssignmentReadOnlyRootForTest(
		shadowDatasetPhysicalRoot,
		"/workspace/source copy",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot, shadowDatasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	content, err := router.ReadFile(
		context.Background(),
		datasetRoot,
		"/workspace/input/dataset.txt",
		1024,
	)
	if err != nil || string(content.Bytes) != "immutable dataset" {
		t.Fatalf("ReadFile(dataset) = %q, %v", content.Bytes, err)
	}
	listing, err := router.ListDirectory(
		context.Background(),
		datasetRoot,
		"/workspace/input",
		false,
	)
	if err != nil || listing.DirectoryPath != "/workspace/input" || len(listing.Entries) != 2 {
		t.Fatalf("ListDirectory(dataset) = %#v, %v", listing, err)
	}
	search, err := router.Search(context.Background(), datasetRoot, workspacefiles.SearchInput{
		Query:  "dataset",
		Within: "/workspace/input",
		Limit:  20,
	})
	if err != nil || len(search.Entries) != 1 || search.Entries[0].Path != "/workspace/input/dataset.txt" {
		t.Fatalf("Search(dataset) = %#v, %v", search, err)
	}

	assertReadOnlyMutation := func(name string, mutate func() error) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			t.Helper()
			if err := mutate(); !errors.Is(err, workspacefiles.ErrReadOnlyPath) {
				t.Fatalf("mutation error = %v, want %v", err, workspacefiles.ErrReadOnlyPath)
			}
		})
	}
	assertReadOnlyMutation("create file", func() error {
		_, err := router.CreateFile(context.Background(), baseRoot, "/workspace/input/new.txt")
		return err
	})
	assertReadOnlyMutation("write file", func() error {
		_, err := router.WriteTextFile(
			context.Background(),
			baseRoot,
			"/workspace/input/dataset.txt",
			"changed",
		)
		return err
	})
	assertReadOnlyMutation("create directory", func() error {
		_, err := router.CreateDirectory(context.Background(), baseRoot, "/workspace/input/new-dir")
		return err
	})
	assertReadOnlyMutation("delete", func() error {
		return router.DeleteEntry(
			context.Background(),
			baseRoot,
			"/workspace/input/dataset.txt",
			workspacefiles.EntryKindFile,
		)
	})
	assertReadOnlyMutation("delete logical ancestor", func() error {
		return router.DeleteEntry(
			context.Background(),
			baseRoot,
			"/workspace",
			workspacefiles.EntryKindDirectory,
		)
	})
	assertReadOnlyMutation("move source", func() error {
		_, err := router.MoveEntry(
			context.Background(),
			baseRoot,
			"/workspace/input/dataset.txt",
			"/workspace",
		)
		return err
	})
	assertReadOnlyMutation("move target", func() error {
		_, err := router.MoveEntry(
			context.Background(),
			baseRoot,
			"/workspace/base.txt",
			"/workspace/input",
		)
		return err
	})
	assertReadOnlyMutation("move derived target", func() error {
		_, err := router.MoveEntry(
			context.Background(),
			baseRoot,
			"/workspace/staging/input",
			"/workspace",
		)
		return err
	})
	assertReadOnlyMutation("rename derived target", func() error {
		_, err := router.RenameEntry(
			context.Background(),
			baseRoot,
			"/workspace/staging",
			"input",
		)
		return err
	})
	assertReadOnlyMutation("copy derived target", func() error {
		_, err := router.CopyEntry(
			context.Background(),
			baseRoot,
			"/workspace/source",
		)
		return err
	})
	assertReadOnlyMutation("rename", func() error {
		_, err := router.RenameEntry(
			context.Background(),
			baseRoot,
			"/workspace/input/dataset.txt",
			"renamed.txt",
		)
		return err
	})
	assertReadOnlyMutation("copy", func() error {
		_, err := router.CopyEntry(
			context.Background(),
			baseRoot,
			"/workspace/input/dataset.txt",
		)
		return err
	})
	assertReadOnlyMutation("upload", func() error {
		_, err := router.UploadFiles(
			context.Background(),
			baseRoot,
			"/workspace/input",
			[]string{"/tmp/source"},
			false,
		)
		return err
	})
	assertReadOnlyMutation("preflight upload", func() error {
		_, err := router.PreflightUploadFiles(
			context.Background(),
			baseRoot,
			"/workspace/input",
			[]string{"/tmp/source"},
		)
		return err
	})

	bytes, err := os.ReadFile(datasetPath)
	if err != nil || string(bytes) != "immutable dataset" {
		t.Fatalf("dataset after rejected mutations = %q, %v", bytes, err)
	}
	bytes, err = os.ReadFile(filepath.Join(basePhysicalRoot, "base.txt"))
	if err != nil || string(bytes) != "base" {
		t.Fatalf("base source after rejected move = %q, %v", bytes, err)
	}
}

func TestFixedAssignmentFilesRouterKeepsApprovedRootConfined(t *testing.T) {
	t.Parallel()

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	datasetPhysicalRoot := t.TempDir()
	outsideRoot := t.TempDir()
	outsidePath := filepath.Join(outsideRoot, "secret.txt")
	if err := os.WriteFile(outsidePath, []byte("secret"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	if err := os.Symlink(outsidePath, filepath.Join(datasetPhysicalRoot, "escape")); err != nil {
		t.Skipf("create escaping dataset symlink: %v", err)
	}
	datasetRoot := fixedAssignmentReadOnlyRootForTest(datasetPhysicalRoot, "/workspace/input")
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	if content, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/input/escape",
		1024,
	); err == nil || string(content.Bytes) == "secret" {
		t.Fatalf("ReadFile(dataset escape) = %q, %v; outside content must not be returned", content.Bytes, err)
	}
	for _, path := range []workspacefiles.LogicalPath{
		"/workspace/input/../../outside",
		"/etc/passwd",
	} {
		if _, err := router.ReadFile(context.Background(), baseRoot, path, 1024); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
			t.Fatalf("ReadFile(%q) error = %v, want %v", path, err, workspacefiles.ErrPathEscapesRoot)
		}
	}

	foreignRoot := baseRoot
	foreignRoot.WorkspaceID = "assignment-foreign"
	if _, err := router.ReadFile(
		context.Background(),
		foreignRoot,
		"/workspace/input/missing",
		1024,
	); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(foreign root) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
	if _, err := router.ReadFile(
		context.Background(),
		datasetRoot,
		"/workspace/base.txt",
		1024,
	); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(path outside selected dataset root) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
	forgedDatasetRoot := datasetRoot
	forgedDatasetRoot.PhysicalRoot = outsideRoot
	if _, err := router.ReadFile(
		context.Background(),
		forgedDatasetRoot,
		"/workspace/input/missing",
		1024,
	); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ReadFile(forged dataset root) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFilesRouterRejectsInvalidApprovedRoots(t *testing.T) {
	t.Parallel()

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	firstPhysicalRoot := t.TempDir()
	secondPhysicalRoot := t.TempDir()
	rootLink := filepath.Join(t.TempDir(), "dataset-link")
	if err := os.Symlink(firstPhysicalRoot, rootLink); err != nil {
		t.Skipf("create dataset root symlink: %v", err)
	}

	tests := []struct {
		name  string
		roots []workspacefiles.WorkspaceRoot
	}{
		{
			name: "foreign assignment",
			roots: []workspacefiles.WorkspaceRoot{{
				WorkspaceID: "assignment-foreign", LogicalRoot: "/workspace/input", PhysicalRoot: firstPhysicalRoot,
			}},
		},
		{
			name: "outside logical root",
			roots: []workspacefiles.WorkspaceRoot{{
				WorkspaceID: "assignment-1", LogicalRoot: "/input", PhysicalRoot: firstPhysicalRoot,
			}},
		},
		{
			name: "noncanonical logical root",
			roots: []workspacefiles.WorkspaceRoot{{
				WorkspaceID: "assignment-1", LogicalRoot: "/workspace/./input", PhysicalRoot: firstPhysicalRoot,
			}},
		},
		{
			name: "overlapping logical roots",
			roots: []workspacefiles.WorkspaceRoot{
				fixedAssignmentReadOnlyRootForTest(firstPhysicalRoot, "/workspace/input"),
				fixedAssignmentReadOnlyRootForTest(secondPhysicalRoot, "/workspace/input/nested"),
			},
		},
		{
			name: "duplicate physical root",
			roots: []workspacefiles.WorkspaceRoot{
				fixedAssignmentReadOnlyRootForTest(firstPhysicalRoot, "/workspace/input-a"),
				fixedAssignmentReadOnlyRootForTest(firstPhysicalRoot, "/workspace/input-b"),
			},
		},
		{
			name: "noncanonical physical root",
			roots: []workspacefiles.WorkspaceRoot{{
				WorkspaceID: "assignment-1", LogicalRoot: "/workspace/input", PhysicalRoot: rootLink,
			}},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
				baseRoot,
				test.roots,
				false,
			)
			if router != nil || !errors.Is(err, ErrFixedAssignmentFileRootInvalid) {
				t.Fatalf("constructor = %#v, %v; want %v", router, err, ErrFixedAssignmentFileRootInvalid)
			}
		})
	}
}

func TestFixedAssignmentFilesRouterCloseReleasesEveryBoundRoot(t *testing.T) {
	t.Parallel()

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	datasetRoot := fixedAssignmentReadOnlyRootForTest(t.TempDir(), "/workspace/input")
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	if err := router.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	if err := router.Close(); err != nil {
		t.Fatalf("second Close() error = %v", err)
	}
	if _, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/input/missing",
		1024,
	); !errors.Is(err, ErrFixedAssignmentFileRootInvalid) {
		t.Fatalf("ReadFile() after close error = %v, want %v", err, ErrFixedAssignmentFileRootInvalid)
	}
}

func fixedAssignmentReadOnlyRootForTest(
	physicalRoot string,
	logicalRoot string,
) workspacefiles.WorkspaceRoot {
	root := fixedAssignmentFilesRootForTest(physicalRoot)
	root.LogicalRoot = logicalRoot
	return root
}
