package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func TestFixedAssignmentWorkspaceResolverDefaultsAndCanonicalizesRoot(t *testing.T) {
	t.Parallel()

	parent := t.TempDir()
	physicalRoot := filepath.Join(parent, "physical-workspace")
	if err := os.Mkdir(physicalRoot, 0o755); err != nil {
		t.Fatalf("create physical root: %v", err)
	}
	rootLink := filepath.Join(parent, "workspace-link")
	if err := os.Symlink(physicalRoot, rootLink); err != nil {
		t.Skipf("create workspace root symlink: %v", err)
	}

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: " assignment-1 ",
		PhysicalRoot: rootLink,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	root, err := resolver.ResolveWorkspaceRoot(context.Background(), " assignment-1 ")
	if err != nil {
		t.Fatalf("ResolveWorkspaceRoot() error = %v", err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(physicalRoot)
	if err != nil {
		t.Fatalf("canonicalize expected root: %v", err)
	}
	if root.WorkspaceID != "assignment-1" {
		t.Fatalf("workspace id = %q, want assignment-1", root.WorkspaceID)
	}
	if root.LogicalRoot != DefaultAssignmentWorkspaceLogicalRoot {
		t.Fatalf("logical root = %q, want %q", root.LogicalRoot, DefaultAssignmentWorkspaceLogicalRoot)
	}
	if root.PhysicalRoot != filepath.Clean(canonicalRoot) {
		t.Fatalf("physical root = %q, want canonical %q", root.PhysicalRoot, canonicalRoot)
	}

	_, err = resolver.ResolveWorkspaceRoot(context.Background(), "assignment-2")
	if !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("mismatched workspace error = %v, want %v", err, ErrAssignmentWorkspaceIDMismatch)
	}
}

func TestFixedAssignmentWorkspacePolicyValidatesResolvedRootIdentity(t *testing.T) {
	t.Parallel()

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-a",
		PhysicalRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	root, err := resolver.ResolveWorkspaceRoot(context.Background(), "assignment-a")
	if err != nil {
		t.Fatalf("ResolveWorkspaceRoot() error = %v", err)
	}
	otherPhysicalRoot, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("canonicalize other physical root: %v", err)
	}

	tests := []struct {
		name                 string
		requestedWorkspaceID string
		root                 workspacefiles.WorkspaceRoot
		wantErr              error
	}{
		{
			name:                 "exact root",
			requestedWorkspaceID: "assignment-a",
			root:                 root,
		},
		{
			name:                 "foreign requested workspace",
			requestedWorkspaceID: "assignment-b",
			root:                 root,
			wantErr:              ErrAssignmentWorkspaceIDMismatch,
		},
		{
			name:                 "different root workspace",
			requestedWorkspaceID: "assignment-a",
			root: func() workspacefiles.WorkspaceRoot {
				mismatched := root
				mismatched.WorkspaceID = "assignment-b"
				return mismatched
			}(),
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name:                 "different logical root",
			requestedWorkspaceID: "assignment-a",
			root: func() workspacefiles.WorkspaceRoot {
				mismatched := root
				mismatched.LogicalRoot = "/other"
				return mismatched
			}(),
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name:                 "different physical root",
			requestedWorkspaceID: "assignment-a",
			root: func() workspacefiles.WorkspaceRoot {
				mismatched := root
				mismatched.PhysicalRoot = otherPhysicalRoot
				return mismatched
			}(),
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := resolver.ValidateFixedAssignmentWorkspaceRoot(
				context.Background(),
				tt.requestedWorkspaceID,
				tt.root,
			)
			if tt.wantErr == nil && err != nil {
				t.Fatalf("ValidateFixedAssignmentWorkspaceRoot() error = %v", err)
			}
			if tt.wantErr != nil && !errors.Is(err, tt.wantErr) {
				t.Fatalf("ValidateFixedAssignmentWorkspaceRoot() error = %v, want %v", err, tt.wantErr)
			}
		})
	}
}

func TestFixedAssignmentWorkspaceResolverCanonicalizesApprovedReadOnlyRoots(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	datasetPhysicalRoot := t.TempDir()
	datasetLink := filepath.Join(t.TempDir(), "dataset-link")
	if err := os.Symlink(datasetPhysicalRoot, datasetLink); err != nil {
		t.Skipf("create dataset root symlink: %v", err)
	}
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
		ApprovedReadOnlyRoots: []FixedAssignmentReadOnlyRootConfig{{
			LogicalRoot:  "/workspace/input",
			PhysicalRoot: datasetLink,
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	roots := resolver.ApprovedReadOnlyRoots()
	canonicalDatasetRoot, err := filepath.EvalSymlinks(datasetPhysicalRoot)
	if err != nil {
		t.Fatalf("canonicalize dataset root: %v", err)
	}
	if len(roots) != 1 || roots[0].WorkspaceID != "assignment-1" ||
		roots[0].LogicalRoot != "/workspace/input" ||
		roots[0].PhysicalRoot != canonicalDatasetRoot {
		t.Fatalf("approved read-only roots = %#v", roots)
	}
	wantDatasetRoot := roots[0]
	roots[0].LogicalRoot = "/forged"
	if got := resolver.ApprovedReadOnlyRoots(); len(got) != 1 || got[0].LogicalRoot != "/workspace/input" {
		t.Fatalf("resolver exposed mutable approved roots: %#v", got)
	}
	resolvedDatasetRoot, err := resolver.ResolveWorkspaceRootForPath(
		context.Background(),
		"assignment-1",
		"/workspace/input/file.txt",
	)
	if err != nil || resolvedDatasetRoot != wantDatasetRoot {
		t.Fatalf("ResolveWorkspaceRootForPath(dataset) = %#v, %v; want %#v", resolvedDatasetRoot, err, wantDatasetRoot)
	}
}

func TestFixedAssignmentWorkspaceResolverRejectsInvalidApprovedReadOnlyRoots(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	firstDatasetRoot := t.TempDir()
	secondDatasetRoot := t.TempDir()
	fileRoot := filepath.Join(t.TempDir(), "dataset.txt")
	if err := os.WriteFile(fileRoot, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write dataset file root: %v", err)
	}
	tests := []struct {
		name  string
		roots []FixedAssignmentReadOnlyRootConfig
	}{
		{name: "missing logical", roots: []FixedAssignmentReadOnlyRootConfig{{PhysicalRoot: firstDatasetRoot}}},
		{name: "workspace logical root", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace", PhysicalRoot: firstDatasetRoot}}},
		{name: "outside workspace", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/dataset", PhysicalRoot: firstDatasetRoot}}},
		{name: "relative logical", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "input", PhysicalRoot: firstDatasetRoot}}},
		{name: "logical traversal", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace/../input", PhysicalRoot: firstDatasetRoot}}},
		{name: "noncanonical logical", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace/./input", PhysicalRoot: firstDatasetRoot}}},
		{
			name: "overlapping logical roots",
			roots: []FixedAssignmentReadOnlyRootConfig{
				{LogicalRoot: "/workspace/input", PhysicalRoot: firstDatasetRoot},
				{LogicalRoot: "/workspace/input/nested", PhysicalRoot: secondDatasetRoot},
			},
		},
		{
			name: "duplicate canonical physical roots",
			roots: []FixedAssignmentReadOnlyRootConfig{
				{LogicalRoot: "/workspace/input-a", PhysicalRoot: firstDatasetRoot},
				{LogicalRoot: "/workspace/input-b", PhysicalRoot: firstDatasetRoot},
			},
		},
		{name: "missing physical", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace/input"}}},
		{name: "physical file", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace/input", PhysicalRoot: fileRoot}}},
		{name: "workspace physical root", roots: []FixedAssignmentReadOnlyRootConfig{{LogicalRoot: "/workspace/input", PhysicalRoot: physicalRoot}}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
				AssignmentID:          "assignment-1",
				PhysicalRoot:          physicalRoot,
				ApprovedReadOnlyRoots: test.roots,
			})
			if !errors.Is(err, ErrAssignmentReadOnlyRootInvalid) {
				t.Fatalf("constructor error = %v, want %v", err, ErrAssignmentReadOnlyRootInvalid)
			}
		})
	}
}

func TestFixedAssignmentWorkspaceResolverRejectsApprovedRootSymlinkEscape(t *testing.T) {
	t.Parallel()

	datasetPhysicalRoot := t.TempDir()
	outsideRoot := t.TempDir()
	if err := os.Symlink(outsideRoot, filepath.Join(datasetPhysicalRoot, "escape")); err != nil {
		t.Skipf("create dataset escape symlink: %v", err)
	}
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: t.TempDir(),
		ApprovedReadOnlyRoots: []FixedAssignmentReadOnlyRootConfig{{
			LogicalRoot:  "/workspace/input",
			PhysicalRoot: datasetPhysicalRoot,
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	_, err = resolver.ResolveWorkspaceRootForPath(
		context.Background(),
		"assignment-1",
		"/workspace/input/escape/secret.txt",
	)
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ResolveWorkspaceRootForPath(dataset escape) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFileServiceRejectsApprovedReadOnlyRootMutations(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	datasetPhysicalRoot := t.TempDir()
	nestedDatasetPhysicalRoot := t.TempDir()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
		ApprovedReadOnlyRoots: []FixedAssignmentReadOnlyRootConfig{{
			LogicalRoot:  "/workspace/input",
			PhysicalRoot: datasetPhysicalRoot,
		}, {
			LogicalRoot:  "/workspace/data/input",
			PhysicalRoot: nestedDatasetPhysicalRoot,
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	service := newFixedAssignmentFileServiceForTest(
		t,
		&fileSearchDeadlineAdapter{},
		resolver,
		resolver,
	)

	assertReadOnly := func(name string, operation func() error) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			if err := operation(); !errors.Is(err, workspacefiles.ErrReadOnlyPath) {
				t.Fatalf("operation error = %v, want %v", err, workspacefiles.ErrReadOnlyPath)
			}
		})
	}
	assertReadOnly("create file", func() error {
		_, err := service.CreateFile(context.Background(), "assignment-1", "/workspace/input/new.txt")
		return err
	})
	assertReadOnly("write", func() error {
		_, err := service.WriteTextFile(context.Background(), "assignment-1", "/workspace/input/file.txt", "changed")
		return err
	})
	assertReadOnly("create directory", func() error {
		_, err := service.CreateDirectory(context.Background(), "assignment-1", "/workspace/input/new-dir")
		return err
	})
	assertReadOnly("delete", func() error {
		return service.DeleteEntry(
			context.Background(),
			"assignment-1",
			"/workspace/input/file.txt",
			workspacefiles.EntryKindFile,
		)
	})
	assertReadOnly("delete logical ancestor", func() error {
		return service.DeleteEntry(
			context.Background(),
			"assignment-1",
			"/workspace/data",
			workspacefiles.EntryKindDirectory,
		)
	})
	assertReadOnly("move source", func() error {
		_, err := service.MoveEntry(
			context.Background(),
			"assignment-1",
			"/workspace/input/file.txt",
			"/workspace",
		)
		return err
	})
	assertReadOnly("move target", func() error {
		_, err := service.MoveEntry(
			context.Background(),
			"assignment-1",
			"/workspace/file.txt",
			"/workspace/input",
		)
		return err
	})
	assertReadOnly("move derived target", func() error {
		_, err := service.MoveEntry(
			context.Background(),
			"assignment-1",
			"/workspace/staging/input",
			"/workspace",
		)
		return err
	})
	assertReadOnly("rename derived target", func() error {
		_, err := service.RenameEntry(
			context.Background(),
			"assignment-1",
			"/workspace/staging",
			"input",
		)
		return err
	})
	assertReadOnly("rename", func() error {
		_, err := service.RenameEntry(
			context.Background(),
			"assignment-1",
			"/workspace/input/file.txt",
			"renamed.txt",
		)
		return err
	})
	assertReadOnly("copy", func() error {
		_, err := service.CopyEntry(context.Background(), "assignment-1", "/workspace/input/file.txt")
		return err
	})
	assertReadOnly("upload", func() error {
		_, err := service.UploadFiles(context.Background(), "assignment-1", workspacefiles.UploadInput{
			TargetDirectoryPath: "/workspace/input",
			SourcePaths:         []string{"/tmp/source"},
		})
		return err
	})
	assertReadOnly("preflight upload", func() error {
		_, err := service.PreflightUploadFiles(
			context.Background(),
			"assignment-1",
			workspacefiles.PreflightUploadInput{
				TargetDirectoryPath: "/workspace/input",
				SourcePaths:         []string{"/tmp/source"},
			},
		)
		return err
	})

	if _, err := service.CreateFile(context.Background(), "assignment-foreign", "/workspace/input/new.txt"); !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("foreign mutation error = %v, want %v", err, ErrAssignmentWorkspaceIDMismatch)
	}
	if _, err := service.CreateFile(context.Background(), "assignment-1", "/etc/passwd"); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("absolute mutation error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
	if _, err := service.CreateFile(context.Background(), "assignment-1", "/workspace/input/../escape"); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("traversal mutation error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
}

func TestFixedAssignmentFileServiceRoutesApprovedRootReadsListsAndSearch(t *testing.T) {
	t.Parallel()

	datasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetPhysicalRoot, "dataset.txt"), []byte("dataset"), 0o600); err != nil {
		t.Fatalf("write dataset file: %v", err)
	}
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: t.TempDir(),
		ApprovedReadOnlyRoots: []FixedAssignmentReadOnlyRootConfig{{
			LogicalRoot:  "/workspace/input",
			PhysicalRoot: datasetPhysicalRoot,
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	adapter := &fixedAssignmentReadRouteAdapter{
		fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{},
	}
	service := newFixedAssignmentFileServiceForTest(t, adapter, resolver, resolver)
	wantRoot := resolver.ApprovedReadOnlyRoots()[0]

	if _, err := service.ReadFile(
		context.Background(),
		"assignment-1",
		"input/dataset.txt",
		1024,
	); err != nil {
		t.Fatalf("ReadFile(dataset) error = %v", err)
	}
	if _, err := service.ListDirectory(
		context.Background(),
		"assignment-1",
		workspacefiles.DirectoryListInput{Path: "/workspace/input"},
	); err != nil {
		t.Fatalf("ListDirectory(dataset) error = %v", err)
	}
	if _, err := service.Search(context.Background(), "assignment-1", workspacefiles.SearchInput{
		Query:  "dataset",
		Within: "/workspace/input",
	}); err != nil {
		t.Fatalf("Search(dataset) error = %v", err)
	}
	if adapter.readRoot != wantRoot || adapter.readPath != "/workspace/input/dataset.txt" ||
		adapter.listRoot != wantRoot || adapter.listPath != "/workspace/input" ||
		adapter.searchRoot != wantRoot || adapter.input.Within != "/workspace/input" {
		t.Fatalf("approved read routes = %#v", adapter)
	}
}

func TestFixedAssignmentWorkspaceResolverDisablesHostPathUploads(t *testing.T) {
	t.Parallel()

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	service := newFixedAssignmentFileServiceForTest(
		t,
		&fileSearchDeadlineAdapter{},
		resolver,
		resolver,
	)
	uploadInput := workspacefiles.UploadInput{
		SourcePaths:         []string{"/etc/passwd"},
		TargetDirectoryPath: "/workspace",
	}
	if _, err := service.UploadFiles(context.Background(), "assignment-1", uploadInput); !errors.Is(err, workspacefiles.ErrInvalidUploadSource) {
		t.Fatalf("UploadFiles() error = %v, want %v", err, workspacefiles.ErrInvalidUploadSource)
	}
	if _, err := service.PreflightUploadFiles(context.Background(), "assignment-1", workspacefiles.PreflightUploadInput{
		SourcePaths:         uploadInput.SourcePaths,
		TargetDirectoryPath: uploadInput.TargetDirectoryPath,
	}); !errors.Is(err, workspacefiles.ErrInvalidUploadSource) {
		t.Fatalf("PreflightUploadFiles() error = %v, want %v", err, workspacefiles.ErrInvalidUploadSource)
	}
}

func TestFixedAssignmentWorkspaceCopyDelegatesDescendantSymlinkRejectionToConfinedAdapter(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	sourceDirectory := filepath.Join(physicalRoot, "source")
	if err := os.Mkdir(sourceDirectory, 0o755); err != nil {
		t.Fatalf("create source directory: %v", err)
	}
	outsideRoot := t.TempDir()
	outsideFile := filepath.Join(outsideRoot, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("must not be copied"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(sourceDirectory, "leak.txt")); err != nil {
		t.Skipf("create descendant symlink: %v", err)
	}

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	root, err := resolver.ResolveWorkspaceRoot(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("ResolveWorkspaceRoot() error = %v", err)
	}
	adapter, err := workspacedata.NewFixedAssignmentFilesAdapter(root)
	if err != nil {
		t.Fatalf("NewFixedAssignmentFilesAdapter() error = %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close() })
	service := newFixedAssignmentFileServiceForTest(
		t,
		adapter,
		&fixedAssignmentWorkspaceResolverWrapper{resolver: resolver},
		resolver,
	)
	if _, err := service.CopyEntry(context.Background(), "assignment-1", "/workspace/source"); !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
		t.Fatalf("CopyEntry() error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
	}
	partialRoot := filepath.Join(physicalRoot, "source copy")
	if info, err := os.Stat(partialRoot); err != nil || !info.IsDir() {
		t.Fatalf("bounded partial copy directory = %#v, %v", info, err)
	}
	if _, err := os.Lstat(filepath.Join(partialRoot, "leak.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial copy symlink stat error = %v, want not exist", err)
	}
	if bytes, err := os.ReadFile(outsideFile); err != nil || string(bytes) != "must not be copied" {
		t.Fatalf("outside file after rejected copy = %q, %v", bytes, err)
	}
}

func TestFixedAssignmentWorkspaceCopyMapsMissingSource(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	service := newFixedAssignmentFileServiceForTest(
		t,
		workspacedata.LocalFilesAdapter{},
		resolver,
		resolver,
	)

	_, err = service.CopyEntry(context.Background(), "assignment-1", "/workspace/missing")
	if !errors.Is(err, workspacefiles.ErrEntryNotFound) {
		t.Fatalf("CopyEntry() error = %v, want %v", err, workspacefiles.ErrEntryNotFound)
	}
	if strings.Contains(err.Error(), physicalRoot) {
		t.Fatalf("CopyEntry() leaked physical root in %q", err.Error())
	}
}

func TestFixedAssignmentWorkspaceSanitizesAdapterPhysicalPathErrors(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	leakedError := &os.PathError{
		Op:   "open",
		Path: filepath.Join(physicalRoot, "private", "state.db"),
		Err:  os.ErrPermission,
	}
	service := newFixedAssignmentFileServiceForTest(
		t,
		&physicalPathErrorFileAdapter{
			fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{},
			err:                       leakedError,
		},
		resolver,
		resolver,
	)

	_, err = service.ListDirectory(context.Background(), "assignment-1", workspacefiles.DirectoryListInput{
		Path: "/workspace",
	})
	if !errors.Is(err, ErrAssignmentWorkspaceOperationFailed) {
		t.Fatalf("ListDirectory() error = %v, want %v", err, ErrAssignmentWorkspaceOperationFailed)
	}
	if strings.Contains(err.Error(), physicalRoot) || strings.Contains(err.Error(), "state.db") {
		t.Fatalf("ListDirectory() leaked a physical path in %q", err.Error())
	}
}

func TestFixedAssignmentWorkspacePolicySurvivesResolverWrapper(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	wrapper := &fixedAssignmentWorkspaceResolverWrapper{resolver: resolver}
	leakedError := &os.PathError{
		Op:   "open",
		Path: filepath.Join(physicalRoot, "private", "wrapped-state.db"),
		Err:  os.ErrPermission,
	}
	adapter := &physicalPathErrorFileAdapter{
		fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{},
		err:                       leakedError,
	}
	if _, err := NewFixedAssignmentFileService(adapter, wrapper, nil); !errors.Is(err, ErrAssignmentWorkspacePolicyRequired) {
		t.Fatalf("NewFixedAssignmentFileService() without policy error = %v, want %v", err, ErrAssignmentWorkspacePolicyRequired)
	}
	service := newFixedAssignmentFileServiceForTest(t, adapter, wrapper, resolver)

	_, err = service.ListDirectory(context.Background(), "assignment-1", workspacefiles.DirectoryListInput{
		Path: "/workspace",
	})
	if !errors.Is(err, ErrAssignmentWorkspaceOperationFailed) {
		t.Fatalf("wrapped ListDirectory() error = %v, want %v", err, ErrAssignmentWorkspaceOperationFailed)
	}
	if strings.Contains(err.Error(), physicalRoot) || strings.Contains(err.Error(), "wrapped-state.db") {
		t.Fatalf("wrapped ListDirectory() leaked a physical path in %q", err.Error())
	}
	if _, err := service.UploadFiles(context.Background(), "assignment-1", workspacefiles.UploadInput{
		SourcePaths:         []string{"/etc/passwd"},
		TargetDirectoryPath: "/workspace",
	}); !errors.Is(err, workspacefiles.ErrInvalidUploadSource) {
		t.Fatalf("wrapped UploadFiles() error = %v, want %v", err, workspacefiles.ErrInvalidUploadSource)
	}
}

func TestFixedAssignmentFileServiceRejectsMismatchedBaseRootBeforeAdapter(t *testing.T) {
	t.Parallel()

	policyResolver, policyRoot := newFixedAssignmentResolverAndRootForTest(t, "assignment-a")
	_, resolverRoot := newFixedAssignmentResolverAndRootForTest(t, "assignment-b")
	resolver := &fixedAssignmentWorkspaceResolverStub{
		baseRoot: resolverRoot,
		pathRoot: resolverRoot,
	}
	adapter := &fixedAssignmentRootValidationAdapter{fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{}}
	service := newFixedAssignmentFileServiceForTest(t, adapter, resolver, policyResolver)

	_, err := service.ListDirectory(context.Background(), policyRoot.WorkspaceID, workspacefiles.DirectoryListInput{
		Path: "/workspace",
	})
	if !errors.Is(err, ErrAssignmentWorkspaceRootInvalid) {
		t.Fatalf("ListDirectory() error = %v, want %v", err, ErrAssignmentWorkspaceRootInvalid)
	}
	_, err = service.ReadFile(context.Background(), policyRoot.WorkspaceID, "/workspace/file.txt", 1024)
	if !errors.Is(err, ErrAssignmentWorkspaceRootInvalid) {
		t.Fatalf("ReadFile() error = %v, want %v", err, ErrAssignmentWorkspaceRootInvalid)
	}
	if adapter.callCount != 0 {
		t.Fatalf("adapter call count = %d, want 0", adapter.callCount)
	}
}

func TestFixedAssignmentFileServiceRejectsPathAwareRootRedirectBeforeAdapter(t *testing.T) {
	t.Parallel()

	policyResolver, policyRoot := newFixedAssignmentResolverAndRootForTest(t, "assignment-a")
	_, redirectedRoot := newFixedAssignmentResolverAndRootForTest(t, "assignment-b")
	resolver := &fixedAssignmentWorkspaceResolverStub{
		baseRoot: policyRoot,
		pathRoot: redirectedRoot,
	}
	adapter := &fixedAssignmentRootValidationAdapter{fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{}}
	service := newFixedAssignmentFileServiceForTest(t, adapter, resolver, policyResolver)

	_, err := service.ListDirectory(context.Background(), "assignment-a", workspacefiles.DirectoryListInput{
		Path: "/workspace/src",
	})
	if !errors.Is(err, ErrAssignmentWorkspaceRootInvalid) {
		t.Fatalf("ListDirectory() error = %v, want %v", err, ErrAssignmentWorkspaceRootInvalid)
	}
	if adapter.callCount != 0 {
		t.Fatalf("adapter call count = %d, want 0", adapter.callCount)
	}
}

func TestFixedAssignmentFileServiceRejectsForeignRequestedWorkspaceWhenResolverIgnoresIt(t *testing.T) {
	t.Parallel()

	policyResolver, policyRoot := newFixedAssignmentResolverAndRootForTest(t, "assignment-a")
	resolver := &fixedAssignmentWorkspaceResolverStub{
		baseRoot: policyRoot,
		pathRoot: policyRoot,
	}
	adapter := &fixedAssignmentRootValidationAdapter{fileSearchDeadlineAdapter: &fileSearchDeadlineAdapter{}}
	service := newFixedAssignmentFileServiceForTest(t, adapter, resolver, policyResolver)

	_, err := service.ListDirectory(context.Background(), "assignment-foreign", workspacefiles.DirectoryListInput{
		Path: "/workspace",
	})
	if !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("ListDirectory() error = %v, want %v", err, ErrAssignmentWorkspaceIDMismatch)
	}
	if adapter.callCount != 0 {
		t.Fatalf("adapter call count = %d, want 0", adapter.callCount)
	}
}

func TestNewFixedAssignmentFileServiceValidatesDependencies(t *testing.T) {
	t.Parallel()

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	adapter := &fileSearchDeadlineAdapter{}
	var typedNilAdapter *fileSearchDeadlineAdapter
	var typedNilResolver *fixedAssignmentWorkspaceResolverWrapper
	var typedNilPolicy *FixedAssignmentWorkspaceResolver
	tests := []struct {
		name     string
		adapter  workspacefiles.FileAdapter
		resolver workspacefiles.WorkspaceResolver
		policy   FixedAssignmentWorkspacePolicy
		wantErr  error
	}{
		{
			name:     "missing adapter",
			resolver: resolver,
			policy:   resolver,
			wantErr:  workspacefiles.ErrAdapterNotConfigured,
		},
		{
			name:     "typed nil adapter",
			adapter:  typedNilAdapter,
			resolver: resolver,
			policy:   resolver,
			wantErr:  workspacefiles.ErrAdapterNotConfigured,
		},
		{
			name:    "missing resolver",
			adapter: adapter,
			policy:  resolver,
			wantErr: workspacefiles.ErrResolverNotConfigured,
		},
		{
			name:     "typed nil resolver",
			adapter:  adapter,
			resolver: typedNilResolver,
			policy:   resolver,
			wantErr:  workspacefiles.ErrResolverNotConfigured,
		},
		{
			name:     "missing independent policy",
			adapter:  adapter,
			resolver: resolver,
			wantErr:  ErrAssignmentWorkspacePolicyRequired,
		},
		{
			name:     "typed nil policy",
			adapter:  adapter,
			resolver: resolver,
			policy:   typedNilPolicy,
			wantErr:  ErrAssignmentWorkspacePolicyRequired,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := NewFixedAssignmentFileService(tt.adapter, tt.resolver, tt.policy)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("NewFixedAssignmentFileService() error = %v, want %v", err, tt.wantErr)
			}
		})
	}
}

func TestNewFixedAssignmentWorkspaceResolverRejectsInvalidConfiguration(t *testing.T) {
	t.Parallel()

	fileRoot := filepath.Join(t.TempDir(), "workspace.txt")
	if err := os.WriteFile(fileRoot, []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("write file root: %v", err)
	}
	volumeRoot := filesystemRootForPath(t.TempDir())
	if filepath.Dir(volumeRoot) != volumeRoot {
		t.Fatalf("filesystemRootForPath() = %q, want a filesystem or volume root", volumeRoot)
	}
	tests := []struct {
		name    string
		config  FixedAssignmentWorkspaceResolverConfig
		wantErr error
	}{
		{
			name:    "missing assignment",
			config:  FixedAssignmentWorkspaceResolverConfig{PhysicalRoot: t.TempDir()},
			wantErr: ErrAssignmentIDRequired,
		},
		{
			name:    "missing physical root",
			config:  FixedAssignmentWorkspaceResolverConfig{AssignmentID: "assignment-1"},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "nonexistent physical root",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: filepath.Join(t.TempDir(), "missing"),
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "physical root is a file",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: fileRoot,
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "physical root is filesystem or volume root",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: volumeRoot,
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "logical root is filesystem root",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: t.TempDir(),
				LogicalRoot:  "/",
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "logical root is relative",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: t.TempDir(),
				LogicalRoot:  "workspace",
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "logical root is noncanonical",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: t.TempDir(),
				LogicalRoot:  "/workspace/./repo",
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
		{
			name: "logical root contains parent traversal",
			config: FixedAssignmentWorkspaceResolverConfig{
				AssignmentID: "assignment-1",
				PhysicalRoot: t.TempDir(),
				LogicalRoot:  "/workspace/../other",
			},
			wantErr: ErrAssignmentWorkspaceRootInvalid,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := NewFixedAssignmentWorkspaceResolver(tt.config)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v, want %v", err, tt.wantErr)
			}
		})
	}
}

func TestFixedAssignmentWorkspaceResolverConfinesPaths(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	insideDirectory := filepath.Join(physicalRoot, "src")
	if err := os.Mkdir(insideDirectory, 0o755); err != nil {
		t.Fatalf("create inside directory: %v", err)
	}
	insideLink := filepath.Join(physicalRoot, "inside-link")
	if err := os.Symlink(insideDirectory, insideLink); err != nil {
		t.Skipf("create inside symlink: %v", err)
	}
	outsideRoot := t.TempDir()
	escapeLink := filepath.Join(physicalRoot, "escape-link")
	if err := os.Symlink(outsideRoot, escapeLink); err != nil {
		t.Skipf("create escaping symlink: %v", err)
	}

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}

	for _, path := range []string{
		"",
		"src",
		"src/new/file.txt",
		"/workspace/src",
		"/workspace/inside-link/new-file.txt",
	} {
		t.Run("accept "+path, func(t *testing.T) {
			root, err := resolver.ResolveWorkspaceRootForPath(context.Background(), "assignment-1", path)
			if err != nil {
				t.Fatalf("ResolveWorkspaceRootForPath(%q) error = %v", path, err)
			}
			if root.LogicalRoot != DefaultAssignmentWorkspaceLogicalRoot {
				t.Fatalf("logical root = %q", root.LogicalRoot)
			}
		})
	}

	for _, path := range []string{
		"../outside",
		"/etc",
		"/workspace/../outside",
		filepath.Join(physicalRoot, "src"),
		"/workspace/escape-link/secret.txt",
		"C:\\Windows\\System32",
		"\\\\server\\share",
	} {
		t.Run("reject "+path, func(t *testing.T) {
			_, err := resolver.ResolveWorkspaceRootForPath(context.Background(), "assignment-1", path)
			if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
				t.Fatalf("ResolveWorkspaceRootForPath(%q) error = %v, want %v", path, err, workspacefiles.ErrPathEscapesRoot)
			}
			if strings.Contains(err.Error(), physicalRoot) || strings.Contains(err.Error(), outsideRoot) {
				t.Fatalf("ResolveWorkspaceRootForPath(%q) leaked physical root in %q", path, err.Error())
			}
		})
	}
}

func TestFixedAssignmentWorkspaceResolverResolvesLogicalSessionCWD(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(physicalRoot, "src", "nested"), 0o755); err != nil {
		t.Fatalf("create source directory: %v", err)
	}
	insideLink := filepath.Join(physicalRoot, "inside-link")
	if err := os.Symlink(filepath.Join(physicalRoot, "src"), insideLink); err != nil {
		t.Skipf("create inside symlink: %v", err)
	}

	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}

	tests := []struct {
		name  string
		input string
		want  string
	}{
		{name: "empty uses logical root", want: "/workspace"},
		{name: "relative", input: "src", want: "/workspace/src"},
		{name: "normalizes separators", input: " ./src//nested/ ", want: "/workspace/src/nested"},
		{name: "normalizes logical absolute", input: "/workspace/src/./nested/", want: "/workspace/src/nested"},
		{name: "keeps confined symlink logical", input: "inside-link/nested", want: "/workspace/inside-link/nested"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := resolver.ResolveSessionCWD(context.Background(), "assignment-1", tt.input)
			if err != nil {
				t.Fatalf("ResolveSessionCWD(%q) error = %v", tt.input, err)
			}
			if got != tt.want {
				t.Fatalf("ResolveSessionCWD(%q) = %q, want %q", tt.input, got, tt.want)
			}
			if strings.Contains(got, physicalRoot) {
				t.Fatalf("ResolveSessionCWD(%q) returned physical root in %q", tt.input, got)
			}
		})
	}
}

func TestFixedAssignmentWorkspaceResolverRejectsUnsafeSessionCWD(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(physicalRoot, "src"), 0o755); err != nil {
		t.Fatalf("create source directory: %v", err)
	}
	outsideRoot := t.TempDir()
	if err := os.Symlink(outsideRoot, filepath.Join(physicalRoot, "escape-link")); err != nil {
		t.Skipf("create escaping symlink: %v", err)
	}
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}

	tests := []struct {
		name    string
		input   string
		wantErr error
	}{
		{name: "parent traversal", input: "../outside", wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "internal traversal", input: "src/../other", wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "logical absolute traversal", input: "/workspace/../outside", wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "foreign absolute", input: "/etc", wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "physical host absolute", input: filepath.Join(physicalRoot, "src"), wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "windows drive", input: `C:\Windows\System32`, wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "windows UNC", input: `\\server\share`, wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "escaping symlink", input: "/workspace/escape-link/secret.txt", wantErr: workspacefiles.ErrPathEscapesRoot},
		{name: "NUL byte", input: "src/\x00secret", wantErr: workspacefiles.ErrInvalidPath},
		{name: "Windows NUL device", input: "src/NUL.txt", wantErr: workspacefiles.ErrInvalidPath},
		{name: "Unix null device", input: "/dev/null", wantErr: workspacefiles.ErrInvalidPath},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := resolver.ResolveSessionCWD(context.Background(), "assignment-1", tt.input)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("ResolveSessionCWD(%q) error = %v, want %v", tt.input, err, tt.wantErr)
			}
			if got != "" {
				t.Fatalf("ResolveSessionCWD(%q) = %q on error, want empty", tt.input, got)
			}
			if strings.Contains(err.Error(), physicalRoot) || strings.Contains(err.Error(), outsideRoot) {
				t.Fatalf("ResolveSessionCWD(%q) leaked physical path in %q", tt.input, err.Error())
			}
		})
	}

	got, err := resolver.ResolveSessionCWD(context.Background(), "assignment-foreign", "src")
	if !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("foreign workspace error = %v, want %v", err, ErrAssignmentWorkspaceIDMismatch)
	}
	if got != "" {
		t.Fatalf("foreign workspace CWD = %q, want empty", got)
	}
}

func TestFileServiceUsesInjectedFixedAssignmentWorkspaceResolver(t *testing.T) {
	t.Parallel()

	physicalRoot := t.TempDir()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: "assignment-1",
		PhysicalRoot: physicalRoot,
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(physicalRoot)
	if err != nil {
		t.Fatalf("canonicalize expected root: %v", err)
	}
	adapter := &fileSearchDeadlineAdapter{}
	service := newFixedAssignmentFileServiceForTest(t, adapter, resolver, resolver)

	_, err = service.ListDirectory(context.Background(), "assignment-1", workspacefiles.DirectoryListInput{
		Path: "/workspace/src",
	})
	if err != nil {
		t.Fatalf("ListDirectory() error = %v", err)
	}
	if adapter.listRoot.WorkspaceID != "assignment-1" ||
		adapter.listRoot.LogicalRoot != DefaultAssignmentWorkspaceLogicalRoot ||
		adapter.listRoot.PhysicalRoot != canonicalRoot {
		t.Fatalf("adapter root = %#v", adapter.listRoot)
	}
	if adapter.listPath != workspacefiles.LogicalPath("/workspace/src") {
		t.Fatalf("adapter path = %q, want /workspace/src", adapter.listPath)
	}

	_, err = service.ListDirectory(context.Background(), "assignment-1", workspacefiles.DirectoryListInput{
		Path: "/etc",
	})
	if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("external absolute path error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
	_, err = service.ListDirectory(context.Background(), "assignment-2", workspacefiles.DirectoryListInput{})
	if !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("wrong assignment error = %v, want %v", err, ErrAssignmentWorkspaceIDMismatch)
	}
}

type physicalPathErrorFileAdapter struct {
	*fileSearchDeadlineAdapter
	err error
}

type fixedAssignmentWorkspaceResolverWrapper struct {
	resolver *FixedAssignmentWorkspaceResolver
}

func (w *fixedAssignmentWorkspaceResolverWrapper) ResolveWorkspaceRoot(
	ctx context.Context,
	workspaceID string,
) (workspacefiles.WorkspaceRoot, error) {
	return w.resolver.ResolveWorkspaceRoot(ctx, workspaceID)
}

func (w *fixedAssignmentWorkspaceResolverWrapper) ResolveWorkspaceRootForPath(
	ctx context.Context,
	workspaceID string,
	path string,
) (workspacefiles.WorkspaceRoot, error) {
	return w.resolver.ResolveWorkspaceRootForPath(ctx, workspaceID, path)
}

var _ workspacefiles.WorkspaceResolver = (*fixedAssignmentWorkspaceResolverWrapper)(nil)
var _ workspacefiles.PathAwareWorkspaceResolver = (*fixedAssignmentWorkspaceResolverWrapper)(nil)

type fixedAssignmentWorkspaceResolverStub struct {
	baseRoot workspacefiles.WorkspaceRoot
	pathRoot workspacefiles.WorkspaceRoot
}

func (r *fixedAssignmentWorkspaceResolverStub) ResolveWorkspaceRoot(
	context.Context,
	string,
) (workspacefiles.WorkspaceRoot, error) {
	return r.baseRoot, nil
}

func (r *fixedAssignmentWorkspaceResolverStub) ResolveWorkspaceRootForPath(
	context.Context,
	string,
	string,
) (workspacefiles.WorkspaceRoot, error) {
	return r.pathRoot, nil
}

var _ workspacefiles.WorkspaceResolver = (*fixedAssignmentWorkspaceResolverStub)(nil)
var _ workspacefiles.PathAwareWorkspaceResolver = (*fixedAssignmentWorkspaceResolverStub)(nil)

type fixedAssignmentRootValidationAdapter struct {
	*fileSearchDeadlineAdapter
	callCount int
}

type fixedAssignmentReadRouteAdapter struct {
	*fileSearchDeadlineAdapter
	readRoot   workspacefiles.WorkspaceRoot
	readPath   workspacefiles.LogicalPath
	searchRoot workspacefiles.WorkspaceRoot
}

func (a *fixedAssignmentReadRouteAdapter) ReadFile(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	path workspacefiles.LogicalPath,
	_ int64,
) (workspacefiles.FileContent, error) {
	a.readRoot = root
	a.readPath = path
	return workspacefiles.FileContent{Path: path, Bytes: []byte("dataset")}, nil
}

func (a *fixedAssignmentReadRouteAdapter) Search(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	input workspacefiles.SearchInput,
) (workspacefiles.SearchResult, error) {
	a.searchRoot = root
	return a.fileSearchDeadlineAdapter.Search(ctx, root, input)
}

func (a *fixedAssignmentRootValidationAdapter) ListDirectory(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	path workspacefiles.LogicalPath,
	includeHidden bool,
) (workspacefiles.DirectoryListing, error) {
	a.callCount++
	return a.fileSearchDeadlineAdapter.ListDirectory(ctx, root, path, includeHidden)
}

func (a *fixedAssignmentRootValidationAdapter) ReadFile(
	context.Context,
	workspacefiles.WorkspaceRoot,
	workspacefiles.LogicalPath,
	int64,
) (workspacefiles.FileContent, error) {
	a.callCount++
	return workspacefiles.FileContent{}, nil
}

func newFixedAssignmentResolverAndRootForTest(
	t *testing.T,
	assignmentID string,
) (*FixedAssignmentWorkspaceResolver, workspacefiles.WorkspaceRoot) {
	t.Helper()
	resolver, err := NewFixedAssignmentWorkspaceResolver(FixedAssignmentWorkspaceResolverConfig{
		AssignmentID: assignmentID,
		PhysicalRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkspaceResolver() error = %v", err)
	}
	root, err := resolver.ResolveWorkspaceRoot(context.Background(), assignmentID)
	if err != nil {
		t.Fatalf("ResolveWorkspaceRoot() error = %v", err)
	}
	return resolver, root
}

func newFixedAssignmentFileServiceForTest(
	t *testing.T,
	adapter workspacefiles.FileAdapter,
	resolver workspacefiles.WorkspaceResolver,
	policy FixedAssignmentWorkspacePolicy,
) FileService {
	t.Helper()
	service, err := NewFixedAssignmentFileService(adapter, resolver, policy)
	if err != nil {
		t.Fatalf("NewFixedAssignmentFileService() error = %v", err)
	}
	return service
}

func (a *physicalPathErrorFileAdapter) ListDirectory(
	context.Context,
	workspacefiles.WorkspaceRoot,
	workspacefiles.LogicalPath,
	bool,
) (workspacefiles.DirectoryListing, error) {
	return workspacefiles.DirectoryListing{}, a.err
}
