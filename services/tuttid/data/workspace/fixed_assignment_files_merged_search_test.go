package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func TestFixedAssignmentFilesRouterSearchMergesRootsWithGlobalRanking(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "match.txt"), []byte("base"), 0o600); err != nil {
		t.Fatalf("write base match: %v", err)
	}
	alphaPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(alphaPhysicalRoot, "match.txt"), []byte("alpha"), 0o600); err != nil {
		t.Fatalf("write alpha match: %v", err)
	}
	betaPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(betaPhysicalRoot, "match.txt"), []byte("beta"), 0o600); err != nil {
		t.Fatalf("write beta match: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	alphaRoot := fixedAssignmentReadOnlyRootForTest(alphaPhysicalRoot, "/workspace/datasets/alpha")
	betaRoot := fixedAssignmentReadOnlyRootForTest(betaPhysicalRoot, "/workspace/datasets/beta")

	for _, roots := range [][]workspacefiles.WorkspaceRoot{
		{betaRoot, alphaRoot},
		{alphaRoot, betaRoot},
	} {
		router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(baseRoot, roots, false)
		if err != nil {
			t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
		}

		result, searchErr := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
			Query: "match",
			Limit: 2,
		})
		if closeErr := router.Close(); closeErr != nil {
			t.Fatalf("Close() error = %v", closeErr)
		}
		if searchErr != nil {
			t.Fatalf("Search() error = %v", searchErr)
		}
		if result.WorkspaceID != baseRoot.WorkspaceID || result.Root != "/workspace" {
			t.Fatalf("Search() identity = %#v", result)
		}
		if got, want := fixedAssignmentSearchEntryPaths(result.Entries), []workspacefiles.LogicalPath{
			"/workspace/match.txt",
			"/workspace/datasets/alpha/match.txt",
		}; !reflect.DeepEqual(got, want) {
			t.Fatalf("Search() paths = %#v, want %#v", got, want)
		}
		if result.Entries[0].Score <= result.Entries[1].Score {
			t.Fatalf("Search() scores = %#v; want base-relative depth ranking", result.Entries)
		}
	}
}

func TestFixedAssignmentFilesRouterSearchListsFilesAcrossRootsWithGlobalOrder(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	alphaPhysicalRoot := t.TempDir()
	betaPhysicalRoot := t.TempDir()
	for _, target := range []string{
		filepath.Join(basePhysicalRoot, "same.txt"),
		filepath.Join(alphaPhysicalRoot, "same.txt"),
		filepath.Join(betaPhysicalRoot, "same.txt"),
	} {
		if err := os.WriteFile(target, []byte("same"), 0o600); err != nil {
			t.Fatalf("write fixture %q: %v", target, err)
		}
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{
			fixedAssignmentReadOnlyRootForTest(betaPhysicalRoot, "/workspace/datasets/beta"),
			fixedAssignmentReadOnlyRootForTest(alphaPhysicalRoot, "/workspace/datasets/alpha"),
		},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	result, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{Limit: 20})
	if err != nil {
		t.Fatalf("Search() error = %v", err)
	}
	if got, want := fixedAssignmentSearchEntryPaths(result.Entries), []workspacefiles.LogicalPath{
		"/workspace/datasets/alpha/same.txt",
		"/workspace/datasets/beta/same.txt",
		"/workspace/same.txt",
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Search() paths = %#v, want %#v", got, want)
	}
}

func TestFixedAssignmentFilesRouterSearchPrunesWritableShadowBeforeLimit(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	shadowRoot := filepath.Join(basePhysicalRoot, "datasets", "input")
	if err := os.MkdirAll(shadowRoot, 0o755); err != nil {
		t.Fatalf("create shadow root: %v", err)
	}
	if err := os.WriteFile(filepath.Join(shadowRoot, "writable.txt"), []byte("shadow"), 0o600); err != nil {
		t.Fatalf("write shadow match: %v", err)
	}
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "safe-writable.txt"), []byte("safe"), 0o600); err != nil {
		t.Fatalf("write safe match: %v", err)
	}
	datasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetPhysicalRoot, "approved.txt"), []byte("approved"), 0o600); err != nil {
		t.Fatalf("write approved fixture: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{
			fixedAssignmentReadOnlyRootForTest(datasetPhysicalRoot, "/workspace/datasets/input"),
		},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })
	router.base.MaxSearchCandidates = 1

	result, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query: "writable",
		Limit: 1,
	})
	if err != nil {
		t.Fatalf("Search() error = %v", err)
	}
	if got, want := fixedAssignmentSearchEntryPaths(result.Entries), []workspacefiles.LogicalPath{
		"/workspace/safe-writable.txt",
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Search() paths = %#v, want %#v", got, want)
	}
}

func TestFixedAssignmentFilesRouterMergedSearchDeadlineAndCancellation(t *testing.T) {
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
	t.Cleanup(func() { _ = router.Close() })

	expired, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Deadline: time.Now().Add(-time.Second),
		Query:    "anything",
		Limit:    20,
	})
	if err != nil || expired.Root != "/workspace" || expired.Entries == nil || len(expired.Entries) != 0 {
		t.Fatalf("Search(expired deadline) = %#v, %v; want empty partial success", expired, err)
	}
	expiredListing, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Deadline: time.Now().Add(-time.Second),
		Filters:  []string{"document"},
		Limit:    20,
	})
	if err != nil || expiredListing.Entries == nil || len(expiredListing.Entries) != 0 {
		t.Fatalf("Search(expired listing deadline) = %#v, %v; want non-nil empty partial success", expiredListing, err)
	}

	canceledContext, cancel := context.WithCancel(context.Background())
	cancel()
	canceled, err := router.Search(canceledContext, baseRoot, workspacefiles.SearchInput{
		Query: "anything",
		Limit: 20,
	})
	if !errors.Is(err, context.Canceled) || len(canceled.Entries) != 0 {
		t.Fatalf("Search(canceled context) = %#v, %v; want canceled zero result", canceled, err)
	}
}

func TestFixedAssignmentFilesRouterExactAndBelowDatasetSearchRemainSingleRoot(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "match.txt"), []byte("base"), 0o600); err != nil {
		t.Fatalf("write base fixture: %v", err)
	}
	alphaPhysicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(alphaPhysicalRoot, "nested"), 0o755); err != nil {
		t.Fatalf("create alpha nested directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(alphaPhysicalRoot, "match.txt"), []byte("alpha"), 0o600); err != nil {
		t.Fatalf("write alpha fixture: %v", err)
	}
	if err := os.WriteFile(filepath.Join(alphaPhysicalRoot, "nested", "inside.txt"), []byte("inside"), 0o600); err != nil {
		t.Fatalf("write nested alpha fixture: %v", err)
	}
	betaPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(betaPhysicalRoot, "match.txt"), []byte("beta"), 0o600); err != nil {
		t.Fatalf("write beta fixture: %v", err)
	}

	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	alphaRoot := fixedAssignmentReadOnlyRootForTest(alphaPhysicalRoot, "/workspace/datasets/alpha")
	betaRoot := fixedAssignmentReadOnlyRootForTest(betaPhysicalRoot, "/workspace/datasets/beta")
	router, err := newFixedAssignmentFilesAdapterWithReadOnlyRoots(
		baseRoot,
		[]workspacefiles.WorkspaceRoot{betaRoot, alphaRoot},
		false,
	)
	if err != nil {
		t.Fatalf("newFixedAssignmentFilesAdapterWithReadOnlyRoots() error = %v", err)
	}
	t.Cleanup(func() { _ = router.Close() })

	exact, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query:  "match",
		Within: alphaRoot.LogicalRoot,
		Limit:  20,
	})
	if err != nil || exact.Root != "/workspace/datasets/alpha" {
		t.Fatalf("Search(exact dataset) = %#v, %v", exact, err)
	}
	if got, want := fixedAssignmentSearchEntryPaths(exact.Entries), []workspacefiles.LogicalPath{
		"/workspace/datasets/alpha/match.txt",
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Search(exact dataset) paths = %#v, want %#v", got, want)
	}

	below, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query:  "inside",
		Within: "/workspace/datasets/alpha/nested",
		Limit:  20,
	})
	if err != nil || below.Root != "/workspace/datasets/alpha" {
		t.Fatalf("Search(below dataset) = %#v, %v", below, err)
	}
	if got, want := fixedAssignmentSearchEntryPaths(below.Entries), []workspacefiles.LogicalPath{
		"/workspace/datasets/alpha/nested/inside.txt",
	}; !reflect.DeepEqual(got, want) {
		t.Fatalf("Search(below dataset) paths = %#v, want %#v", got, want)
	}
}

func TestFixedAssignmentFilesRouterWorkspaceSearchFailsClosedOnNamespaceSymlink(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	if err := os.Mkdir(filepath.Join(basePhysicalRoot, "target"), 0o755); err != nil {
		t.Fatalf("create symlink target: %v", err)
	}
	if err := os.Symlink("target", filepath.Join(basePhysicalRoot, "input")); err != nil {
		t.Skipf("create namespace symlink: %v", err)
	}
	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
	datasetRoot := fixedAssignmentReadOnlyRootForTest(t.TempDir(), "/workspace/input")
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
		Query: "anything",
		Limit: 20,
	})
	if err == nil || len(result.Entries) != 0 {
		t.Fatalf("Search(namespace symlink) = %#v, %v; want fail closed", result, err)
	}
	if !errors.Is(err, workspacefiles.ErrInvalidEntryKind) &&
		!errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
		t.Fatalf("Search(namespace symlink) error = %v", err)
	}
}

func TestFixedAssignmentFilesRouterMergedSearchDiscardsResultsOnRootFailure(t *testing.T) {
	t.Parallel()

	basePhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(basePhysicalRoot, "match.txt"), []byte("base"), 0o600); err != nil {
		t.Fatalf("write base fixture: %v", err)
	}
	datasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetPhysicalRoot, "match.txt"), []byte("dataset"), 0o600); err != nil {
		t.Fatalf("write dataset fixture: %v", err)
	}
	baseRoot := fixedAssignmentFilesRootForTest(basePhysicalRoot)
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
	if err := router.readOnly[0].adapter.Close(); err != nil {
		t.Fatalf("close dataset adapter: %v", err)
	}

	result, err := router.Search(context.Background(), baseRoot, workspacefiles.SearchInput{
		Query: "match",
		Limit: 20,
	})
	if err == nil || result.WorkspaceID != "" || result.Root != "" || len(result.Entries) != 0 {
		t.Fatalf("Search(closed dataset root) = %#v, %v; want zero fail-closed result", result, err)
	}
}

func TestAppendFixedAssignmentSearchCandidatesRejectsNonCanonicalSourcePaths(t *testing.T) {
	t.Parallel()

	for _, relativePath := range []string{
		"",
		".",
		"/absolute.txt",
		"../sibling.txt",
		"dir/../collapsed.txt",
		`dir\windows.txt`,
		"nul\x00name.txt",
	} {
		_, err := appendFixedAssignmentSearchCandidates(
			nil,
			map[string]struct{}{},
			[]workspacefiles.SearchCandidate{{
				Kind:         workspacefiles.EntryKindFile,
				RelativePath: relativePath,
			}},
			"/workspace/input",
			"/workspace",
		)
		if !errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
			t.Fatalf("append candidate %q error = %v, want %v", relativePath, err, workspacefiles.ErrPathEscapesRoot)
		}
	}
}

func fixedAssignmentSearchEntryPaths(entries []workspacefiles.SearchEntry) []workspacefiles.LogicalPath {
	paths := make([]workspacefiles.LogicalPath, len(entries))
	for index := range entries {
		paths[index] = entries[index].Path
	}
	return paths
}
