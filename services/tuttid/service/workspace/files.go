package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	pathpkg "path"
	"path/filepath"
	"strings"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

const defaultWorkspaceFileSearchBudget = 1500 * time.Millisecond

type FileService struct {
	Adapter workspacefiles.FileAdapter

	workspaceRootResolver workspacefiles.WorkspaceResolver
	fixedAssignmentPolicy FixedAssignmentWorkspacePolicy
}

func (s FileService) ListDirectory(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.DirectoryListInput,
) (workspacefiles.DirectoryListing, error) {
	result, err := s.domainService().ListDirectory(ctx, workspaceID, input)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) ListRecent(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.RecentListInput,
) (workspacefiles.DirectoryListing, error) {
	result, err := s.domainService().ListRecent(ctx, workspaceID, input)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) GetDirectoryTreeSnapshot(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.DirectoryTreeSnapshotInput,
) (workspacefiles.DirectoryTreeSnapshot, error) {
	result, err := s.domainService().GetDirectoryTreeSnapshot(ctx, workspaceID, input)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) CreateFile(
	ctx context.Context,
	workspaceID string,
	path string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().CreateFile(ctx, workspaceID, path)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) ReadFile(
	ctx context.Context,
	workspaceID string,
	path string,
	maxBytes int64,
) (workspacefiles.FileContent, error) {
	result, err := s.domainService().ReadFile(ctx, workspaceID, path, maxBytes)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) WriteTextFile(
	ctx context.Context,
	workspaceID string,
	path string,
	content string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().WriteTextFile(ctx, workspaceID, path, content)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) CreateDirectory(
	ctx context.Context,
	workspaceID string,
	path string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().CreateDirectory(ctx, workspaceID, path)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) DeleteEntry(
	ctx context.Context,
	workspaceID string,
	path string,
	kind workspacefiles.EntryKind,
) error {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return s.sanitizeFixedAssignmentError(err)
	}
	return s.sanitizeFixedAssignmentError(
		s.domainService().DeleteEntry(ctx, workspaceID, path, kind),
	)
}

func (s FileService) MoveEntry(
	ctx context.Context,
	workspaceID string,
	path string,
	targetDirectoryPath string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	if err := s.validateFixedAssignmentMutationPaths(ctx, workspaceID, targetDirectoryPath); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	if err := s.validateFixedAssignmentDerivedMutationTarget(
		ctx,
		workspaceID,
		path,
		targetDirectoryPath,
		workspacefiles.LogicalPathBase,
	); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().MoveEntry(ctx, workspaceID, path, targetDirectoryPath)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) RenameEntry(
	ctx context.Context,
	workspaceID string,
	path string,
	newName string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	if err := s.validateFixedAssignmentDerivedMutationTarget(
		ctx,
		workspaceID,
		path,
		"",
		func(workspacefiles.LogicalPath) string { return strings.TrimSpace(newName) },
	); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().RenameEntry(ctx, workspaceID, path, newName)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) CopyEntry(
	ctx context.Context,
	workspaceID string,
	path string,
) (workspacefiles.FileEntry, error) {
	if err := s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	if err := s.validateFixedAssignmentCopySource(ctx, workspaceID, path); err != nil {
		return workspacefiles.FileEntry{}, s.sanitizeFixedAssignmentError(err)
	}
	result, err := s.domainService().CopyEntry(ctx, workspaceID, path)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) UploadFiles(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.UploadInput,
) (workspacefiles.UploadResult, error) {
	if s.fixedAssignmentWorkspace() {
		if err := s.validateFixedAssignmentMutationPaths(
			ctx,
			workspaceID,
			input.TargetDirectoryPath,
		); err != nil {
			return workspacefiles.UploadResult{}, s.sanitizeFixedAssignmentError(err)
		}
		return workspacefiles.UploadResult{}, s.sanitizeFixedAssignmentError(fmt.Errorf(
			"%w: host-path uploads are disabled for fixed assignment workspaces",
			workspacefiles.ErrInvalidUploadSource,
		))
	}
	return s.domainService().UploadFiles(ctx, workspaceID, input)
}

func (s FileService) PreflightUploadFiles(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.PreflightUploadInput,
) (workspacefiles.PreflightUploadResult, error) {
	if s.fixedAssignmentWorkspace() {
		if err := s.validateFixedAssignmentMutationPaths(
			ctx,
			workspaceID,
			input.TargetDirectoryPath,
		); err != nil {
			return workspacefiles.PreflightUploadResult{}, s.sanitizeFixedAssignmentError(err)
		}
		return workspacefiles.PreflightUploadResult{}, s.sanitizeFixedAssignmentError(fmt.Errorf(
			"%w: host-path uploads are disabled for fixed assignment workspaces",
			workspacefiles.ErrInvalidUploadSource,
		))
	}
	return s.domainService().PreflightUploadFiles(ctx, workspaceID, input)
}

func (s FileService) Search(
	ctx context.Context,
	workspaceID string,
	input workspacefiles.SearchInput,
) (workspacefiles.SearchResult, error) {
	if input.Deadline.IsZero() {
		deadline := time.Now().Add(defaultWorkspaceFileSearchBudget)
		if contextDeadline, ok := ctx.Deadline(); ok && contextDeadline.Before(deadline) {
			deadline = contextDeadline
		}
		input.Deadline = deadline
	}
	result, err := s.domainService().Search(ctx, workspaceID, input)
	return result, s.sanitizeFixedAssignmentError(err)
}

func (s FileService) ResolveWorkspaceRoot(
	ctx context.Context,
	workspaceID string,
) (workspacefiles.WorkspaceRoot, error) {
	if s.workspaceRootResolver != nil {
		root, err := s.workspaceRootResolver.ResolveWorkspaceRoot(ctx, workspaceID)
		if err != nil {
			return workspacefiles.WorkspaceRoot{}, s.sanitizeFixedAssignmentError(err)
		}
		if err := s.validateFixedAssignmentWorkspaceRoot(ctx, workspaceID, root); err != nil {
			return workspacefiles.WorkspaceRoot{}, s.sanitizeFixedAssignmentError(err)
		}
		return root, nil
	}
	_ = ctx
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return workspacefiles.WorkspaceRoot{}, errors.New("workspace id is required")
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return workspacefiles.WorkspaceRoot{}, err
	}
	if strings.TrimSpace(homeDir) == "" {
		return workspacefiles.WorkspaceRoot{}, errors.New("user home directory is unavailable")
	}

	physicalRoot := filepath.Clean(homeDir)
	return workspacefiles.WorkspaceRoot{
		WorkspaceID:  workspaceID,
		LogicalRoot:  physicalRoot,
		PhysicalRoot: physicalRoot,
	}, nil
}

func (s FileService) ResolveWorkspaceRootForPath(
	ctx context.Context,
	workspaceID string,
	path string,
) (workspacefiles.WorkspaceRoot, error) {
	root, err := s.ResolveWorkspaceRoot(ctx, workspaceID)
	if err != nil {
		return workspacefiles.WorkspaceRoot{}, err
	}
	trimmedPath := strings.TrimSpace(path)
	if isUnsupportedSpecialWorkspaceFilePath(trimmedPath) {
		return workspacefiles.WorkspaceRoot{}, fmt.Errorf("%w: unsupported special path %q", workspacefiles.ErrInvalidPath, path)
	}
	if s.workspaceRootResolver != nil {
		if pathResolver, ok := s.workspaceRootResolver.(workspacefiles.PathAwareWorkspaceResolver); ok {
			pathRoot, err := pathResolver.ResolveWorkspaceRootForPath(ctx, workspaceID, path)
			if err != nil {
				return workspacefiles.WorkspaceRoot{}, s.sanitizeFixedAssignmentError(err)
			}
			if err := s.validateFixedAssignmentWorkspaceRoot(ctx, workspaceID, pathRoot); err != nil {
				return workspacefiles.WorkspaceRoot{}, s.sanitizeFixedAssignmentError(err)
			}
			return pathRoot, nil
		}
		if _, err := workspacefiles.NormalizeLogicalPathWithinRoot(path, root.LogicalRoot); err != nil {
			return workspacefiles.WorkspaceRoot{}, err
		}
		return root, nil
	}
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) {
		return root, nil
	}
	absolutePath, err := filepath.Abs(trimmedPath)
	if err != nil {
		return workspacefiles.WorkspaceRoot{}, err
	}
	if workspacefiles.IsPhysicalPathWithinRoot(root.PhysicalRoot, absolutePath) {
		return root, nil
	}

	physicalRoot := filesystemRootForPath(absolutePath)
	return workspacefiles.WorkspaceRoot{
		WorkspaceID:  root.WorkspaceID,
		LogicalRoot:  filepath.ToSlash(physicalRoot),
		PhysicalRoot: physicalRoot,
	}, nil
}

func filesystemRootForPath(path string) string {
	volume := filepath.VolumeName(path)
	if volume != "" {
		return filepath.Clean(volume + string(filepath.Separator))
	}
	return string(filepath.Separator)
}

func isUnsupportedSpecialWorkspaceFilePath(value string) bool {
	normalized := strings.ReplaceAll(strings.TrimSpace(value), "\\", "/")
	if normalized == "" {
		return false
	}
	comparisonPath := pathpkg.Clean(normalized)
	if comparisonPath == "/dev/null" {
		return true
	}
	for _, segment := range strings.Split(comparisonPath, "/") {
		trimmedSegment := strings.TrimRight(strings.TrimSpace(segment), ". ")
		deviceName := strings.ToUpper(strings.SplitN(trimmedSegment, ".", 2)[0])
		if deviceName == "NUL" {
			return true
		}
	}
	return false
}

func (s FileService) domainService() workspacefiles.Service {
	return workspacefiles.Service{
		Resolver: s,
		Adapter:  s.Adapter,
	}
}

func (s FileService) fixedAssignmentWorkspace() bool {
	_, ok := s.fixedAssignmentWorkspacePolicy()
	return ok
}

// FixedAssignmentPolicyEnforced reports whether this value was constructed
// with the fixed resolver and independent policy guard. Composition roots use
// it to reject a plain Local FileService in fixed mode.
func (s FileService) FixedAssignmentPolicyEnforced() bool {
	return s.fixedAssignmentWorkspace() && s.workspaceRootResolver != nil
}

// FixedAssignmentKernelConfinementEnforced reports whether fixed policy and
// the actual fd-relative file adapter are both present.
func (s FileService) FixedAssignmentKernelConfinementEnforced() bool {
	if !s.FixedAssignmentPolicyEnforced() {
		return false
	}
	_, ok := s.Adapter.(FixedAssignmentKernelConfinedFileAdapter)
	return ok
}

func (s FileService) fixedAssignmentWorkspacePolicy() (FixedAssignmentWorkspacePolicy, bool) {
	if s.fixedAssignmentPolicy == nil {
		return nil, false
	}
	return s.fixedAssignmentPolicy, true
}

func (s FileService) validateFixedAssignmentCopySource(
	ctx context.Context,
	workspaceID string,
	path string,
) error {
	policy, ok := s.fixedAssignmentWorkspacePolicy()
	if !ok {
		return nil
	}
	root, err := s.ResolveWorkspaceRootForPath(ctx, workspaceID, path)
	if err != nil {
		return err
	}
	logicalPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(path, root.LogicalRoot)
	if err != nil {
		return err
	}
	return policy.ValidateFixedAssignmentCopySource(ctx, workspaceID, root, logicalPath)
}

func (s FileService) validateFixedAssignmentMutationPaths(
	ctx context.Context,
	workspaceID string,
	paths ...string,
) error {
	return s.validateFixedAssignmentMutationPolicyPaths(ctx, workspaceID, false, paths...)
}

func (s FileService) validateFixedAssignmentMutationTreePaths(
	ctx context.Context,
	workspaceID string,
	paths ...string,
) error {
	return s.validateFixedAssignmentMutationPolicyPaths(ctx, workspaceID, true, paths...)
}

// validateFixedAssignmentDerivedMutationTarget protects the final path of a
// move or rename, not only its writable parent. Without this check, moving an
// entry named like an approved dataset into the dataset's logical parent could
// create a hidden writable shadow behind the separately rooted read-only tree.
func (s FileService) validateFixedAssignmentDerivedMutationTarget(
	ctx context.Context,
	workspaceID string,
	sourceValue string,
	targetDirectoryValue string,
	targetName func(workspacefiles.LogicalPath) string,
) error {
	if !s.fixedAssignmentWorkspace() {
		return nil
	}
	root, err := s.ResolveWorkspaceRoot(ctx, workspaceID)
	if err != nil {
		return err
	}
	sourcePath, err := workspacefiles.NormalizeLogicalPathWithinRoot(sourceValue, root.LogicalRoot)
	if err != nil {
		return err
	}
	targetDirectoryPath := workspacefiles.LogicalPathDir(sourcePath)
	if targetDirectoryValue != "" {
		targetDirectoryPath, err = workspacefiles.NormalizeLogicalPathWithinRoot(
			targetDirectoryValue,
			root.LogicalRoot,
		)
		if err != nil {
			return err
		}
	}
	name := targetName(sourcePath)
	targetPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		targetDirectoryPath.String()+"/"+name,
		root.LogicalRoot,
	)
	if err != nil {
		return err
	}
	return s.validateFixedAssignmentMutationTreePaths(ctx, workspaceID, targetPath.String())
}

func (s FileService) validateFixedAssignmentMutationPolicyPaths(
	ctx context.Context,
	workspaceID string,
	protectDescendants bool,
	paths ...string,
) error {
	policy, ok := s.fixedAssignmentWorkspacePolicy()
	if !ok {
		return nil
	}
	defaultRoot, err := s.ResolveWorkspaceRoot(ctx, workspaceID)
	if err != nil {
		return err
	}
	for _, path := range paths {
		root, err := s.ResolveWorkspaceRootForPath(ctx, workspaceID, path)
		if err != nil {
			return err
		}
		pathForRoot := path
		rawPath := strings.TrimSpace(strings.ReplaceAll(path, "\\", "/"))
		if rawPath != "" && !strings.HasPrefix(rawPath, "/") &&
			(root.LogicalRoot != defaultRoot.LogicalRoot || root.PhysicalRoot != defaultRoot.PhysicalRoot) {
			defaultLogicalPath, normalizeErr := workspacefiles.NormalizeLogicalPathWithinRoot(
				path,
				defaultRoot.LogicalRoot,
			)
			if normalizeErr != nil {
				return normalizeErr
			}
			pathForRoot = defaultLogicalPath.String()
		}
		logicalPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(pathForRoot, root.LogicalRoot)
		if err != nil {
			return err
		}
		if err := policy.ValidateFixedAssignmentMutationPath(
			ctx,
			workspaceID,
			root,
			logicalPath,
			protectDescendants,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s FileService) validateFixedAssignmentWorkspaceRoot(
	ctx context.Context,
	requestedWorkspaceID string,
	root workspacefiles.WorkspaceRoot,
) error {
	policy, ok := s.fixedAssignmentWorkspacePolicy()
	if !ok {
		return nil
	}
	return policy.ValidateFixedAssignmentWorkspaceRoot(ctx, requestedWorkspaceID, root)
}

func (s FileService) sanitizeFixedAssignmentError(err error) error {
	if err == nil || !s.fixedAssignmentWorkspace() {
		return err
	}
	for _, safeError := range []error{
		context.Canceled,
		context.DeadlineExceeded,
		ErrAssignmentIDRequired,
		ErrAssignmentReadOnlyRootInvalid,
		ErrAssignmentWorkspaceRootInvalid,
		ErrAssignmentWorkspaceIDMismatch,
		workspacefiles.ErrAdapterNotConfigured,
		workspacefiles.ErrEntryAlreadyExists,
		workspacefiles.ErrEntryNotFound,
		workspacefiles.ErrInvalidEntryKind,
		workspacefiles.ErrInvalidPath,
		workspacefiles.ErrFileTooLarge,
		workspacefiles.ErrInvalidUploadSource,
		workspacefiles.ErrPathEscapesRoot,
		workspacefiles.ErrReadOnlyPath,
		workspacefiles.ErrResolverNotConfigured,
		workspacefiles.ErrRootDeleteForbidden,
		workspacefiles.ErrWorkspaceNotFound,
	} {
		if errors.Is(err, safeError) {
			return safeError
		}
	}
	return ErrAssignmentWorkspaceOperationFailed
}
