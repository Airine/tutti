package workspace

import (
	"context"
	"errors"
	"os"
	"sort"
	"strings"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

// fixedAssignmentVirtualChildren returns the trusted read-only namespace's
// immediate children below logicalPath. Synthetic entries intentionally omit
// physical-root timestamps and other filesystem metadata.
func (a *FixedAssignmentFilesRouter) fixedAssignmentVirtualChildren(
	logicalPath workspacefiles.LogicalPath,
) (map[string]workspacefiles.FileEntry, bool, error) {
	if a == nil || a.base == nil {
		return nil, false, ErrFixedAssignmentFileRootInvalid
	}
	normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		logicalPath.String(),
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return nil, false, err
	}

	children := make(map[string]workspacefiles.FileEntry)
	for _, binding := range a.readOnly {
		if binding.adapter == nil {
			return nil, false, ErrFixedAssignmentFileRootInvalid
		}
		if binding.root.LogicalRoot == normalizedPath.String() ||
			!fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, normalizedPath.String()) {
			continue
		}
		relative := strings.TrimPrefix(
			binding.root.LogicalRoot,
			strings.TrimSuffix(normalizedPath.String(), "/")+"/",
		)
		name, _, _ := strings.Cut(relative, "/")
		if name == "" {
			return nil, false, ErrFixedAssignmentFileRootInvalid
		}
		childPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			normalizedPath.String()+"/"+name,
			a.baseRoot.LogicalRoot,
		)
		if err != nil {
			return nil, false, err
		}
		entry := workspacefiles.FileEntry{
			Path:        childPath,
			Name:        name,
			Kind:        workspacefiles.EntryKindDirectory,
			HasChildren: true,
		}
		children[name] = entry
	}
	return children, len(children) > 0, nil
}

func (a *FixedAssignmentFilesRouter) listFixedAssignmentVirtualParent(
	ctx context.Context,
	logicalPath workspacefiles.LogicalPath,
	includeHidden bool,
	virtualChildren map[string]workspacefiles.FileEntry,
) (workspacefiles.DirectoryListing, error) {
	if err := ctx.Err(); err != nil {
		return workspacefiles.DirectoryListing{}, err
	}
	directory, exists, err := a.openFixedAssignmentBaseVirtualDirectory(ctx, logicalPath)
	if err != nil {
		return workspacefiles.DirectoryListing{}, err
	}
	entries := make([]workspacefiles.FileEntry, 0, len(virtualChildren))
	seenVirtual := make(map[string]struct{}, len(virtualChildren))
	if exists {
		directoryEntries, readErr := directory.ReadDir(-1)
		closeErr := directory.Close()
		if readErr != nil {
			return workspacefiles.DirectoryListing{}, fixedAssignmentFileError(readErr, logicalPath)
		}
		if closeErr != nil {
			return workspacefiles.DirectoryListing{}, closeErr
		}
		for _, directoryEntry := range directoryEntries {
			if err := ctx.Err(); err != nil {
				return workspacefiles.DirectoryListing{}, err
			}
			name := directoryEntry.Name()
			childPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
				logicalPath.String()+"/"+name,
				a.baseRoot.LogicalRoot,
			)
			if err != nil {
				return workspacefiles.DirectoryListing{}, err
			}
			if virtualEntry, virtual := virtualChildren[name]; virtual {
				if err := a.validateFixedAssignmentVirtualCollision(ctx, childPath); err != nil {
					return workspacefiles.DirectoryListing{}, err
				}
				if includeHidden || !strings.HasPrefix(name, ".") {
					entries = append(entries, virtualEntry)
				}
				seenVirtual[name] = struct{}{}
				continue
			}
			if !includeHidden && strings.HasPrefix(name, ".") {
				continue
			}
			entry, err := a.base.fileEntry(a.baseRoot, childPath)
			if err != nil {
				return workspacefiles.DirectoryListing{}, err
			}
			entries = append(entries, entry)
		}
	}
	missingVirtualNames := make([]string, 0, len(virtualChildren))
	for name := range virtualChildren {
		if _, seen := seenVirtual[name]; seen {
			continue
		}
		missingVirtualNames = append(missingVirtualNames, name)
	}
	sort.Strings(missingVirtualNames)
	for _, name := range missingVirtualNames {
		if !includeHidden && strings.HasPrefix(name, ".") {
			continue
		}
		entries = append(entries, virtualChildren[name])
	}
	sortFileEntries(entries)
	return workspacefiles.DirectoryListing{
		WorkspaceID:   a.baseRoot.WorkspaceID,
		Root:          workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot),
		DirectoryPath: logicalPath,
		Entries:       entries,
	}, nil
}

// openFixedAssignmentBaseVirtualDirectory opens every namespace component
// without following symlinks. Missing writable ancestors are valid because the
// approved namespace itself supplies the virtual directory chain.
func (a *FixedAssignmentFilesRouter) openFixedAssignmentBaseVirtualDirectory(
	ctx context.Context,
	logicalPath workspacefiles.LogicalPath,
) (*os.File, bool, error) {
	if a == nil || a.base == nil || a.base.root == nil {
		return nil, false, ErrFixedAssignmentFileRootInvalid
	}
	if err := a.base.validateRoot(a.baseRoot); err != nil {
		return nil, false, err
	}
	normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		logicalPath.String(),
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return nil, false, err
	}
	relative, err := workspacefiles.LogicalRelativePath(
		normalizedPath,
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return nil, false, err
	}
	current, err := a.base.root.Open(".")
	if err != nil {
		return nil, false, fixedAssignmentFileError(err, normalizedPath)
	}
	if err := a.base.validateOpenedFileMount(current, workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot)); err != nil {
		_ = current.Close()
		return nil, false, err
	}
	if relative == "" {
		return current, true, nil
	}

	currentPath := workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot)
	for _, name := range strings.Split(relative, "/") {
		if err := ctx.Err(); err != nil {
			_ = current.Close()
			return nil, false, err
		}
		childPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			currentPath.String()+"/"+name,
			a.baseRoot.LogicalRoot,
		)
		if err != nil {
			_ = current.Close()
			return nil, false, err
		}
		next, openErr := fixedAssignmentFileOpenNoFollow(
			current,
			name,
			os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
			0,
		)
		if openErr != nil {
			_ = current.Close()
			if errors.Is(openErr, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, false, fixedAssignmentFileNoFollowError(openErr, childPath)
		}
		if err := a.base.validateOpenedFileMount(next, childPath); err != nil {
			_ = next.Close()
			_ = current.Close()
			return nil, false, err
		}
		info, statErr := next.Stat()
		if statErr != nil {
			_ = next.Close()
			_ = current.Close()
			return nil, false, fixedAssignmentFileError(statErr, childPath)
		}
		if !info.IsDir() {
			_ = next.Close()
			_ = current.Close()
			return nil, false, workspacefiles.ErrInvalidEntryKind
		}
		_ = current.Close()
		current = next
		currentPath = childPath
	}
	return current, true, nil
}

func (a *FixedAssignmentFilesRouter) validateFixedAssignmentVirtualCollision(
	ctx context.Context,
	logicalPath workspacefiles.LogicalPath,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	parentPath := workspacefiles.LogicalPathDir(logicalPath)
	parent, exists, err := a.openFixedAssignmentBaseVirtualDirectory(ctx, parentPath)
	if err != nil {
		return err
	}
	if !exists {
		return ErrFixedAssignmentFileRootInvalid
	}
	defer parent.Close()
	opened, err := fixedAssignmentFileOpenNoFollow(
		parent,
		workspacefiles.LogicalPathBase(logicalPath),
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if err != nil {
		return fixedAssignmentFileNoFollowError(err, logicalPath)
	}
	defer opened.Close()
	if err := a.base.validateOpenedFileMount(opened, logicalPath); err != nil {
		return err
	}
	info, err := opened.Stat()
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	if !info.IsDir() {
		return workspacefiles.ErrInvalidEntryKind
	}
	return nil
}

func (a *FixedAssignmentFilesRouter) isFixedAssignmentVirtualParent(
	logicalPath workspacefiles.LogicalPath,
) bool {
	if a == nil {
		return false
	}
	normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		logicalPath.String(),
		a.baseRoot.LogicalRoot,
	)
	if err != nil {
		return false
	}
	for _, binding := range a.readOnly {
		if binding.root.LogicalRoot != normalizedPath.String() &&
			fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, normalizedPath.String()) {
			return true
		}
	}
	return false
}

func (a *FixedAssignmentFilesRouter) filterFixedAssignmentShadowSearchEntries(
	entries []workspacefiles.SearchEntry,
) []workspacefiles.SearchEntry {
	filtered := make([]workspacefiles.SearchEntry, 0, len(entries))
	for _, entry := range entries {
		normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			entry.Path.String(),
			a.baseRoot.LogicalRoot,
		)
		if err != nil || a.fixedAssignmentPathTouchesReadOnlyNamespace(normalizedPath) {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

func (a *FixedAssignmentFilesRouter) fixedAssignmentPathTouchesReadOnlyNamespace(
	logicalPath workspacefiles.LogicalPath,
) bool {
	for _, binding := range a.readOnly {
		if fixedAssignmentLogicalPathWithin(logicalPath.String(), binding.root.LogicalRoot) ||
			fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, logicalPath.String()) {
			return true
		}
	}
	return false
}
