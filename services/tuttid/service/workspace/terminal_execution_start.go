package workspace

import (
	"context"
	"sync"
	"time"
)

// terminalStartHandoff forwards caller cancellation into the PTY lifetime only
// until startup either fails or returns a successfully-owned PTY. The
// AfterFunc stop result is the cancellation/start linearization point.
type terminalStartHandoff struct {
	startCtx       context.Context
	cancelLifetime context.CancelFunc

	mu        sync.Mutex
	detached  bool
	startErr  error
	stopStart func() bool
}

func newTerminalStartHandoff(
	startCtx context.Context,
	cancelLifetime context.CancelFunc,
) *terminalStartHandoff {
	handoff := &terminalStartHandoff{
		startCtx:       startCtx,
		cancelLifetime: cancelLifetime,
	}
	handoff.mu.Lock()
	handoff.stopStart = context.AfterFunc(startCtx, handoff.cancelFromStart)
	handoff.mu.Unlock()
	return handoff
}

func (h *terminalStartHandoff) detach() error {
	h.mu.Lock()
	h.observeStartErrorLocked()
	if h.startErr == nil && h.stopStart != nil && !h.stopStart() {
		h.observeStartErrorLocked()
		if h.startErr == nil {
			h.startErr = context.Canceled
		}
	}
	h.stopStart = nil
	if h.startErr == nil {
		h.detached = true
	}
	err := h.startErr
	h.mu.Unlock()
	if err != nil {
		h.cancelLifetime()
	}
	return err
}

// claimCleanup stops forwarding startup cancellation without canceling the
// PTY lifetime. A caller that receives a negotiated-but-uncommitted PTY uses
// this ownership point to send termination before canceling the attachment;
// otherwise cancellation could close the only control stream first.
func (h *terminalStartHandoff) claimCleanup() error {
	h.mu.Lock()
	h.observeStartErrorLocked()
	if h.startErr == nil && h.stopStart != nil && !h.stopStart() {
		h.observeStartErrorLocked()
		if h.startErr == nil {
			h.startErr = context.Canceled
		}
	}
	h.stopStart = nil
	h.detached = true
	err := h.startErr
	h.mu.Unlock()
	return err
}

func (h *terminalStartHandoff) abort() error {
	h.mu.Lock()
	h.observeStartErrorLocked()
	if h.startErr == nil && h.stopStart != nil && !h.stopStart() {
		h.observeStartErrorLocked()
		if h.startErr == nil {
			h.startErr = context.Canceled
		}
	}
	h.stopStart = nil
	err := h.startErr
	h.mu.Unlock()
	h.cancelLifetime()
	return err
}

func (h *terminalStartHandoff) cancelFromStart() {
	h.mu.Lock()
	if h.detached {
		h.mu.Unlock()
		return
	}
	h.observeStartErrorLocked()
	if h.startErr == nil {
		h.startErr = context.Canceled
	}
	h.stopStart = nil
	h.mu.Unlock()
	h.cancelLifetime()
}

func (h *terminalStartHandoff) observeStartErrorLocked() {
	if h.startErr != nil {
		return
	}
	if err := h.startCtx.Err(); err != nil {
		h.startErr = err
		return
	}
	if deadline, ok := h.startCtx.Deadline(); ok && !time.Now().Before(deadline) {
		h.startErr = context.DeadlineExceeded
	}
}

func validTerminalRuntimeKind(kind TerminalRuntimeKind) bool {
	switch kind {
	case TerminalRuntimeKindLocal, TerminalRuntimeKindVM, TerminalRuntimeKindRemote:
		return true
	default:
		return false
	}
}
