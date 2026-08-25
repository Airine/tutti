package executionbackend

import "errors"

var (
	ErrScopeIDRequired          = errors.New("execution scope id is required")
	ErrRuntimeSessionIDRequired = errors.New("execution runtime session id is required")
	ErrExecutableRequired       = errors.New("execution command executable is required")
	ErrProcessStreamRequired    = errors.New("execution process stream is required")
	ErrProcessIDRequired        = errors.New("execution process id is required")
	ErrProcessIDInvalid         = errors.New("execution process id is invalid")
	ErrProcessAfterSeqInvalid   = errors.New("execution process after sequence is invalid")
	ErrProcessSettleNotSealed   = errors.New("execution process generation was not sealed")
	ErrPTYStreamRequired        = errors.New("execution pty stream is required")
	ErrPTYSizeInvalid           = errors.New("execution pty size is invalid")
	ErrPTYIDRequired            = errors.New("execution pty id is required")
	ErrPTYIDInvalid             = errors.New("execution pty id is invalid")
	ErrPTYAfterSeqInvalid       = errors.New("execution pty after sequence is invalid")
	ErrRunnerOperationFailed    = errors.New("runner execution operation failed")
)

// RunnerOperation is a bounded, non-sensitive classifier for one call across
// the trusted runner boundary. It is safe to expose in daemon state and HTTP
// developer messages; the wrapped transport cause is not.
type RunnerOperation string

const (
	RunnerOperationUnknown           RunnerOperation = "unknown"
	RunnerOperationProcessStart      RunnerOperation = "process_start"
	RunnerOperationProcessAttach     RunnerOperation = "process_attach"
	RunnerOperationProcessReceive    RunnerOperation = "process_receive"
	RunnerOperationProcessSend       RunnerOperation = "process_send"
	RunnerOperationProcessSignal     RunnerOperation = "process_signal"
	RunnerOperationProcessInputClose RunnerOperation = "process_input_close"
	RunnerOperationProcessTerminate  RunnerOperation = "process_terminate"
	RunnerOperationProcessKill       RunnerOperation = "process_kill"
	RunnerOperationProcessClose      RunnerOperation = "process_close"
	RunnerOperationProcessSettle     RunnerOperation = "process_settle"
	RunnerOperationPTYStart          RunnerOperation = "pty_start"
	RunnerOperationPTYAttach         RunnerOperation = "pty_attach"
	RunnerOperationPTYReceive        RunnerOperation = "pty_receive"
	RunnerOperationPTYSend           RunnerOperation = "pty_send"
	RunnerOperationPTYResize         RunnerOperation = "pty_resize"
	RunnerOperationPTYTerminate      RunnerOperation = "pty_terminate"
	RunnerOperationPTYClose          RunnerOperation = "pty_close"
)

// RunnerBoundaryError prevents runner-provided error strings from crossing
// into persisted state or HTTP responses. Unwrap preserves typed inspection
// for internal policy and retry decisions.
type RunnerBoundaryError struct {
	operation RunnerOperation
	cause     error
}

func (e *RunnerBoundaryError) Error() string {
	operation := normalizeRunnerOperation(e.Operation())
	return ErrRunnerOperationFailed.Error() + ": " + string(operation)
}

func (e *RunnerBoundaryError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.cause
}

func (*RunnerBoundaryError) Is(target error) bool {
	return target == ErrRunnerOperationFailed
}

func (e *RunnerBoundaryError) Operation() RunnerOperation {
	if e == nil {
		return RunnerOperationUnknown
	}
	return normalizeRunnerOperation(e.operation)
}

// WrapRunnerError returns nil for a nil cause and otherwise projects a stable
// boundary error. Re-wrapping an already safe boundary error preserves its
// original operation and cause chain.
func WrapRunnerError(operation RunnerOperation, cause error) error {
	if cause == nil {
		return nil
	}
	if _, safe := cause.(*RunnerBoundaryError); safe {
		return cause
	}
	return &RunnerBoundaryError{
		operation: normalizeRunnerOperation(operation),
		cause:     cause,
	}
}

func normalizeRunnerOperation(operation RunnerOperation) RunnerOperation {
	switch operation {
	case RunnerOperationProcessStart,
		RunnerOperationProcessAttach,
		RunnerOperationProcessReceive,
		RunnerOperationProcessSend,
		RunnerOperationProcessSignal,
		RunnerOperationProcessInputClose,
		RunnerOperationProcessTerminate,
		RunnerOperationProcessKill,
		RunnerOperationProcessClose,
		RunnerOperationProcessSettle,
		RunnerOperationPTYStart,
		RunnerOperationPTYAttach,
		RunnerOperationPTYReceive,
		RunnerOperationPTYSend,
		RunnerOperationPTYResize,
		RunnerOperationPTYTerminate,
		RunnerOperationPTYClose:
		return operation
	default:
		return RunnerOperationUnknown
	}
}
