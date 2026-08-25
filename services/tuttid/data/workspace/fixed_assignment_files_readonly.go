package workspace

import (
	"context"
	"errors"
	"sort"
	"strings"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

var ErrFixedAssignmentReadOnlyMountRequired = errors.New(
	"fixed assignment approved read-only root must use a read-only mount",
)

type fixedAssignmentReadOnlyFilesBinding struct {
	root                    workspacefiles.WorkspaceRoot
	adapter                 *FixedAssignmentFilesAdapter
	kernelReadOnlyValidated bool
}

// FixedAssignmentFilesRouter keeps the writable assignment tree and each
// explicitly approved read-only tree behind independent pinned root handles.
// Unapproved mount crossings continue to be rejected by the selected root's
// FixedAssignmentFilesAdapter.
//
// Approved roots are synthesized one path segment at a time into listings of
// their logical parents. The synthetic namespace contains logical directory
// entries only; actual root reads and listings still use the independently
// pinned read-only adapter. Workspace-wide and virtual-parent searches collect
// candidates from the writable and approved roots, rebase them to the writable
// logical root, and apply one global ranking and result limit.
type FixedAssignmentFilesRouter struct {
	baseRoot workspacefiles.WorkspaceRoot
	base     *FixedAssignmentFilesAdapter
	readOnly []fixedAssignmentReadOnlyFilesBinding
}

func NewFixedAssignmentFilesAdapterWithReadOnlyRoots(
	baseRoot workspacefiles.WorkspaceRoot,
	readOnlyRoots []workspacefiles.WorkspaceRoot,
) (*FixedAssignmentFilesRouter, error) {
	return newFixedAssignmentFilesAdapterWithReadOnlyRoots(baseRoot, readOnlyRoots, true)
}

func newFixedAssignmentFilesAdapterWithReadOnlyRoots(
	baseRoot workspacefiles.WorkspaceRoot,
	readOnlyRoots []workspacefiles.WorkspaceRoot,
	requireKernelReadOnly bool,
) (*FixedAssignmentFilesRouter, error) {
	base, err := NewFixedAssignmentFilesAdapter(baseRoot)
	if err != nil {
		return nil, err
	}
	router := &FixedAssignmentFilesRouter{
		baseRoot: baseRoot,
		base:     base,
		readOnly: make([]fixedAssignmentReadOnlyFilesBinding, 0, len(readOnlyRoots)),
	}
	physicalRoots := map[string]struct{}{baseRoot.PhysicalRoot: {}}
	for _, root := range readOnlyRoots {
		if err := validateFixedAssignmentReadOnlyRoot(baseRoot, root, router.readOnly); err != nil {
			_ = router.Close()
			return nil, err
		}
		if _, duplicate := physicalRoots[root.PhysicalRoot]; duplicate {
			_ = router.Close()
			return nil, ErrFixedAssignmentFileRootInvalid
		}
		adapter, err := NewFixedAssignmentFilesAdapter(root)
		if err != nil {
			_ = router.Close()
			return nil, err
		}
		kernelReadOnlyValidated := false
		if requireKernelReadOnly {
			validated, validationErr := fixedAssignmentFileValidateReadOnlyMount(adapter.kernelRoot)
			if validationErr != nil {
				_ = adapter.Close()
				_ = router.Close()
				return nil, validationErr
			}
			kernelReadOnlyValidated = validated
		}
		physicalRoots[root.PhysicalRoot] = struct{}{}
		router.readOnly = append(router.readOnly, fixedAssignmentReadOnlyFilesBinding{
			root:                    root,
			adapter:                 adapter,
			kernelReadOnlyValidated: kernelReadOnlyValidated,
		})
	}
	sort.Slice(router.readOnly, func(left int, right int) bool {
		return len(router.readOnly[left].root.LogicalRoot) >
			len(router.readOnly[right].root.LogicalRoot)
	})
	return router, nil
}

func validateFixedAssignmentReadOnlyRoot(
	baseRoot workspacefiles.WorkspaceRoot,
	root workspacefiles.WorkspaceRoot,
	existing []fixedAssignmentReadOnlyFilesBinding,
) error {
	logicalRoot := workspacefiles.NormalizeLogicalRoot(root.LogicalRoot).String()
	if root.WorkspaceID != baseRoot.WorkspaceID ||
		logicalRoot != root.LogicalRoot ||
		logicalRoot == baseRoot.LogicalRoot ||
		!fixedAssignmentLogicalPathWithin(logicalRoot, baseRoot.LogicalRoot) {
		return ErrFixedAssignmentFileRootInvalid
	}
	for _, binding := range existing {
		if fixedAssignmentLogicalPathWithin(logicalRoot, binding.root.LogicalRoot) ||
			fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, logicalRoot) {
			return ErrFixedAssignmentFileRootInvalid
		}
	}
	return nil
}

func (*FixedAssignmentFilesRouter) FixedAssignmentKernelConfinedFileAdapter() {}

func (a *FixedAssignmentFilesRouter) ApprovedReadOnlyRoots() []workspacefiles.WorkspaceRoot {
	if a == nil || len(a.readOnly) == 0 {
		return nil
	}
	result := make([]workspacefiles.WorkspaceRoot, 0, len(a.readOnly))
	for _, binding := range a.readOnly {
		result = append(result, binding.root)
	}
	sort.Slice(result, func(left int, right int) bool {
		return result[left].LogicalRoot < result[right].LogicalRoot
	})
	return result
}

func (a *FixedAssignmentFilesRouter) KernelReadOnlyMountsValidated() bool {
	if a == nil || len(a.readOnly) == 0 {
		return false
	}
	for _, binding := range a.readOnly {
		if !binding.kernelReadOnlyValidated {
			return false
		}
	}
	return true
}

func (a *FixedAssignmentFilesRouter) Close() error {
	if a == nil {
		return nil
	}
	var closeErr error
	for index := range a.readOnly {
		closeErr = errors.Join(closeErr, a.readOnly[index].adapter.Close())
		a.readOnly[index].adapter = nil
	}
	a.readOnly = nil
	if a.base != nil {
		closeErr = errors.Join(closeErr, a.base.Close())
		a.base = nil
	}
	return closeErr
}

func (a *FixedAssignmentFilesRouter) ListDirectory(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	includeHidden bool,
) (workspacefiles.DirectoryListing, error) {
	adapter, selectedRoot, readOnly, err := a.route(root, logicalPath)
	if err != nil {
		return workspacefiles.DirectoryListing{}, err
	}
	if !readOnly {
		virtualChildren, virtualParent, err := a.fixedAssignmentVirtualChildren(
			logicalPath,
		)
		if err != nil {
			return workspacefiles.DirectoryListing{}, err
		}
		if virtualParent {
			return a.listFixedAssignmentVirtualParent(
				ctx,
				logicalPath,
				includeHidden,
				virtualChildren,
			)
		}
	}
	return adapter.ListDirectory(ctx, selectedRoot, logicalPath, includeHidden)
}

func (a *FixedAssignmentFilesRouter) ShouldPrefetchDirectory(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) bool {
	adapter, selectedRoot, _, err := a.route(root, logicalPath)
	return err == nil && adapter.ShouldPrefetchDirectory(selectedRoot, logicalPath)
}

func (a *FixedAssignmentFilesRouter) CreateFile(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.CreateFile(ctx, a.baseRoot, logicalPath)
}

func (a *FixedAssignmentFilesRouter) ReadFile(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	maxBytes int64,
) (workspacefiles.FileContent, error) {
	adapter, selectedRoot, readOnly, err := a.route(root, logicalPath)
	if err != nil {
		return workspacefiles.FileContent{}, err
	}
	if !readOnly && a.isFixedAssignmentVirtualParent(logicalPath) {
		return workspacefiles.FileContent{}, workspacefiles.ErrInvalidEntryKind
	}
	return adapter.ReadFile(ctx, selectedRoot, logicalPath, maxBytes)
}

func (a *FixedAssignmentFilesRouter) WriteTextFile(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	content string,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.WriteTextFile(ctx, a.baseRoot, logicalPath, content)
}

func (a *FixedAssignmentFilesRouter) CreateDirectory(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.CreateDirectory(ctx, a.baseRoot, logicalPath)
}

func (a *FixedAssignmentFilesRouter) DeleteEntry(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	kind workspacefiles.EntryKind,
) error {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return err
	}
	return a.base.DeleteEntry(ctx, a.baseRoot, logicalPath, kind)
}

func (a *FixedAssignmentFilesRouter) MoveEntry(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	targetDirectoryPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	if err := a.requireWritable(root, targetDirectoryPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		targetDirectoryPath.String()+"/"+workspacefiles.LogicalPathBase(logicalPath),
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	if err := a.requireWritableTree(root, targetPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.MoveEntry(ctx, a.baseRoot, logicalPath, targetDirectoryPath)
}

func (a *FixedAssignmentFilesRouter) RenameEntry(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	newName string,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		workspacefiles.LogicalPathDir(logicalPath).String()+"/"+newName,
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	if err := a.requireWritableTree(root, targetPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.RenameEntry(ctx, a.baseRoot, logicalPath, newName)
}

func (a *FixedAssignmentFilesRouter) CopyEntry(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if err := a.requireWritableTree(root, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.base.copyEntryWithTargetPolicy(
		ctx,
		a.baseRoot,
		logicalPath,
		func(targetPath workspacefiles.LogicalPath) error {
			return a.requireWritableTree(a.baseRoot, targetPath)
		},
	)
}

func (a *FixedAssignmentFilesRouter) UploadFiles(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	targetDirectoryPath workspacefiles.LogicalPath,
	_ []string,
	_ bool,
) ([]workspacefiles.FileEntry, error) {
	if err := a.requireWritable(root, targetDirectoryPath); err != nil {
		return nil, err
	}
	return nil, workspacefiles.ErrInvalidUploadSource
}

func (a *FixedAssignmentFilesRouter) PreflightUploadFiles(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	targetDirectoryPath workspacefiles.LogicalPath,
	_ []string,
) ([]workspacefiles.UploadConflict, error) {
	if err := a.requireWritable(root, targetDirectoryPath); err != nil {
		return nil, err
	}
	return nil, workspacefiles.ErrInvalidUploadSource
}

func (a *FixedAssignmentFilesRouter) Search(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	input workspacefiles.SearchInput,
) (workspacefiles.SearchResult, error) {
	if a == nil || a.base == nil {
		return workspacefiles.SearchResult{}, ErrFixedAssignmentFileRootInvalid
	}
	searchValue := input.Within
	if strings.TrimSpace(searchValue) == "" && root != a.baseRoot {
		searchValue = root.LogicalRoot
	}
	searchPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		searchValue,
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.SearchResult{}, err
	}
	adapter, selectedRoot, readOnly, err := a.route(root, searchPath)
	if err != nil {
		return workspacefiles.SearchResult{}, err
	}
	input.Within = searchPath.String()
	if !readOnly &&
		(searchPath == workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot) ||
			a.isFixedAssignmentVirtualParent(searchPath)) {
		return a.searchAcrossFixedAssignmentRoots(ctx, searchPath, input)
	}
	result, err := adapter.Search(ctx, selectedRoot, input)
	if err != nil || readOnly {
		return result, err
	}
	result.Entries = a.filterFixedAssignmentShadowSearchEntries(result.Entries)
	return result, nil
}

func (a *FixedAssignmentFilesRouter) requireWritable(
	root workspacefiles.WorkspaceRoot,
	logicalPaths ...workspacefiles.LogicalPath,
) error {
	return a.requireWritablePolicy(root, false, logicalPaths...)
}

func (a *FixedAssignmentFilesRouter) requireWritableTree(
	root workspacefiles.WorkspaceRoot,
	logicalPaths ...workspacefiles.LogicalPath,
) error {
	return a.requireWritablePolicy(root, true, logicalPaths...)
}

func (a *FixedAssignmentFilesRouter) requireWritablePolicy(
	root workspacefiles.WorkspaceRoot,
	protectDescendants bool,
	logicalPaths ...workspacefiles.LogicalPath,
) error {
	for _, logicalPath := range logicalPaths {
		_, _, readOnly, err := a.route(root, logicalPath)
		if err != nil {
			return err
		}
		if readOnly {
			return workspacefiles.ErrReadOnlyPath
		}
		if !protectDescendants {
			continue
		}
		normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			logicalPath.String(),
			a.baseRoot.LogicalRoot,
		)
		if err != nil {
			return err
		}
		for _, binding := range a.readOnly {
			if fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, normalizedPath.String()) {
				return workspacefiles.ErrReadOnlyPath
			}
		}
	}
	return nil
}

func (a *FixedAssignmentFilesRouter) route(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (*FixedAssignmentFilesAdapter, workspacefiles.WorkspaceRoot, bool, error) {
	if a == nil || a.base == nil {
		return nil, workspacefiles.WorkspaceRoot{}, false, ErrFixedAssignmentFileRootInvalid
	}
	if root == a.baseRoot {
		if err := a.base.validateRoot(root); err != nil {
			return nil, workspacefiles.WorkspaceRoot{}, false, err
		}
		normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			logicalPath.String(),
			a.baseRoot.LogicalRoot,
		)
		if err != nil {
			return nil, workspacefiles.WorkspaceRoot{}, false, err
		}
		for _, binding := range a.readOnly {
			if fixedAssignmentLogicalPathWithin(normalizedPath.String(), binding.root.LogicalRoot) {
				if binding.adapter == nil {
					return nil, workspacefiles.WorkspaceRoot{}, false, ErrFixedAssignmentFileRootInvalid
				}
				return binding.adapter, binding.root, true, nil
			}
		}
		return a.base, a.baseRoot, false, nil
	}
	for _, binding := range a.readOnly {
		if root != binding.root {
			continue
		}
		if binding.adapter == nil {
			return nil, workspacefiles.WorkspaceRoot{}, false, ErrFixedAssignmentFileRootInvalid
		}
		if _, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			logicalPath.String(),
			binding.root.LogicalRoot,
		); err != nil {
			return nil, workspacefiles.WorkspaceRoot{}, false, err
		}
		return binding.adapter, binding.root, true, nil
	}
	return nil, workspacefiles.WorkspaceRoot{}, false, workspacefiles.ErrPathEscapesRoot
}

func fixedAssignmentLogicalPathWithin(value string, root string) bool {
	root = strings.TrimSuffix(root, "/")
	return value == root || strings.HasPrefix(value, root+"/")
}

var _ workspacefiles.FileAdapter = (*FixedAssignmentFilesRouter)(nil)
var _ workspacefiles.DirectoryTreePrefetchPolicy = (*FixedAssignmentFilesRouter)(nil)
