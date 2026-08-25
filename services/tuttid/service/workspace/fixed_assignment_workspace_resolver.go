package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

const DefaultAssignmentWorkspaceLogicalRoot = "/workspace"

var (
	ErrAssignmentIDRequired               = errors.New("assignment id is required")
	ErrAssignmentReadOnlyRootInvalid      = errors.New("assignment read-only root is invalid")
	ErrAssignmentWorkspaceRootInvalid     = errors.New("assignment workspace root is invalid")
	ErrAssignmentWorkspaceIDMismatch      = errors.New("workspace id does not match assignment id")
	ErrAssignmentWorkspaceOperationFailed = errors.New("assignment workspace operation failed")
	ErrAssignmentWorkspacePolicyRequired  = errors.New("fixed assignment workspace policy is required")
)

type FixedAssignmentReadOnlyRootConfig struct {
	PhysicalRoot string
	LogicalRoot  string
}

type FixedAssignmentWorkspaceResolverConfig struct {
	AssignmentID          string
	PhysicalRoot          string
	LogicalRoot           string
	ApprovedReadOnlyRoots []FixedAssignmentReadOnlyRootConfig
}

// FixedAssignmentWorkspacePolicy validates resolver identity and filesystem
// operations that require stricter fixed-assignment handling. It is injected
// independently from the resolver so resolver decorators cannot silently
// disable assignment policy.
type FixedAssignmentWorkspacePolicy interface {
	ValidateFixedAssignmentWorkspaceRoot(
		ctx context.Context,
		requestedWorkspaceID string,
		root workspacefiles.WorkspaceRoot,
	) error
	ValidateFixedAssignmentCopySource(
		ctx context.Context,
		requestedWorkspaceID string,
		root workspacefiles.WorkspaceRoot,
		path workspacefiles.LogicalPath,
	) error
	ValidateFixedAssignmentMutationPath(
		ctx context.Context,
		requestedWorkspaceID string,
		root workspacefiles.WorkspaceRoot,
		path workspacefiles.LogicalPath,
		protectDescendants bool,
	) error
}

// FixedAssignmentKernelConfinedFileAdapter marks adapters whose actual file
// operations remain relative to a pinned assignment root and independently
// reject mount-boundary crossings. Fixed composition requires this marker in
// addition to the resolver/policy checks; a Local adapter cannot become safe
// merely by being placed behind a fixed resolver.
type FixedAssignmentKernelConfinedFileAdapter interface {
	workspacefiles.FileAdapter
	FixedAssignmentKernelConfinedFileAdapter()
}

// NewFixedAssignmentFileService creates the only externally configurable
// fixed-assignment FileService. Keeping resolver and policy fields private
// prevents a host from injecting only a resolver and accidentally retaining
// Local upload or error behavior.
func NewFixedAssignmentFileService(
	adapter workspacefiles.FileAdapter,
	resolver workspacefiles.WorkspaceResolver,
	policy FixedAssignmentWorkspacePolicy,
) (FileService, error) {
	if isNilFixedAssignmentDependency(adapter) {
		return FileService{}, workspacefiles.ErrAdapterNotConfigured
	}
	if isNilFixedAssignmentDependency(resolver) {
		return FileService{}, workspacefiles.ErrResolverNotConfigured
	}
	if isNilFixedAssignmentDependency(policy) {
		return FileService{}, ErrAssignmentWorkspacePolicyRequired
	}
	return FileService{
		Adapter:               adapter,
		workspaceRootResolver: resolver,
		fixedAssignmentPolicy: policy,
	}, nil
}

func isNilFixedAssignmentDependency(value any) bool {
	if value == nil {
		return true
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return reflected.IsNil()
	default:
		return false
	}
}

// FixedAssignmentWorkspaceResolver binds one daemon workspace id to one
// writable physical root plus explicitly approved read-only roots. Paths use a
// stable logical namespace ("/workspace" by default) and can never select an
// unconfigured filesystem root.
type FixedAssignmentWorkspaceResolver struct {
	assignmentID          string
	physicalRoot          string
	logicalRoot           string
	approvedReadOnlyRoots []workspacefiles.WorkspaceRoot
}

func NewFixedAssignmentWorkspaceResolver(config FixedAssignmentWorkspaceResolverConfig) (*FixedAssignmentWorkspaceResolver, error) {
	assignmentID := strings.TrimSpace(config.AssignmentID)
	if assignmentID == "" {
		return nil, ErrAssignmentIDRequired
	}
	physicalRoot := strings.TrimSpace(config.PhysicalRoot)
	if physicalRoot == "" {
		return nil, fmt.Errorf("%w: physical root is required", ErrAssignmentWorkspaceRootInvalid)
	}
	absRoot, err := filepath.Abs(physicalRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve physical root: %w", ErrAssignmentWorkspaceRootInvalid, err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: resolve physical root symlinks: %w", ErrAssignmentWorkspaceRootInvalid, err)
	}
	canonicalRoot = filepath.Clean(canonicalRoot)
	if filepath.Dir(canonicalRoot) == canonicalRoot {
		return nil, fmt.Errorf("%w: filesystem or volume root is not allowed", ErrAssignmentWorkspaceRootInvalid)
	}
	info, err := os.Stat(canonicalRoot)
	if err != nil {
		return nil, fmt.Errorf("%w: stat physical root: %w", ErrAssignmentWorkspaceRootInvalid, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: physical root is not a directory", ErrAssignmentWorkspaceRootInvalid)
	}

	logicalRoot := strings.TrimSpace(config.LogicalRoot)
	if logicalRoot == "" {
		logicalRoot = DefaultAssignmentWorkspaceLogicalRoot
	}
	if strings.ContainsRune(logicalRoot, '\x00') || strings.Contains(logicalRoot, "\\") ||
		strings.HasPrefix(logicalRoot, "//") || !strings.HasPrefix(logicalRoot, "/") ||
		containsAssignmentPathTraversal(logicalRoot) {
		return nil, fmt.Errorf("%w: logical root must be a canonical absolute logical path", ErrAssignmentWorkspaceRootInvalid)
	}
	normalizedLogicalRoot := workspacefiles.NormalizeLogicalRoot(logicalRoot).String()
	if normalizedLogicalRoot == "/" || normalizedLogicalRoot != logicalRoot {
		return nil, fmt.Errorf("%w: logical root must be canonical and cannot be filesystem root", ErrAssignmentWorkspaceRootInvalid)
	}
	logicalRoot = normalizedLogicalRoot
	approvedReadOnlyRoots, err := normalizeFixedAssignmentReadOnlyRoots(
		assignmentID,
		logicalRoot,
		canonicalRoot,
		config.ApprovedReadOnlyRoots,
	)
	if err != nil {
		return nil, err
	}
	return &FixedAssignmentWorkspaceResolver{
		assignmentID:          assignmentID,
		physicalRoot:          canonicalRoot,
		logicalRoot:           logicalRoot,
		approvedReadOnlyRoots: approvedReadOnlyRoots,
	}, nil
}

func (r *FixedAssignmentWorkspaceResolver) ApprovedReadOnlyRoots() []workspacefiles.WorkspaceRoot {
	if r == nil || len(r.approvedReadOnlyRoots) == 0 {
		return nil
	}
	result := make([]workspacefiles.WorkspaceRoot, len(r.approvedReadOnlyRoots))
	copy(result, r.approvedReadOnlyRoots)
	return result
}

func (r *FixedAssignmentWorkspaceResolver) ResolveWorkspaceRoot(
	ctx context.Context,
	workspaceID string,
) (workspacefiles.WorkspaceRoot, error) {
	if err := ctx.Err(); err != nil {
		return workspacefiles.WorkspaceRoot{}, err
	}
	if r == nil || strings.TrimSpace(r.assignmentID) == "" || strings.TrimSpace(r.physicalRoot) == "" {
		return workspacefiles.WorkspaceRoot{}, ErrAssignmentWorkspaceRootInvalid
	}
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID != r.assignmentID {
		return workspacefiles.WorkspaceRoot{}, fmt.Errorf(
			"%w: got %q",
			ErrAssignmentWorkspaceIDMismatch,
			workspaceID,
		)
	}
	return workspacefiles.WorkspaceRoot{
		WorkspaceID:  r.assignmentID,
		LogicalRoot:  r.logicalRoot,
		PhysicalRoot: r.physicalRoot,
	}, nil
}

func (r *FixedAssignmentWorkspaceResolver) ResolveWorkspaceRootForPath(
	ctx context.Context,
	workspaceID string,
	value string,
) (workspacefiles.WorkspaceRoot, error) {
	root, _, err := r.resolveFixedAssignmentLogicalPath(ctx, workspaceID, value)
	return root, err
}

// ResolveSessionCWD maps a requested agent working directory to the stable
// assignment logical namespace. It validates the corresponding physical path
// only for confinement; the physical host path is never returned.
func (r *FixedAssignmentWorkspaceResolver) ResolveSessionCWD(
	ctx context.Context,
	workspaceID string,
	value string,
) (string, error) {
	_, logicalPath, err := r.resolveFixedAssignmentLogicalPath(ctx, workspaceID, value)
	if err != nil {
		return "", err
	}
	return logicalPath.String(), nil
}

func (*FixedAssignmentWorkspaceResolver) FixedAssignmentSessionCWDResolver() {}

func (r *FixedAssignmentWorkspaceResolver) resolveFixedAssignmentLogicalPath(
	ctx context.Context,
	workspaceID string,
	value string,
) (workspacefiles.WorkspaceRoot, workspacefiles.LogicalPath, error) {
	workspaceRoot, err := r.ResolveWorkspaceRoot(ctx, workspaceID)
	if err != nil {
		return workspacefiles.WorkspaceRoot{}, "", err
	}
	if strings.ContainsRune(value, '\x00') || isUnsupportedSpecialWorkspaceFilePath(value) {
		return workspacefiles.WorkspaceRoot{}, "", fmt.Errorf("%w: unsupported special path", workspacefiles.ErrInvalidPath)
	}
	if isForeignAbsoluteAssignmentPath(value, workspaceRoot.LogicalRoot) || containsAssignmentPathTraversal(value) {
		return workspacefiles.WorkspaceRoot{}, "", workspacefiles.ErrPathEscapesRoot
	}
	logicalPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(value, workspaceRoot.LogicalRoot)
	if err != nil {
		if errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
			return workspacefiles.WorkspaceRoot{}, "", workspacefiles.ErrPathEscapesRoot
		}
		return workspacefiles.WorkspaceRoot{}, "", fmt.Errorf("%w: assignment path normalization failed", workspacefiles.ErrInvalidPath)
	}
	selectedRoot := r.rootForLogicalPath(logicalPath)
	physicalPath, err := workspacefiles.JoinPhysicalPath(selectedRoot, logicalPath)
	if err != nil {
		if errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
			return workspacefiles.WorkspaceRoot{}, "", workspacefiles.ErrPathEscapesRoot
		}
		return workspacefiles.WorkspaceRoot{}, "", fmt.Errorf("%w: assignment path resolution failed", workspacefiles.ErrInvalidPath)
	}
	if err := validateFixedAssignmentPath(selectedRoot.PhysicalRoot, physicalPath); err != nil {
		return workspacefiles.WorkspaceRoot{}, "", err
	}
	return selectedRoot, logicalPath, nil
}

func (r *FixedAssignmentWorkspaceResolver) rootForLogicalPath(
	logicalPath workspacefiles.LogicalPath,
) workspacefiles.WorkspaceRoot {
	for _, root := range r.approvedReadOnlyRoots {
		if logicalPathWithinFixedAssignmentRoot(logicalPath.String(), root.LogicalRoot) {
			return root
		}
	}
	return workspacefiles.WorkspaceRoot{
		WorkspaceID:  r.assignmentID,
		LogicalRoot:  r.logicalRoot,
		PhysicalRoot: r.physicalRoot,
	}
}

// ValidateFixedAssignmentWorkspaceRoot binds every resolver result back to the
// assignment policy before the root reaches an adapter. The returned root must
// exactly match either the writable root or one approved read-only root.
func (r *FixedAssignmentWorkspaceResolver) ValidateFixedAssignmentWorkspaceRoot(
	ctx context.Context,
	requestedWorkspaceID string,
	root workspacefiles.WorkspaceRoot,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r == nil || strings.TrimSpace(r.assignmentID) == "" || strings.TrimSpace(r.physicalRoot) == "" {
		return ErrAssignmentWorkspaceRootInvalid
	}
	if strings.TrimSpace(requestedWorkspaceID) != r.assignmentID {
		return ErrAssignmentWorkspaceIDMismatch
	}
	if root.WorkspaceID == r.assignmentID &&
		root.LogicalRoot == r.logicalRoot &&
		root.PhysicalRoot == r.physicalRoot {
		return nil
	}
	for _, readOnlyRoot := range r.approvedReadOnlyRoots {
		if root == readOnlyRoot {
			return nil
		}
	}
	return ErrAssignmentWorkspaceRootInvalid
}

// ValidateFixedAssignmentCopySource binds the requested source to the fixed
// assignment root before adapter dispatch. It deliberately does not recursively
// walk the source by ambient physical names: a workspace process could exchange
// an already-inspected directory for a symlink while filepath.WalkDir descends.
// The kernel-confined fixed adapter performs the authoritative recursive
// no-follow validation while copying. Tutti Local keeps its existing copy
// semantics because it is never accepted by fixed daemon composition.
func (r *FixedAssignmentWorkspaceResolver) ValidateFixedAssignmentCopySource(
	ctx context.Context,
	requestedWorkspaceID string,
	root workspacefiles.WorkspaceRoot,
	path workspacefiles.LogicalPath,
) error {
	if err := r.ValidateFixedAssignmentWorkspaceRoot(ctx, requestedWorkspaceID, root); err != nil {
		return err
	}

	physicalPath, err := workspacefiles.JoinPhysicalPath(root, path)
	if err != nil {
		return err
	}
	if err := validateFixedAssignmentPath(root.PhysicalRoot, physicalPath); err != nil {
		return err
	}
	return ctx.Err()
}

func (r *FixedAssignmentWorkspaceResolver) ValidateFixedAssignmentMutationPath(
	ctx context.Context,
	requestedWorkspaceID string,
	root workspacefiles.WorkspaceRoot,
	path workspacefiles.LogicalPath,
	protectDescendants bool,
) error {
	if err := r.ValidateFixedAssignmentWorkspaceRoot(ctx, requestedWorkspaceID, root); err != nil {
		return err
	}
	normalizedPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		path.String(),
		root.LogicalRoot,
	)
	if err != nil {
		return err
	}
	for _, readOnlyRoot := range r.approvedReadOnlyRoots {
		if logicalPathWithinFixedAssignmentRoot(normalizedPath.String(), readOnlyRoot.LogicalRoot) ||
			(protectDescendants && logicalPathWithinFixedAssignmentRoot(
				readOnlyRoot.LogicalRoot,
				normalizedPath.String(),
			)) {
			return workspacefiles.ErrReadOnlyPath
		}
	}
	return nil
}

func normalizeFixedAssignmentReadOnlyRoots(
	assignmentID string,
	workspaceLogicalRoot string,
	workspacePhysicalRoot string,
	configs []FixedAssignmentReadOnlyRootConfig,
) ([]workspacefiles.WorkspaceRoot, error) {
	if len(configs) == 0 {
		return nil, nil
	}
	result := make([]workspacefiles.WorkspaceRoot, 0, len(configs))
	physicalRoots := map[string]struct{}{workspacePhysicalRoot: {}}
	for _, config := range configs {
		logicalRoot := strings.TrimSpace(config.LogicalRoot)
		if strings.ContainsRune(logicalRoot, '\x00') || strings.Contains(logicalRoot, "\\") ||
			strings.HasPrefix(logicalRoot, "//") || !strings.HasPrefix(logicalRoot, "/") ||
			containsAssignmentPathTraversal(logicalRoot) {
			return nil, fmt.Errorf("%w: logical root must be a canonical absolute logical path", ErrAssignmentReadOnlyRootInvalid)
		}
		normalizedLogicalRoot := workspacefiles.NormalizeLogicalRoot(logicalRoot).String()
		if normalizedLogicalRoot != logicalRoot ||
			!logicalPathWithinFixedAssignmentRoot(logicalRoot, workspaceLogicalRoot) ||
			logicalRoot == workspaceLogicalRoot {
			return nil, fmt.Errorf("%w: logical root must be a strict workspace descendant", ErrAssignmentReadOnlyRootInvalid)
		}
		for _, existing := range result {
			if logicalPathWithinFixedAssignmentRoot(logicalRoot, existing.LogicalRoot) ||
				logicalPathWithinFixedAssignmentRoot(existing.LogicalRoot, logicalRoot) {
				return nil, fmt.Errorf("%w: logical roots cannot overlap", ErrAssignmentReadOnlyRootInvalid)
			}
		}

		physicalRoot := strings.TrimSpace(config.PhysicalRoot)
		if physicalRoot == "" {
			return nil, fmt.Errorf("%w: physical root is required", ErrAssignmentReadOnlyRootInvalid)
		}
		absRoot, err := filepath.Abs(physicalRoot)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve physical root: %w", ErrAssignmentReadOnlyRootInvalid, err)
		}
		canonicalRoot, err := filepath.EvalSymlinks(absRoot)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve physical root symlinks: %w", ErrAssignmentReadOnlyRootInvalid, err)
		}
		canonicalRoot = filepath.Clean(canonicalRoot)
		if filepath.Dir(canonicalRoot) == canonicalRoot {
			return nil, fmt.Errorf("%w: filesystem or volume root is not allowed", ErrAssignmentReadOnlyRootInvalid)
		}
		info, err := os.Stat(canonicalRoot)
		if err != nil {
			return nil, fmt.Errorf("%w: stat physical root: %w", ErrAssignmentReadOnlyRootInvalid, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%w: physical root is not a directory", ErrAssignmentReadOnlyRootInvalid)
		}
		if _, duplicate := physicalRoots[canonicalRoot]; duplicate {
			return nil, fmt.Errorf("%w: physical roots must be unique", ErrAssignmentReadOnlyRootInvalid)
		}
		physicalRoots[canonicalRoot] = struct{}{}
		result = append(result, workspacefiles.WorkspaceRoot{
			WorkspaceID:  assignmentID,
			LogicalRoot:  logicalRoot,
			PhysicalRoot: canonicalRoot,
		})
	}
	sort.Slice(result, func(left int, right int) bool {
		return result[left].LogicalRoot < result[right].LogicalRoot
	})
	return result, nil
}

func logicalPathWithinFixedAssignmentRoot(value string, root string) bool {
	root = strings.TrimSuffix(root, "/")
	return value == root || strings.HasPrefix(value, root+"/")
}

func isForeignAbsoluteAssignmentPath(value string, logicalRoot string) bool {
	normalized := strings.ReplaceAll(strings.TrimSpace(value), "\\", "/")
	if strings.HasPrefix(normalized, "//") {
		return true
	}
	if len(normalized) >= 2 &&
		((normalized[0] >= 'A' && normalized[0] <= 'Z') || (normalized[0] >= 'a' && normalized[0] <= 'z')) &&
		normalized[1] == ':' {
		return true
	}
	logicalRoot = strings.TrimSuffix(workspacefiles.NormalizeLogicalRoot(logicalRoot).String(), "/")
	return strings.HasPrefix(normalized, "/") &&
		normalized != logicalRoot &&
		!strings.HasPrefix(normalized, logicalRoot+"/")
}

func containsAssignmentPathTraversal(value string) bool {
	for _, segment := range strings.Split(strings.ReplaceAll(value, "\\", "/"), "/") {
		if strings.TrimSpace(segment) == ".." {
			return true
		}
	}
	return false
}

func validateFixedAssignmentPath(rootPath string, candidatePath string) error {
	current := filepath.Clean(candidatePath)
	for {
		_, err := os.Lstat(current)
		switch {
		case err == nil:
			resolved, resolveErr := filepath.EvalSymlinks(current)
			if resolveErr != nil {
				return fmt.Errorf("%w: assignment path resolution failed", workspacefiles.ErrInvalidPath)
			}
			if !workspacefiles.IsPhysicalPathWithinRoot(rootPath, resolved) {
				return workspacefiles.ErrPathEscapesRoot
			}
			return nil
		case !errors.Is(err, os.ErrNotExist):
			return fmt.Errorf("%w: assignment path validation failed", workspacefiles.ErrInvalidPath)
		}

		parent := filepath.Dir(current)
		if parent == current {
			return workspacefiles.ErrPathEscapesRoot
		}
		current = parent
	}
}

var _ workspacefiles.WorkspaceResolver = (*FixedAssignmentWorkspaceResolver)(nil)
var _ workspacefiles.PathAwareWorkspaceResolver = (*FixedAssignmentWorkspaceResolver)(nil)
var _ FixedAssignmentWorkspacePolicy = (*FixedAssignmentWorkspaceResolver)(nil)
