package workspace

import (
	"context"
	"reflect"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

const (
	maxTerminalDimension = executionbackend.MaxPTYDimension
	maxTerminalSequence  = executionbackend.MaxSequence
)

func validTerminalSequence(value int64) bool {
	return executionbackend.ValidSequence(value)
}

func validTerminalSequenceCursor(value int64) bool {
	return executionbackend.ValidSequenceCursor(value)
}

// TerminalRuntimeKind identifies where a terminal PTY executes.
type TerminalRuntimeKind string

const (
	TerminalRuntimeKindLocal  TerminalRuntimeKind = "local"
	TerminalRuntimeKindVM     TerminalRuntimeKind = "vm"
	TerminalRuntimeKindRemote TerminalRuntimeKind = "remote"
)

// TerminalExecutionBackend starts one workspace-scoped PTY. startCtx owns only
// startup negotiation. lifetimeCtx owns the returned PTY and must remain live
// after a successful start until the service ends the terminal session.
type TerminalExecutionBackend interface {
	StartPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request TerminalPTYStartRequest,
	) (TerminalPTYStartResult, error)
}

// DurableTerminalExecutionBackend can create a new attachment to a PTY whose
// lifetime is owned by an execution host outside tuttid. Local PTYs are
// process-local and intentionally do not implement this interface.
type DurableTerminalExecutionBackend interface {
	TerminalExecutionBackend
	AttachPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request TerminalPTYAttachRequest,
	) (TerminalPTY, error)
}

// RunnerBackedTerminalExecutionBackend describes PTY implementations whose
// lifecycle is owned by the assignment runner rather than the tuttid host. It
// is not a composition trust marker; RunnerTerminalBackendBinding recognizes
// only the package-owned concrete adapter.
type RunnerBackedTerminalExecutionBackend interface {
	DurableTerminalExecutionBackend
	RunnerBackedTerminalExecutionBackend()
}

type RunnerTerminalExecutionBinding struct {
	AssignmentID string
	LogicalRoot  string
}

type AssignmentBoundRunnerTerminalExecutionBackend interface {
	RunnerBackedTerminalExecutionBackend
	RunnerTerminalExecutionBinding() RunnerTerminalExecutionBinding
}

type TerminalPTYStartRequest struct {
	WorkspaceID  string
	SessionID    string
	RequestedCWD string
	ProfileID    string
	Cols         int
	Rows         int
	InitialInput []byte
}

type TerminalPTYStartResult struct {
	PTY TerminalPTY
	// PTYID is the exact opaque durable-runner identifier. Local backends leave
	// it empty and do not implement DurableTerminalExecutionBackend.
	PTYID       string
	CWD         string
	Title       string
	ProfileID   *string
	RuntimeKind TerminalRuntimeKind
}

type TerminalPTYAttachRequest struct {
	WorkspaceID string
	SessionID   string
	PTYID       string
	AfterSeq    *int64
}

// TerminalPTY is one live pseudoterminal. Recv has a single reader. Terminate
// is idempotent, may run concurrently with Recv, another Terminate, or Close,
// and must honor context cancellation while its control request is in flight.
// Close must be idempotent and concurrency safe, unblock Recv, and release only
// this PTY's transport resources.
type TerminalPTY interface {
	Recv() (TerminalPTYFrame, error)
	Write(context.Context, []byte) error
	Resize(context.Context, TerminalPTYSize) error
	Terminate(context.Context) error
	Close() error
}

type TerminalPTYSize struct {
	Cols int
	Rows int
}

type TerminalPTYFrame struct {
	Output []byte
	Seq    *int64
	GapEnd *int64
	Exit   *TerminalPTYExit
}

type TerminalPTYExit struct {
	Code    *int
	Signal  *string
	Message string
}

// TerminalPTYForegroundInspector is optional. Backends without a trustworthy
// foreground-process signal leave close-guard evaluation conservative.
type TerminalPTYForegroundInspector interface {
	ForegroundProcess(context.Context) (TerminalPTYForeground, bool, error)
}

type TerminalPTYForeground struct {
	HasForegroundProcess bool
	LeaderCommand        *string
}

func isNilTerminalDependency(value any) bool {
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
