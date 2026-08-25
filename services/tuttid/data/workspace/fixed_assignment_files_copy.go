package workspace

import (
	"context"
	"io"
	"os"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func (a *FixedAssignmentFilesAdapter) CopyEntry(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	return a.copyEntryWithTargetPolicy(ctx, root, logicalPath, nil)
}

// copyEntryWithTargetPolicy lets the multi-root router authorize the concrete
// duplicate name after it has been selected from the pinned parent directory.
// The client does not supply that name, so service-level source validation
// alone cannot protect a separately rooted logical sibling from being shadowed.
func (a *FixedAssignmentFilesAdapter) copyEntryWithTargetPolicy(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	validateTarget func(workspacefiles.LogicalPath) error,
) (workspacefiles.FileEntry, error) {
	parentPath := workspacefiles.LogicalPathDir(logicalPath)
	parent, err := a.openDirectory(root, parentPath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer parent.Close()

	parentFile, err := parent.Open(".")
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, parentPath)
	}
	defer parentFile.Close()
	entries, readErr := parentFile.ReadDir(-1)
	if readErr != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(readErr, parentPath)
	}
	existingNames := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		existingNames[entry.Name()] = struct{}{}
	}
	targetName := duplicateEntryName(workspacefiles.LogicalPathBase(logicalPath), existingNames)
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		parentPath.String()+"/"+targetName,
		root.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	if validateTarget != nil {
		if err := validateTarget(targetPath); err != nil {
			return workspacefiles.FileEntry{}, err
		}
	}

	_, err = a.copyEntryWithinRoot(
		ctx,
		parentFile,
		workspacefiles.LogicalPathBase(logicalPath),
		parentFile,
		targetName,
		logicalPath,
	)
	if err != nil {
		// Do not remove a partial target by name here. A workspace process can
		// replace that name after creation; path-based cleanup could then delete
		// an entry this operation never created. The fixed service intentionally
		// does not prewalk mutable physical names; stable or raced invalid
		// descendants therefore leave a bounded partial entry for explicit user
		// cleanup rather than risking an out-of-root traversal during preflight.
		return workspacefiles.FileEntry{}, err
	}
	return a.fileEntry(root, targetPath)
}

func (a *FixedAssignmentFilesAdapter) copyEntryWithinRoot(
	ctx context.Context,
	sourceParent *os.File,
	sourceName string,
	targetParent *os.File,
	targetName string,
	sourceLogicalPath workspacefiles.LogicalPath,
) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	source, err := fixedAssignmentFileOpenNoFollow(
		sourceParent,
		sourceName,
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if err != nil {
		return false, fixedAssignmentFileNoFollowError(err, sourceLogicalPath)
	}
	defer source.Close()
	if err := a.validateOpenedFileMount(source, sourceLogicalPath); err != nil {
		return false, err
	}
	info, err := source.Stat()
	if err != nil {
		return false, fixedAssignmentFileError(err, sourceLogicalPath)
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return false, workspacefiles.ErrInvalidEntryKind
	}
	if info.Mode().IsRegular() {
		return a.copyRegularFile(
			source,
			targetParent,
			targetName,
			info.Mode(),
			sourceLogicalPath,
		)
	}

	entries, readErr := source.ReadDir(-1)
	if readErr != nil {
		return false, fixedAssignmentFileError(readErr, sourceLogicalPath)
	}

	if err := fixedAssignmentFileMkdirAt(targetParent, targetName, info.Mode().Perm()); err != nil {
		return false, fixedAssignmentFileError(err, sourceLogicalPath)
	}
	targetDirectory, err := fixedAssignmentFileOpenNoFollow(
		targetParent,
		targetName,
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if err != nil {
		return true, fixedAssignmentFileNoFollowError(err, sourceLogicalPath)
	}
	defer targetDirectory.Close()
	if err := a.validateOpenedFileMount(targetDirectory, sourceLogicalPath); err != nil {
		return true, err
	}
	targetInfo, err := targetDirectory.Stat()
	if err != nil {
		return true, fixedAssignmentFileError(err, sourceLogicalPath)
	}
	if !targetInfo.IsDir() {
		return true, workspacefiles.ErrInvalidEntryKind
	}

	for _, entry := range entries {
		childPath := workspacefiles.LogicalPath(sourceLogicalPath.String() + "/" + entry.Name())
		_, err := a.copyEntryWithinRoot(
			ctx,
			source,
			entry.Name(),
			targetDirectory,
			entry.Name(),
			childPath,
		)
		if err != nil {
			return true, err
		}
	}
	return true, nil
}

func (a *FixedAssignmentFilesAdapter) copyRegularFile(
	source *os.File,
	targetParent *os.File,
	targetName string,
	mode os.FileMode,
	logicalPath workspacefiles.LogicalPath,
) (bool, error) {
	sourceInfo, err := source.Stat()
	if err != nil {
		return false, fixedAssignmentFileError(err, logicalPath)
	}
	if !sourceInfo.Mode().IsRegular() {
		return false, workspacefiles.ErrInvalidEntryKind
	}

	target, err := fixedAssignmentFileOpenNoFollow(
		targetParent,
		targetName,
		os.O_WRONLY|os.O_CREATE|os.O_EXCL|fixedAssignmentFileNonblockFlag(),
		mode.Perm(),
	)
	if err != nil {
		return false, fixedAssignmentFileNoFollowError(err, logicalPath)
	}
	if err := a.validateOpenedFileMount(target, logicalPath); err != nil {
		_ = target.Close()
		return true, err
	}
	_, copyErr := io.Copy(target, source)
	closeErr := target.Close()
	if copyErr != nil {
		return true, fixedAssignmentFileError(copyErr, logicalPath)
	}
	if closeErr != nil {
		return true, closeErr
	}
	return true, nil
}
