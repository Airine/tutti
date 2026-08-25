package workspace

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func TestFixedAssignmentFilesRouterDiscoversVirtualReadOnlyParents(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(basePhysicalRoot, "datasets"), 0o755); err != nil {
		t.Fatalf("create writable datasets directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "datasets", "notes.txt"), []byte("notes"), 0o600); err != nil {
		t.Fatalf("write writable sibling: %v", err)
	}
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "zeta.txt"), []byte("zeta"), 0o600); err != nil {
		t.Fatalf("write writable root file: %v", err)
	}

	alphaPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(alphaPhysicalRoot, "alpha.txt"), []byte("alpha"), 0o600); err != nil {
		t.Fatalf("write alpha dataset: %v", err)
	}
	betaPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(betaPhysicalRoot, "beta.txt"), []byte("beta"), 0o600); err != nil {
		t.Fatalf("write beta dataset: %v", err)
	}
	hiddenPhysicalRoot := t.TempDir()

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	alphaRoot := fixedAssignmentReadOnlyRootForTest(
		alphaPhysicalRoot,
		"/workspace/datasets/alpha/v1",
	)
	betaRoot := fixedAssignmentReadOnlyRootForTest(
		betaPhysicalRoot,
		"/workspace/datasets/beta",
	)
	hiddenRoot := fixedAssignmentReadOnlyRootForTest(
		hiddenPhysicalRoot,
		"/workspace/.private/data",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{betaRoot, hiddenRoot, alphaRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	listing, err := router.ListDirectory(context.Background(), baseRoot, "/workspace", false)
	if err != nil {
		t.Fatalf("ListDirectory(root) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(listing.Entries), []string{"datasets", "zeta.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("root entry names = %#v, want %#v", got, want)
	}
	assertFixedAssignmentSyntheticDirectory(t, listing.Entries[0], "/workspace/datasets", basePhysicalRoot, alphaPhysicalRoot)

	hiddenListing, err := router.ListDirectory(context.Background(), baseRoot, "/workspace", true)
	if err != nil {
		t.Fatalf("ListDirectory(root, hidden) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(hiddenListing.Entries), []string{".private", "datasets", "zeta.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("root hidden entry names = %#v, want %#v", got, want)
	}
	assertFixedAssignmentSyntheticDirectory(t, hiddenListing.Entries[0], "/workspace/.private", hiddenPhysicalRoot)

	datasetsListing, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/datasets",
		false,
	)
	if err != nil {
		t.Fatalf("ListDirectory(datasets) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(datasetsListing.Entries), []string{"alpha", "beta", "notes.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("datasets entry names = %#v, want %#v", got, want)
	}
	assertFixedAssignmentSyntheticDirectory(t, datasetsListing.Entries[0], "/workspace/datasets/alpha", alphaPhysicalRoot)
	assertFixedAssignmentSyntheticDirectory(t, datasetsListing.Entries[1], "/workspace/datasets/beta", betaPhysicalRoot)

	// The writable tree has no alpha directory. The approved namespace still
	// synthesizes the next segment and remains compatible with tree prefetch.
	alphaParent, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/datasets/alpha",
		false,
	)
	if err != nil {
		t.Fatalf("ListDirectory(missing virtual parent) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(alphaParent.Entries), []string{"v1"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("alpha parent entry names = %#v, want %#v", got, want)
	}
	if !router.ShouldPrefetchDirectory(baseRoot, "/workspace/datasets/alpha") ||
		!alphaParent.Entries[0].HasChildren {
		t.Fatal("virtual parent is not tree-prefetch compatible")
	}
	treeService := workspacefiles.Service{
		Resolver: fixedAssignmentDiscoveryResolver{root: baseRoot},
		Adapter:  router,
	}
	tree, err := treeService.GetDirectoryTreeSnapshot(
		context.Background(),
		baseRoot.WorkspaceID,
		workspacefiles.DirectoryTreeSnapshotInput{
			Path:           "/workspace",
			PrefetchBudget: 2 * time.Second,
			PrefetchDepth:  5,
		},
	)
	if err != nil {
		t.Fatalf("GetDirectoryTreeSnapshot() error = %v", err)
	}
	datasetsTree := fixedAssignmentTreeEntry(t, tree.Directory.Entries, "datasets")
	alphaTree := fixedAssignmentTreeEntry(
		t,
		datasetsTree.PrefetchedDirectory.Entries,
		"alpha",
	)
	versionTree := fixedAssignmentTreeEntry(
		t,
		alphaTree.PrefetchedDirectory.Entries,
		"v1",
	)
	if versionTree.PrefetchedDirectory == nil ||
		len(versionTree.PrefetchedDirectory.Entries) != 1 ||
		versionTree.PrefetchedDirectory.Entries[0].Path != "/workspace/datasets/alpha/v1/alpha.txt" {
		t.Fatalf("prefetched approved root = %#v", versionTree.PrefetchedDirectory)
	}
	missingParentSearch, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query:  "alpha",
		Within: "/workspace/datasets/alpha",
		Limit:  20,
	})
	if err != nil ||
		missingParentSearch.Root != "/workspace" ||
		len(missingParentSearch.Entries) != 1 ||
		missingParentSearch.Entries[0].Path != "/workspace/datasets/alpha/v1/alpha.txt" {
		t.Fatalf("Search(missing virtual parent) = %#v, %v; want merged dataset result", missingParentSearch, err)
	}
	datasetsSearch, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Within: "/workspace/datasets",
		Limit:  20,
	})
	if err != nil {
		t.Fatalf("Search(datasets virtual parent) error = %v", err)
	}
	if got, want := fixedAssignmentSearchEntryPaths(datasetsSearch.Entries), []workspacefiles.LogicalPath{
		"/workspace/datasets/alpha/v1/alpha.txt",
		"/workspace/datasets/beta/beta.txt",
		"/workspace/datasets/notes.txt",
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Search(datasets virtual parent) paths = %#v, want %#v", got, want)
	}

	alphaListing, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/datasets/alpha/v1",
		false,
	)
	if err != nil {
		t.Fatalf("ListDirectory(alpha root) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(alphaListing.Entries), []string{"alpha.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("alpha root entry names = %#v, want %#v", got, want)
	}
	content, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/datasets/alpha/v1/alpha.txt",
		1024,
	)
	if err != nil || string(content.Bytes) != "alpha" {
		t.Fatalf("ReadFile(alpha dataset) = %q, %v", content.Bytes, err)
	}
}

func TestFixedAssignmentFilesRouterSearchWithinSymlinkVirtualParentFailsClosed(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	targetRoot := filepath.Join(basePhysicalRoot, "target")
	if err := os.Mkdir(targetRoot, 0o755); err != nil {
		t.Fatalf("create symlink target: %v", err)
	}
	if err := os.WriteFile(filepath.Join(targetRoot, "sibling-secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatalf("write symlink target file: %v", err)
	}
	if err := os.Symlink("target", filepath.Join(basePhysicalRoot, "datasets")); err != nil {
		t.Skipf("create symlink collision: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	datasetRoot := fixedAssignmentReadOnlyRootForTest(
		t.TempDir(),
		"/workspace/datasets/input",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	result, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query:  "secret",
		Within: "/workspace/datasets",
		Limit:  20,
	})
	if err == nil || len(result.Entries) != 0 {
		t.Fatalf("Search(symlink virtual parent) = %#v, %v; want fail closed", result, err)
	}
	if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) &&
		!errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("Search(symlink virtual parent) error = %v, want invalid-kind or path-escape", err)
	}
}

func TestFixedAssignmentFilesRouterRejectsVirtualParentCollisions(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		prepare func(*testing.T, string)
	}{
		{
			name: "regular file",
			prepare: func(t *testing.T, root string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, "datasets"), []byte("shadow"), 0o600); err != nil {
					t.Fatalf("write file collision: %v", err)
				}
			},
		},
		{
			name: "symbolic link",
			prepare: func(t *testing.T, root string) {
				t.Helper()
				if err := os.Mkdir(filepath.Join(root, "target"), 0o755); err != nil {
					t.Fatalf("create symlink target: %v", err)
				}
				if err := os.Symlink("target", filepath.Join(root, "datasets")); err != nil {
					t.Skipf("create symlink collision: %v", err)
				}
			},
		},
		{
			name: "special file",
			prepare: func(t *testing.T, root string) {
				t.Helper()
				listener, err := net.Listen("unix", filepath.Join(root, "datasets"))
				if err != nil {
					t.Skipf("create unix socket collision: %v", err)
				}
				t.Cleanup(func() { _ = listener.Close() })
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			basePhysicalRoot := t.TempDir()
			test.prepare(t, basePhysicalRoot)
			baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
			datasetRoot := fixedAssignmentReadOnlyRootForTest(
				t.TempDir(),
				"/workspace/datasets/input",
			)
			router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
				baseRoot,
				[]workspacefiles.WorkspaceRoot{datasetRoot},
				false,
			)
			if err != nil {
				t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
			}
			t.Cleanup(func() { _ = router.Close() })

			listing, err := router.ListDirectory(
				context.Background(),
				baseRoot,
				"/workspace",
				false,
			)
			if err == nil || len(listing.Entries) != 0 {
				t.Fatalf("ListDirectory(collision) = %#v, %v; want fail closed", listing, err)
			}
			if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) &&
				!errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
				t.Fatalf("collision error = %v, want invalid-kind or path-escape classification", err)
			}
		})
	}
}

func TestFixedAssignmentFilesRouterRejectsDeeperVirtualChildFileCollision(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	alphaParent := filepath.Join(basePhysicalRoot, "datasets", "alpha")
	if err := os.MkdirAll(alphaParent, 0o755); err != nil {
		t.Fatalf("create writable virtual parent: %v", err)
	}
	if err := os.WriteFile(filepath.Join(alphaParent, "v1"), []byte("shadow"), 0o600); err != nil {
		t.Fatalf("create deeper file collision: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	datasetRoot := fixedAssignmentReadOnlyRootForTest(
		t.TempDir(),
		"/workspace/datasets/alpha/v1",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	listing, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/datasets/alpha",
		false,
	)
	if err == nil || len(listing.Entries) != 0 {
		t.Fatalf("ListDirectory(deeper collision) = %#v, %v; want fail closed", listing, err)
	}
	if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) &&
		!errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("deeper collision error = %v, want invalid-kind or path-escape", err)
	}
}

func TestFixedAssignmentFilesRouterHidesWritableReadOnlyRootShadows(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	shadowRoot := filepath.Join(basePhysicalRoot, "datasets", "input")
	if err := os.MkdirAll(shadowRoot, 0o755); err != nil {
		t.Fatalf("create writable shadow: %v", err)
	}
	if err := os.WriteFile(filepath.Join(shadowRoot, "shadow.txt"), []byte("shadow secret"), 0o600); err != nil {
		t.Fatalf("write shadow file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "datasets", "notes.txt"), []byte("notes"), 0o600); err != nil {
		t.Fatalf("write unrelated sibling: %v", err)
	}
	datasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetPhysicalRoot, "approved.txt"), []byte("approved"), 0o600); err != nil {
		t.Fatalf("write approved file: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	datasetRoot := fixedAssignmentReadOnlyRootForTest(
		datasetPhysicalRoot,
		"/workspace/datasets/input",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	listing, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/datasets",
		false,
	)
	if err != nil {
		t.Fatalf("ListDirectory(datasets) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(listing.Entries), []string{"input", "notes.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("datasets entry names = %#v, want %#v", got, want)
	}
	assertFixedAssignmentSyntheticDirectory(t, listing.Entries[0], "/workspace/datasets/input", datasetPhysicalRoot)

	shadowContent, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/datasets/input/shadow.txt",
		1024,
	)
	if !errors.Is(err, workspacefiles.ErrEntryNotFound) || strings.Contains(string(shadowContent.Bytes), "secret") {
		t.Fatalf("ReadFile(shadow) = %q, %v; want approved-root not-found", shadowContent.Bytes, err)
	}
	if _, err := router.ReadFile(
		context.Background(),
		baseRoot,
		"/workspace/datasets",
		1024,
	); !errors.Is(err, workspacefiles.ErrInvalidEntryKind) {
		t.Fatalf("ReadFile(virtual parent) error = %v, want %v", err, workspacefiles.ErrInvalidEntryKind)
	}

	for _, query := range []string{"datasets", "input", "shadow"} {
		shadowSearch, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
			Query: query,
			Limit: 20,
		})
		if err != nil || len(shadowSearch.Entries) != 0 {
			t.Fatalf("Search(base shadow %q) = %#v, %v; want ancestor/exact/descendant filtered", query, shadowSearch, err)
		}
	}
	siblingSearch, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query: "notes",
		Limit: 20,
	})
	if err != nil || len(siblingSearch.Entries) != 1 || siblingSearch.Entries[0].Path != "/workspace/datasets/notes.txt" {
		t.Fatalf("Search(unrelated sibling) = %#v, %v", siblingSearch, err)
	}
	datasetSearch, err := router.Search(context.Background(), datasetRoot, workspacefiles.SearchInput{
		Query: "approved",
		Limit: 20,
	})
	if err != nil || len(datasetSearch.Entries) != 1 || datasetSearch.Entries[0].Path != "/workspace/datasets/input/approved.txt" {
		t.Fatalf("Search(approved root) = %#v, %v", datasetSearch, err)
	}
}

func TestFixedAssignmentFilesRouterVirtualDiscoveryRejectsForgedAndClosedRoots(t *testing.T) {
	t.Parallel()

	baseRoot := fixedAssignmentFilesRootForTest(t.TempDir())
	datasetRoot := fixedAssignmentReadOnlyRootForTest(
		t.TempDir(),
		"/workspace/virtual/input",
	)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{datasetRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}

	forgedRoot := baseRoot
	forgedRoot.PhysicalRoot = t.TempDir()
	if _, err := router.ListDirectory(
		context.Background(),
		forgedRoot,
		"/workspace",
		false,
	); !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("ListDirectory(forged root) error = %v, want %v", err, workspacefiles.ErrPathEscapesRoot)
	}
	virtualListing, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace/virtual",
		false,
	)
	if err != nil {
		t.Fatalf("ListDirectory(valid virtual parent) error = %v", err)
	}
	if got, want := fixedAssignmentEntryNames(virtualListing.Entries), []string{"input"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("virtual parent entry names = %#v, want %#v", got, want)
	}
	if err := router.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	if _, err := router.ListDirectory(
		context.Background(),
		baseRoot,
		"/workspace",
		false,
	); !errors.Is(err, ErrFixedAssignmentFileRootInvalid) {
		t.Fatalf("ListDirectory(closed router) error = %v, want %v", err, ErrFixedAssignmentFileRootInvalid)
	}
}

func fixedAssignmentEntryNames(entries []workspacefiles.FileEntry) []string {
	names := make([]string, len(entries))
	for index := range entries {
		names[index] = entries[index].Name
	}
	return names
}

func assertFixedAssignmentSyntheticDirectory(
	t *testing.T,
	entry workspacefiles.FileEntry,
	wantPath string,
	physicalPaths ...string,
) {
	t.Helper()
	if entry.Path != workspacefiles.LogicalPath(wantPath) ||
		entry.Name != workspacefiles.LogicalPathBase(workspacefiles.LogicalPath(wantPath)) ||
		entry.Kind != workspacefiles.EntryKindDirectory ||
		!entry.HasChildren ||
		entry.SizeBytes != nil ||
		entry.MtimeMs != nil ||
		entry.CreatedTimeMs != nil ||
		entry.LastOpenedMs != nil {
		t.Fatalf("synthetic entry = %#v, want metadata-free logical directory %q", entry, wantPath)
	}
	serialized := fmt.Sprintf("%#v", entry)
	for _, physicalPath := range physicalPaths {
		if physicalPath != "" && strings.Contains(serialized, physicalPath) {
			t.Fatalf("synthetic entry leaked physical path %q: %s", physicalPath, serialized)
		}
	}
}

type fixedAssignmentDiscoveryResolver struct {
	root workspacefiles.WorkspaceRoot
}

func (r fixedAssignmentDiscoveryResolver) ResolveWorkspaceRoot(
	ctx context.Context,
	workspaceID string,
) (workspacefiles.WorkspaceRoot, error) {
	if err := ctx.Err(); err != nil {
		return workspacefiles.WorkspaceRoot{}, err
	}
	if workspaceID != r.root.WorkspaceID {
		return workspacefiles.WorkspaceRoot{}, workspacefiles.ErrWorkspaceNotFound
	}
	return r.root, nil
}

func fixedAssignmentTreeEntry(
	t *testing.T,
	entries []workspacefiles.DirectoryTreeEntry,
	name string,
) workspacefiles.DirectoryTreeEntry {
	t.Helper()
	for _, entry := range entries {
		if entry.Name != name {
			continue
		}
		if entry.PrefetchedDirectory == nil {
			t.Fatalf("tree entry %q was not prefetched: %#v", name, entry)
		}
		return entry
	}
	t.Fatalf("tree entry %q not found in %#v", name, entries)
	return workspacefiles.DirectoryTreeEntry{}
}
