package agent

import executionbackend "github.com/tutti-os/tutti/packages/execution/backend"

// RunnerGitOperation is the bounded service-owned taxonomy for complete Git
// use cases delegated to an assignment runner. It deliberately does not live
// in the protocol-neutral process/PTY execution package.
type RunnerGitOperation string

const (
	RunnerGitOperationUnknown      RunnerGitOperation = "unknown"
	RunnerGitOperationListBranches RunnerGitOperation = "git_list_branches"
	RunnerGitOperationReadDiff     RunnerGitOperation = "git_read_diff"
	RunnerGitOperationPatchSupport RunnerGitOperation = "git_patch_support"
	RunnerGitOperationApplyPatch   RunnerGitOperation = "git_apply_patch"
)

// RunnerGitBoundaryError preserves typed inspection of the private cause while
// exposing only a fixed Git operation classifier at service and HTTP edges.
type RunnerGitBoundaryError struct {
	operation RunnerGitOperation
	cause     error
}

func (e *RunnerGitBoundaryError) Error() string {
	return executionbackend.ErrRunnerOperationFailed.Error() + ": " +
		string(normalizeRunnerGitOperation(e.Operation()))
}

func (e *RunnerGitBoundaryError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.cause
}

func (*RunnerGitBoundaryError) Is(target error) bool {
	return target == executionbackend.ErrRunnerOperationFailed
}

func (e *RunnerGitBoundaryError) Operation() RunnerGitOperation {
	if e == nil {
		return RunnerGitOperationUnknown
	}
	return normalizeRunnerGitOperation(e.operation)
}

// WrapRunnerGitError returns nil for a nil cause and otherwise projects the
// service-owned safe Git boundary error. Re-wrapping an existing Git boundary
// error preserves its original operation and cause chain.
func WrapRunnerGitError(operation RunnerGitOperation, cause error) error {
	if cause == nil {
		return nil
	}
	if _, safe := cause.(*RunnerGitBoundaryError); safe {
		return cause
	}
	return &RunnerGitBoundaryError{
		operation: normalizeRunnerGitOperation(operation),
		cause:     cause,
	}
}

func normalizeRunnerGitOperation(operation RunnerGitOperation) RunnerGitOperation {
	switch operation {
	case RunnerGitOperationListBranches,
		RunnerGitOperationReadDiff,
		RunnerGitOperationPatchSupport,
		RunnerGitOperationApplyPatch:
		return operation
	default:
		return RunnerGitOperationUnknown
	}
}
