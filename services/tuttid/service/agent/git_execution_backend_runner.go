package agent

import (
	"context"
	"errors"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

var (
	ErrRunnerGitClientRequired      = errors.New("runner git client is required")
	ErrRunnerGitAssignmentRequired  = errors.New("runner git assignment id is required")
	ErrRunnerGitLogicalRootRequired = errors.New("runner git logical root is required")
	ErrRunnerGitWorkspaceMismatch   = errors.New("runner git workspace does not match assignment")
	ErrRunnerGitCWDRequired         = errors.New("runner git working directory is required")
	ErrRunnerGitPathEscapesRoot     = errors.New("runner git path escapes assignment root")
	ErrRunnerGitResultScopeMismatch = errors.New("runner git result scope does not match request")
	ErrRunnerGitResultInvalid       = errors.New("runner git result is invalid")
)

const (
	maxRunnerGitBranches    = 1000
	maxRunnerGitBranchBytes = 1024
	maxRunnerGitPaths       = 1000
	maxRunnerGitPathBytes   = 4096
)

type RunnerGitScope struct {
	AssignmentID string
	CWD          string
}

type RunnerGitPatchRequest struct {
	Scope RunnerGitScope
	Input GitPatchExecutionInput
}

// Runner Git results echo the complete request scope. The public adapter
// validates the echo before projecting any runner-controlled payload so a
// private client cannot accidentally return another assignment or working
// directory's Git state.
type RunnerGitBranchesResult struct {
	Scope    RunnerGitScope
	Branches GitBranches
}

type RunnerGitDiffResult struct {
	Scope RunnerGitScope
	Diff  GitDiffResult
}

type RunnerGitPatchSupportResult struct {
	Scope   RunnerGitScope
	Support GitPatchSupport
}

type RunnerGitApplyPatchResult struct {
	Scope RunnerGitScope
	Patch ApplyGitPatchResult
}

// RunnerGitClient performs complete Git operations inside the assignment
// workspace container. Concrete implementations may use internal mTLS gRPC.
type RunnerGitClient interface {
	ListBranches(context.Context, RunnerGitScope) (RunnerGitBranchesResult, error)
	ReadDiff(context.Context, RunnerGitScope) (RunnerGitDiffResult, error)
	ResolvePatchSupport(context.Context, RunnerGitScope) (RunnerGitPatchSupportResult, error)
	ApplyPatch(context.Context, RunnerGitPatchRequest) (RunnerGitApplyPatchResult, error)
}

// RunnerGitExecutionBackend maps workspace-scoped service requests to one
// fixed assignment. It does not inspect the daemon environment, resolve a host
// path, execute a local binary, or fall back when the runner is unavailable.
type RunnerGitExecutionBackend struct {
	client       RunnerGitClient
	assignmentID string
	logicalRoot  string
}

func NewRunnerGitExecutionBackend(
	client RunnerGitClient,
	assignmentID string,
	logicalRoot string,
) (*RunnerGitExecutionBackend, error) {
	if isNilGitExecutionDependency(client) {
		return nil, ErrRunnerGitClientRequired
	}
	assignmentID = strings.TrimSpace(assignmentID)
	if assignmentID == "" {
		return nil, ErrRunnerGitAssignmentRequired
	}
	logicalRoot, err := normalizeRunnerGitLogicalRoot(logicalRoot)
	if err != nil {
		return nil, err
	}
	return &RunnerGitExecutionBackend{
		client:       client,
		assignmentID: assignmentID,
		logicalRoot:  logicalRoot,
	}, nil
}

func (*RunnerGitExecutionBackend) RunnerBackedGitExecutionBackend() {}

func (b *RunnerGitExecutionBackend) RunnerGitExecutionBinding() RunnerGitExecutionBinding {
	if b == nil {
		return RunnerGitExecutionBinding{}
	}
	return RunnerGitExecutionBinding{
		AssignmentID: b.assignmentID,
		LogicalRoot:  b.logicalRoot,
	}
}

// RunnerGitBackendBinding returns a binding only for the package-owned runner
// adapter. Exported marker methods are descriptive and must not be used as
// provenance because arbitrary host implementations can satisfy them.
func RunnerGitBackendBinding(
	backend GitExecutionBackend,
) (RunnerGitExecutionBinding, bool) {
	runner, ok := backend.(*RunnerGitExecutionBackend)
	if !ok || runner == nil || isNilGitExecutionDependency(runner.client) {
		return RunnerGitExecutionBinding{}, false
	}
	return runner.RunnerGitExecutionBinding(), true
}

func (b *RunnerGitExecutionBackend) ListBranches(
	ctx context.Context,
	scope GitExecutionScope,
) (GitBranches, error) {
	runnerScope, err := b.runnerScope(scope)
	if err != nil {
		return GitBranches{}, err
	}
	result, err := b.client.ListBranches(ctx, runnerScope)
	if err != nil {
		return GitBranches{}, WrapRunnerGitError(
			RunnerGitOperationListBranches,
			err,
		)
	}
	if !runnerGitResultScopeMatches(result.Scope, runnerScope) {
		return GitBranches{}, WrapRunnerGitError(
			RunnerGitOperationListBranches,
			ErrRunnerGitResultScopeMismatch,
		)
	}
	sanitized, err := sanitizeRunnerGitBranches(result.Branches)
	if err != nil {
		return GitBranches{}, WrapRunnerGitError(
			RunnerGitOperationListBranches,
			err,
		)
	}
	return sanitized, nil
}

func (b *RunnerGitExecutionBackend) ResolvePatchSupport(
	ctx context.Context,
	scope GitExecutionScope,
) (GitPatchSupport, error) {
	runnerScope, err := b.runnerScope(scope)
	if err != nil {
		return GitPatchSupport{}, err
	}
	result, err := b.client.ResolvePatchSupport(ctx, runnerScope)
	if err != nil {
		return GitPatchSupport{}, WrapRunnerGitError(
			RunnerGitOperationPatchSupport,
			err,
		)
	}
	if !runnerGitResultScopeMatches(result.Scope, runnerScope) {
		return GitPatchSupport{}, WrapRunnerGitError(
			RunnerGitOperationPatchSupport,
			ErrRunnerGitResultScopeMismatch,
		)
	}
	support := result.Support
	if !validRunnerGitPatchErrorCode(support.ErrorCode) {
		return GitPatchSupport{}, WrapRunnerGitError(
			RunnerGitOperationPatchSupport,
			ErrRunnerGitResultInvalid,
		)
	}
	if !support.Supported {
		return GitPatchSupport{Supported: false, ErrorCode: support.ErrorCode}, nil
	}
	if strings.TrimSpace(support.Root) != "" {
		resultScope, err := b.runnerScope(GitExecutionScope{
			WorkspaceID: scope.WorkspaceID,
			CWD:         support.Root,
		})
		if err != nil {
			return GitPatchSupport{}, WrapRunnerGitError(
				RunnerGitOperationPatchSupport,
				err,
			)
		}
		support.Root = resultScope.CWD
	}
	return support, nil
}

func (b *RunnerGitExecutionBackend) ApplyPatch(
	ctx context.Context,
	scope GitExecutionScope,
	input GitPatchExecutionInput,
) (ApplyGitPatchResult, error) {
	runnerScope, err := b.runnerScope(scope)
	if err != nil {
		return ApplyGitPatchResult{}, err
	}
	input, err = normalizeGitPatchExecutionInput(input)
	if err != nil {
		return ApplyGitPatchResult{}, err
	}
	request := RunnerGitPatchRequest{
		Scope: runnerScope,
		Input: cloneGitPatchExecutionInput(input),
	}
	result, err := b.client.ApplyPatch(ctx, request)
	if err != nil {
		return ApplyGitPatchResult{}, WrapRunnerGitError(
			RunnerGitOperationApplyPatch,
			err,
		)
	}
	if !runnerGitResultScopeMatches(result.Scope, runnerScope) {
		return ApplyGitPatchResult{}, WrapRunnerGitError(
			RunnerGitOperationApplyPatch,
			ErrRunnerGitResultScopeMismatch,
		)
	}
	sanitized, err := sanitizeRunnerGitPatchResult(result.Patch)
	if err != nil {
		return ApplyGitPatchResult{}, WrapRunnerGitError(
			RunnerGitOperationApplyPatch,
			err,
		)
	}
	return sanitized, nil
}

func runnerGitResultScopeMatches(result RunnerGitScope, request RunnerGitScope) bool {
	return result.AssignmentID == request.AssignmentID && result.CWD == request.CWD
}

func sanitizeRunnerGitBranches(result GitBranches) (GitBranches, error) {
	if len(result.Branches) > maxRunnerGitBranches {
		return GitBranches{}, ErrRunnerGitResultInvalid
	}
	branches := make([]string, 0, len(result.Branches))
	seen := make(map[string]struct{}, len(result.Branches))
	for _, branch := range result.Branches {
		if !validRunnerGitBranch(branch) {
			return GitBranches{}, ErrRunnerGitResultInvalid
		}
		if _, ok := seen[branch]; ok {
			continue
		}
		seen[branch] = struct{}{}
		branches = append(branches, branch)
	}
	current := result.CurrentBranch
	if current != "" {
		if !validRunnerGitBranch(current) {
			return GitBranches{}, ErrRunnerGitResultInvalid
		}
		if _, ok := seen[current]; !ok {
			return GitBranches{}, ErrRunnerGitResultInvalid
		}
	}
	return GitBranches{Branches: branches, CurrentBranch: current}, nil
}

func validRunnerGitBranch(value string) bool {
	if value == "" || value != strings.TrimSpace(value) || len(value) > maxRunnerGitBranchBytes ||
		!utf8.ValidString(value) || value == "@" || strings.HasPrefix(value, ".") ||
		strings.HasPrefix(value, "/") || strings.HasSuffix(value, "/") ||
		strings.HasSuffix(value, ".") || strings.HasSuffix(value, ".lock") ||
		strings.Contains(value, "..") || strings.Contains(value, "@{") ||
		strings.Contains(value, "//") || strings.ContainsAny(value, `~^:?*[\`) {
		return false
	}
	for _, part := range strings.Split(value, "/") {
		if strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

func sanitizeRunnerGitPatchResult(result ApplyGitPatchResult) (ApplyGitPatchResult, error) {
	if !validRunnerGitPatchStatus(result.Status) || !validRunnerGitPatchErrorCode(result.ErrorCode) {
		return ApplyGitPatchResult{}, ErrRunnerGitResultInvalid
	}
	applied, err := sanitizeRunnerGitPaths(result.AppliedPaths)
	if err != nil {
		return ApplyGitPatchResult{}, err
	}
	skipped, err := sanitizeRunnerGitPaths(result.SkippedPaths)
	if err != nil {
		return ApplyGitPatchResult{}, err
	}
	conflicted, err := sanitizeRunnerGitPaths(result.ConflictedPaths)
	if err != nil {
		return ApplyGitPatchResult{}, err
	}
	return ApplyGitPatchResult{
		Status:          result.Status,
		AppliedPaths:    applied,
		SkippedPaths:    skipped,
		ConflictedPaths: conflicted,
		ErrorCode:       result.ErrorCode,
		// Runner command/stdout/stderr are diagnostics, not an assignment-safe
		// product contract. Never project them into the HTTP result.
		ExecOutput: ApplyGitPatchExecOutput{},
	}, nil
}

func sanitizeRunnerGitPaths(values []string) ([]string, error) {
	if len(values) > maxRunnerGitPaths {
		return nil, ErrRunnerGitResultInvalid
	}
	result := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if !validRunnerGitResultPath(value) {
			return nil, ErrRunnerGitResultInvalid
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result, nil
}

func validRunnerGitResultPath(value string) bool {
	if value == "" || value != strings.TrimSpace(value) || len(value) > maxRunnerGitPathBytes ||
		!utf8.ValidString(value) || strings.HasPrefix(value, "/") ||
		strings.HasPrefix(value, "//") || runnerGitDrivePath(value) ||
		strings.Contains(value, "\\") || strings.ContainsRune(value, '\x00') ||
		runnerGitContainsParentSegment(value) || path.Clean(value) != value || value == "." {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func validRunnerGitPatchStatus(status ApplyGitPatchStatus) bool {
	switch status {
	case ApplyGitPatchStatusSuccess, ApplyGitPatchStatusPartialSuccess, ApplyGitPatchStatusError:
		return true
	default:
		return false
	}
}

func validRunnerGitPatchErrorCode(code ApplyGitPatchErrorCode) bool {
	switch code {
	case ApplyGitPatchErrorNone, ApplyGitPatchErrorNotGitRepo:
		return true
	default:
		return false
	}
}

func (b *RunnerGitExecutionBackend) runnerScope(scope GitExecutionScope) (RunnerGitScope, error) {
	if b == nil || isNilGitExecutionDependency(b.client) {
		return RunnerGitScope{}, ErrRunnerGitClientRequired
	}
	if strings.TrimSpace(scope.WorkspaceID) != b.assignmentID {
		return RunnerGitScope{}, ErrRunnerGitWorkspaceMismatch
	}
	cwd, err := normalizeRunnerGitCWD(scope.CWD, b.logicalRoot)
	if err != nil {
		return RunnerGitScope{}, err
	}
	return RunnerGitScope{
		AssignmentID: b.assignmentID,
		CWD:          cwd,
	}, nil
}

func normalizeRunnerGitLogicalRoot(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", ErrRunnerGitLogicalRootRequired
	}
	if _, err := normalizeGitExecutionCWD(trimmed); err != nil {
		return "", ErrRunnerGitPathEscapesRoot
	}
	raw := strings.ReplaceAll(trimmed, "\\", "/")
	if raw == "" {
		return "", ErrRunnerGitLogicalRootRequired
	}
	if strings.HasPrefix(raw, "//") ||
		runnerGitDrivePath(raw) ||
		!strings.HasPrefix(raw, "/") ||
		strings.ContainsRune(raw, '\x00') ||
		runnerGitContainsParentSegment(raw) {
		return "", ErrRunnerGitPathEscapesRoot
	}
	root := workspacefiles.NormalizeLogicalRoot(raw).String()
	if root == "/" {
		return "", ErrRunnerGitPathEscapesRoot
	}
	return root, nil
}

func normalizeRunnerGitCWD(value string, logicalRoot string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", ErrRunnerGitCWDRequired
	}
	if _, err := normalizeGitExecutionCWD(trimmed); err != nil {
		return "", ErrRunnerGitPathEscapesRoot
	}
	raw := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(raw, "//") || runnerGitDrivePath(raw) || strings.ContainsRune(raw, '\x00') {
		return "", ErrRunnerGitPathEscapesRoot
	}
	if runnerGitContainsParentSegment(raw) {
		return "", ErrRunnerGitPathEscapesRoot
	}
	root := strings.TrimSuffix(workspacefiles.NormalizeLogicalRoot(logicalRoot).String(), "/")
	if strings.HasPrefix(raw, "/") && raw != root && !strings.HasPrefix(raw, root+"/") {
		return "", ErrRunnerGitPathEscapesRoot
	}
	normalized, err := workspacefiles.NormalizeLogicalPathWithinRoot(raw, root)
	if err != nil {
		return "", ErrRunnerGitPathEscapesRoot
	}
	return normalized.String(), nil
}

func runnerGitContainsParentSegment(value string) bool {
	for _, segment := range strings.Split(value, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}

func runnerGitDrivePath(value string) bool {
	return len(value) >= 2 &&
		((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) &&
		value[1] == ':'
}

func cloneGitPatchExecutionInput(value GitPatchExecutionInput) GitPatchExecutionInput {
	return GitPatchExecutionInput{
		Diff:        value.Diff,
		Revert:      value.Revert,
		Atomic:      value.Atomic,
		Target:      value.Target,
		AllowBinary: value.AllowBinary,
	}
}

var _ GitExecutionBackend = (*RunnerGitExecutionBackend)(nil)
var _ RunnerBackedGitExecutionBackend = (*RunnerGitExecutionBackend)(nil)
var _ AssignmentBoundRunnerGitExecutionBackend = (*RunnerGitExecutionBackend)(nil)
