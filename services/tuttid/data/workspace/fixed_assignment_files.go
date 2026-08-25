package workspace

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

var (
	ErrFixedAssignmentFileRootInvalid = errors.New("fixed assignment file root is invalid")
	errFixedAssignmentMountBoundary   = errors.New("fixed assignment file path crosses mount boundary")
)

// FixedAssignmentFilesAdapter performs every filesystem operation relative to
// one persistent os.Root handle. It is intentionally separate from the Local
// adapter: Local preserves its host-filesystem contract, while fixed mode must
// never turn a validated logical path back into an ambient absolute operation.
// Relative symlinks may resolve only within the same assignment root and mount;
// copy/delete reject symlink entries rather than materializing their targets.
type FixedAssignmentFilesAdapter struct {
	configuredRoot workspacefiles.WorkspaceRoot
	kernelRoot     *os.File
	mountIdentity  uint64
	root           *os.Root

	MaxSearchCandidates int
	IgnoredDirectories  map[string]struct{}
}

func NewFixedAssignmentFilesAdapter(
	configuredRoot workspacefiles.WorkspaceRoot,
) (*FixedAssignmentFilesAdapter, error) {
	if strings.TrimSpace(configuredRoot.WorkspaceID) == "" ||
		strings.TrimSpace(configuredRoot.LogicalRoot) == "" ||
		strings.TrimSpace(configuredRoot.PhysicalRoot) == "" ||
		workspacefiles.NormalizeLogicalRoot(configuredRoot.LogicalRoot).String() != configuredRoot.LogicalRoot ||
		configuredRoot.LogicalRoot == "/" {
		return nil, ErrFixedAssignmentFileRootInvalid
	}
	physicalRoot, err := filepath.Abs(configuredRoot.PhysicalRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve root: %w", ErrFixedAssignmentFileRootInvalid, err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(physicalRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: canonicalize root: %w", ErrFixedAssignmentFileRootInvalid, err)
	}
	canonicalRoot = filepath.Clean(canonicalRoot)
	if !filepath.IsAbs(configuredRoot.PhysicalRoot) ||
		filepath.Clean(configuredRoot.PhysicalRoot) != canonicalRoot ||
		filepath.Dir(canonicalRoot) == canonicalRoot {
		return nil, ErrFixedAssignmentFileRootInvalid
	}

	root, err := os.OpenRoot(canonicalRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: open root: %w", ErrFixedAssignmentFileRootInvalid, err)
	}
	// Derive the kernel-validation dirfd from this exact os.Root. Opening the
	// configured path a second time would create a swap window in which path
	// validation and the actual rooted operations could bind different trees.
	kernelRoot, err := root.Open(".")
	if err != nil {
		_ = root.Close()
		return nil, fmt.Errorf("%w: open root descriptor: %w", ErrFixedAssignmentFileRootInvalid, err)
	}
	if err := fixedAssignmentFileValidateKernelPath(kernelRoot, "."); err != nil {
		_ = kernelRoot.Close()
		_ = root.Close()
		return nil, fmt.Errorf("%w: validate kernel root: %w", ErrFixedAssignmentFileRootInvalid, err)
	}
	mountIdentity, err := fixedAssignmentFileMountIdentity(kernelRoot)
	if err != nil {
		_ = kernelRoot.Close()
		_ = root.Close()
		return nil, fmt.Errorf("%w: inspect root mount: %w", ErrFixedAssignmentFileRootInvalid, err)
	}

	return &FixedAssignmentFilesAdapter{
		configuredRoot: configuredRoot,
		kernelRoot:     kernelRoot,
		mountIdentity:  mountIdentity,
		root:           root,
	}, nil
}

func (*FixedAssignmentFilesAdapter) FixedAssignmentKernelConfinedFileAdapter() {}

func (a *FixedAssignmentFilesAdapter) Close() error {
	if a == nil {
		return nil
	}
	var closeErr error
	if a.kernelRoot != nil {
		closeErr = errors.Join(closeErr, a.kernelRoot.Close())
		a.kernelRoot = nil
	}
	if a.root != nil {
		closeErr = errors.Join(closeErr, a.root.Close())
		a.root = nil
	}
	return closeErr
}

func (a *FixedAssignmentFilesAdapter) ListDirectory(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	includeHidden bool,
) (workspacefiles.DirectoryListing, error) {
	directory, err := a.openDirectory(root, logicalPath)
	if err != nil {
		return workspacefiles.DirectoryListing{}, err
	}
	defer directory.Close()

	file, err := directory.Open(".")
	if err != nil {
		return workspacefiles.DirectoryListing{}, fixedAssignmentFileError(err, logicalPath)
	}
	entries, readErr := file.ReadDir(-1)
	closeErr := file.Close()
	if readErr != nil {
		return workspacefiles.DirectoryListing{}, fixedAssignmentFileError(readErr, logicalPath)
	}
	if closeErr != nil {
		return workspacefiles.DirectoryListing{}, closeErr
	}

	result := make([]workspacefiles.FileEntry, 0, len(entries))
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return workspacefiles.DirectoryListing{}, err
		}
		if !includeHidden && strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		childPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			logicalPath.String()+"/"+entry.Name(),
			root.LogicalRoot,
		)
		if err != nil {
			return workspacefiles.DirectoryListing{}, err
		}
		child, err := a.fileEntry(root, childPath)
		if err != nil {
			return workspacefiles.DirectoryListing{}, err
		}
		result = append(result, child)
	}
	sortFileEntries(result)
	return workspacefiles.DirectoryListing{
		WorkspaceID:   root.WorkspaceID,
		Root:          workspacefiles.NormalizeLogicalRoot(root.LogicalRoot),
		DirectoryPath: logicalPath,
		Entries:       result,
	}, nil
}

func (*FixedAssignmentFilesAdapter) ShouldPrefetchDirectory(
	workspacefiles.WorkspaceRoot,
	workspacefiles.LogicalPath,
) bool {
	return true
}

func (a *FixedAssignmentFilesAdapter) CreateFile(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	parent, name, err := a.openParent(root, logicalPath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer parent.Close()

	file, err := parent.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	if err := a.validateOpenedFileMount(file, logicalPath); err != nil {
		_ = file.Close()
		// Never clean up by a mutable workspace name. Another process can
		// replace the entry after creation; removing that name could delete an
		// object this operation did not create. A failed create may therefore
		// leave one bounded empty file for explicit cleanup.
		return workspacefiles.FileEntry{}, err
	}
	if err := file.Close(); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.fileEntry(root, logicalPath)
}

func (a *FixedAssignmentFilesAdapter) ReadFile(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	maxBytes int64,
) (workspacefiles.FileContent, error) {
	file, info, err := a.openRegularFile(root, logicalPath, os.O_RDONLY)
	if err != nil {
		return workspacefiles.FileContent{}, err
	}
	defer file.Close()
	if maxBytes > 0 && info.Size() > maxBytes {
		return workspacefiles.FileContent{}, workspacefiles.ErrFileTooLarge
	}
	limit := maxBytes
	if limit <= 0 {
		limit = workspacefiles.DefaultReadFileMaxBytes
	}
	bytes, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return workspacefiles.FileContent{}, fixedAssignmentFileError(err, logicalPath)
	}
	if int64(len(bytes)) > limit {
		return workspacefiles.FileContent{}, workspacefiles.ErrFileTooLarge
	}
	return workspacefiles.FileContent{
		Path:      logicalPath,
		Name:      workspacefiles.LogicalPathBase(logicalPath),
		Bytes:     bytes,
		SizeBytes: int64(len(bytes)),
	}, nil
}

func (a *FixedAssignmentFilesAdapter) WriteTextFile(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	content string,
) (workspacefiles.FileEntry, error) {
	file, _, err := a.openRegularFile(root, logicalPath, os.O_WRONLY)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer file.Close()
	// Validate the opened descriptor before truncating so a mounted file cannot
	// be modified as a side effect of the mount-boundary check.
	if err := file.Truncate(0); err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	if _, err := io.WriteString(file, content); err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	return a.fileEntry(root, logicalPath)
}

func (a *FixedAssignmentFilesAdapter) CreateDirectory(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	parent, name, err := a.openParent(root, logicalPath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer parent.Close()
	if err := parent.Mkdir(name, 0o755); err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	entry, err := a.fileEntry(root, logicalPath)
	if err != nil {
		// As with CreateFile, do not remove a mutable name on a post-create
		// failure. A raced replacement must never become cleanup collateral.
		return workspacefiles.FileEntry{}, err
	}
	return entry, nil
}

func (a *FixedAssignmentFilesAdapter) DeleteEntry(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	kind workspacefiles.EntryKind,
) error {
	parent, name, err := a.openParent(root, logicalPath)
	if err != nil {
		return err
	}
	defer parent.Close()
	parentFile, err := parent.Open(".")
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	defer parentFile.Close()
	return a.removeEntry(parentFile, name, logicalPath, kind)
}

func (a *FixedAssignmentFilesAdapter) MoveEntry(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	targetDirectoryPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		targetDirectoryPath.String()+"/"+workspacefiles.LogicalPathBase(logicalPath),
		root.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.renameEntry(root, logicalPath, targetPath)
}

func (a *FixedAssignmentFilesAdapter) RenameEntry(
	_ context.Context,
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	newName string,
) (workspacefiles.FileEntry, error) {
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		workspacefiles.LogicalPathDir(logicalPath).String()+"/"+newName,
		root.LogicalRoot,
	)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	return a.renameEntry(root, logicalPath, targetPath)
}

func (a *FixedAssignmentFilesAdapter) renameEntry(
	root workspacefiles.WorkspaceRoot,
	sourcePath workspacefiles.LogicalPath,
	targetPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if sourcePath == targetPath {
		return a.fileEntry(root, sourcePath)
	}
	sourceParent, sourceName, err := a.openParent(root, sourcePath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer sourceParent.Close()
	targetParent, targetName, err := a.openParent(root, targetPath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	defer targetParent.Close()

	if err := a.validateEntryForMutation(sourceParent, sourceName, sourcePath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	if _, err := targetParent.Lstat(targetName); err == nil {
		return workspacefiles.FileEntry{}, workspacefiles.ErrEntryAlreadyExists
	} else if !errors.Is(err, os.ErrNotExist) {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, targetPath)
	}

	sourceDirectory, err := sourceParent.Open(".")
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, sourcePath)
	}
	defer sourceDirectory.Close()
	targetDirectory, err := targetParent.Open(".")
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, targetPath)
	}
	defer targetDirectory.Close()
	if err := fixedAssignmentFileRenameNoReplace(sourceDirectory, sourceName, targetDirectory, targetName); err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, targetPath)
	}
	return a.fileEntry(root, targetPath)
}

func (*FixedAssignmentFilesAdapter) UploadFiles(
	context.Context,
	workspacefiles.WorkspaceRoot,
	workspacefiles.LogicalPath,
	[]string,
	bool,
) ([]workspacefiles.FileEntry, error) {
	return nil, workspacefiles.ErrInvalidUploadSource
}

func (*FixedAssignmentFilesAdapter) PreflightUploadFiles(
	context.Context,
	workspacefiles.WorkspaceRoot,
	workspacefiles.LogicalPath,
	[]string,
) ([]workspacefiles.UploadConflict, error) {
	return nil, workspacefiles.ErrInvalidUploadSource
}

func (a *FixedAssignmentFilesAdapter) fileEntry(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (workspacefiles.FileEntry, error) {
	if err := a.validateRoot(root); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	relative, err := a.relativePath(root, logicalPath)
	if err != nil {
		return workspacefiles.FileEntry{}, err
	}
	opened, err := a.root.OpenFile(relative, os.O_RDONLY|fixedAssignmentFileNonblockFlag(), 0)
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}
	defer opened.Close()
	if err := a.validateOpenedFileMount(opened, logicalPath); err != nil {
		return workspacefiles.FileEntry{}, err
	}
	info, err := opened.Stat()
	if err != nil {
		return workspacefiles.FileEntry{}, fixedAssignmentFileError(err, logicalPath)
	}

	kind := entryKind(info.Mode())
	if kind == workspacefiles.EntryKindUnknown {
		return workspacefiles.FileEntry{}, workspacefiles.ErrInvalidEntryKind
	}
	var sizeBytes *int64
	hasChildren := false
	if kind == workspacefiles.EntryKindDirectory {
		children, readErr := opened.ReadDir(1)
		hasChildren = readErr == nil && len(children) > 0
	} else {
		size := info.Size()
		sizeBytes = &size
	}
	mtimeMs := info.ModTime().UnixMilli()
	createdTimeMs, lastOpenedMs := localFileTimeMetadata(info)
	return workspacefiles.FileEntry{
		Path:          logicalPath,
		Name:          workspacefiles.LogicalPathBase(logicalPath),
		Kind:          kind,
		HasChildren:   hasChildren,
		SizeBytes:     sizeBytes,
		MtimeMs:       &mtimeMs,
		CreatedTimeMs: createdTimeMs,
		LastOpenedMs:  lastOpenedMs,
	}, nil
}

func (a *FixedAssignmentFilesAdapter) openRegularFile(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
	flags int,
) (*os.File, fs.FileInfo, error) {
	relative, err := a.relativePath(root, logicalPath)
	if err != nil {
		return nil, nil, err
	}
	file, err := a.root.OpenFile(relative, flags|fixedAssignmentFileNonblockFlag(), 0)
	if err != nil {
		return nil, nil, fixedAssignmentFileError(err, logicalPath)
	}
	if err := a.validateOpenedFileMount(file, logicalPath); err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, fixedAssignmentFileError(err, logicalPath)
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, workspacefiles.ErrInvalidEntryKind
	}
	return file, info, nil
}

func (a *FixedAssignmentFilesAdapter) openDirectory(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (*os.Root, error) {
	relative, err := a.relativePath(root, logicalPath)
	if err != nil {
		return nil, err
	}
	directory, err := a.root.OpenRoot(relative)
	if err != nil {
		return nil, fixedAssignmentFileError(err, logicalPath)
	}
	file, err := directory.Open(".")
	if err != nil {
		_ = directory.Close()
		return nil, fixedAssignmentFileError(err, logicalPath)
	}
	if err := a.validateOpenedFileMount(file, logicalPath); err != nil {
		_ = file.Close()
		_ = directory.Close()
		return nil, err
	}
	if err := file.Close(); err != nil {
		_ = directory.Close()
		return nil, err
	}
	return directory, nil
}

func (a *FixedAssignmentFilesAdapter) openParent(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (*os.Root, string, error) {
	if workspacefiles.IsLogicalRoot(logicalPath, root.LogicalRoot) {
		return nil, "", workspacefiles.ErrRootDeleteForbidden
	}
	parentPath := workspacefiles.LogicalPathDir(logicalPath)
	parent, err := a.openDirectory(root, parentPath)
	if err != nil {
		return nil, "", err
	}
	name := workspacefiles.LogicalPathBase(logicalPath)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
		_ = parent.Close()
		return nil, "", workspacefiles.ErrInvalidPath
	}
	return parent, name, nil
}

func (a *FixedAssignmentFilesAdapter) relativePath(
	root workspacefiles.WorkspaceRoot,
	logicalPath workspacefiles.LogicalPath,
) (string, error) {
	if err := a.validateRoot(root); err != nil {
		return "", err
	}
	relative, err := workspacefiles.LogicalRelativePath(logicalPath, root.LogicalRoot)
	if err != nil {
		return "", err
	}
	if relative == "" {
		relative = "."
	} else {
		if strings.ContainsRune(relative, '\x00') || filepath.IsAbs(relative) {
			return "", workspacefiles.ErrPathEscapesRoot
		}
		relative = filepath.FromSlash(relative)
	}
	if err := fixedAssignmentFileValidateKernelPath(a.kernelRoot, relative); err != nil {
		return "", fixedAssignmentFileError(err, logicalPath)
	}
	return relative, nil
}

func (a *FixedAssignmentFilesAdapter) validateRoot(root workspacefiles.WorkspaceRoot) error {
	if a == nil || a.root == nil || a.kernelRoot == nil {
		return ErrFixedAssignmentFileRootInvalid
	}
	if root != a.configuredRoot {
		return workspacefiles.ErrPathEscapesRoot
	}
	return nil
}

func (a *FixedAssignmentFilesAdapter) validateOpenedFileMount(
	file *os.File,
	logicalPath workspacefiles.LogicalPath,
) error {
	identity, err := fixedAssignmentFileMountIdentity(file)
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	if identity != a.mountIdentity {
		return workspacefiles.ErrPathEscapesRoot
	}
	return nil
}

func (a *FixedAssignmentFilesAdapter) validateEntryForMutation(
	parent *os.Root,
	name string,
	logicalPath workspacefiles.LogicalPath,
) error {
	parentFile, err := parent.Open(".")
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	defer parentFile.Close()
	file, err := fixedAssignmentFileOpenNoFollow(
		parentFile,
		name,
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if err != nil {
		return fixedAssignmentFileNoFollowError(err, logicalPath)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	if !info.IsDir() && !info.Mode().IsRegular() {
		return workspacefiles.ErrInvalidEntryKind
	}
	return a.validateOpenedFileMount(file, logicalPath)
}

func (a *FixedAssignmentFilesAdapter) removeEntry(
	parent *os.File,
	name string,
	logicalPath workspacefiles.LogicalPath,
	wantKind workspacefiles.EntryKind,
) error {
	opened, err := fixedAssignmentFileOpenNoFollow(
		parent,
		name,
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if err != nil {
		return fixedAssignmentFileNoFollowError(err, logicalPath)
	}
	defer opened.Close()
	if err := a.validateOpenedFileMount(opened, logicalPath); err != nil {
		return err
	}
	info, err := opened.Stat()
	if err != nil {
		return fixedAssignmentFileError(err, logicalPath)
	}
	kind := entryKind(info.Mode())
	if kind == workspacefiles.EntryKindUnknown ||
		(wantKind == workspacefiles.EntryKindFile && kind != workspacefiles.EntryKindFile) ||
		(wantKind == workspacefiles.EntryKindDirectory && kind != workspacefiles.EntryKindDirectory) {
		return workspacefiles.ErrInvalidEntryKind
	}
	if kind == workspacefiles.EntryKindFile {
		return fixedAssignmentFileError(fixedAssignmentFileRemoveAt(parent, name, false), logicalPath)
	}

	entries, readErr := opened.ReadDir(-1)
	if readErr != nil {
		return fixedAssignmentFileError(readErr, logicalPath)
	}
	for _, entry := range entries {
		childPath := workspacefiles.LogicalPath(logicalPath.String() + "/" + entry.Name())
		if err := a.removeEntry(opened, entry.Name(), childPath, workspacefiles.EntryKindUnknown); err != nil {
			return err
		}
	}
	return fixedAssignmentFileError(fixedAssignmentFileRemoveAt(parent, name, true), logicalPath)
}

func fixedAssignmentFileNoFollowError(err error, logicalPath workspacefiles.LogicalPath) error {
	if errors.Is(err, syscall.ELOOP) ||
		errors.Is(err, syscall.ENODEV) ||
		errors.Is(err, syscall.ENXIO) {
		return workspacefiles.ErrInvalidEntryKind
	}
	return fixedAssignmentFileError(err, logicalPath)
}

func fixedAssignmentFileError(err error, logicalPath workspacefiles.LogicalPath) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("%w: %s", workspacefiles.ErrEntryNotFound, logicalPath)
	case errors.Is(err, os.ErrExist):
		return fmt.Errorf("%w: %s", workspacefiles.ErrEntryAlreadyExists, logicalPath)
	case errors.Is(err, errFixedAssignmentMountBoundary),
		errors.Is(err, syscall.EXDEV),
		errors.Is(err, syscall.ELOOP):
		return workspacefiles.ErrPathEscapesRoot
	case errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.EISDIR):
		return workspacefiles.ErrInvalidEntryKind
	default:
		return err
	}
}

var _ workspacefiles.FileAdapter = (*FixedAssignmentFilesAdapter)(nil)
var _ workspacefiles.DirectoryTreePrefetchPolicy = (*FixedAssignmentFilesAdapter)(nil)
