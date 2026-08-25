package workspace

import "time"

// TerminalRuntimeState is the durable process state used only for restoring an
// assignment runner attachment. Subscriber-derived UI states such as running
// and detached are intentionally not persisted.
type TerminalRuntimeState string

const (
	TerminalRuntimeStateActive TerminalRuntimeState = "active"
	TerminalRuntimeStateExited TerminalRuntimeState = "exited"
	TerminalRuntimeStateFailed TerminalRuntimeState = "failed"

	// TerminalRuntimeFailureProcessExited and TerminalRuntimeFailureStreamLost
	// are the complete durable failure vocabulary. Persisting an allowlisted
	// reason instead of transport diagnostics prevents runner paths, environment
	// values, or credentials from being restored into public terminal state.
	TerminalRuntimeFailureProcessExited = "terminal process exited unsuccessfully"
	TerminalRuntimeFailureStreamLost    = "terminal execution stream closed before an exit frame"
)

func (state TerminalRuntimeState) Valid() bool {
	switch state {
	case TerminalRuntimeStateActive, TerminalRuntimeStateExited, TerminalRuntimeStateFailed:
		return true
	default:
		return false
	}
}

// TerminalRuntimeRecord contains only bounded, non-credential metadata needed
// to reconstruct a public terminal session and reattach its runner stream.
// RunnerPTYID is private to the daemon/runner boundary and must not enter HTTP
// contracts, logs, or client state.
type TerminalRuntimeRecord struct {
	WorkspaceID string
	TerminalID  string
	RunnerPTYID string
	CWD         string
	Title       string
	ProfileID   *string
	RuntimeKind string
	State       TerminalRuntimeState
	Cols        int
	Rows        int
	LastSeq     int64
	CreatedAt   time.Time
	UpdatedAt   time.Time
	EndedAt     *time.Time
	LastError   *string
	ExitCode    *int
	ExitSignal  *string
}

type TerminalRuntimeOutputChunk struct {
	WorkspaceID string
	TerminalID  string
	Seq         int64
	Data        string
}
