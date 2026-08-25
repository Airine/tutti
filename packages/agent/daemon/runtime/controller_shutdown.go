package agentruntime

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
)

var ErrControllerClosing = errors.New("agent runtime controller is closing")

// controllerShutdownState separates the shutdown bit from startMu. Shutdown
// must publish the bit before waiting for an already-running provider startup;
// otherwise another Start can enter the mutex queue and create a process after
// the shutdown scan has completed.
type controllerShutdownState struct {
	closing atomic.Bool
	once    sync.Once
	result  CloseAllLiveSessionsResult
}

func (c *Controller) rejectProviderStartupDuringShutdown() error {
	if c != nil && c.shutdown.closing.Load() {
		return ErrControllerClosing
	}
	return nil
}

// CloseAllLiveSessions is the Controller shutdown barrier. It force-terminates
// every live provider process regardless of idle time, active turns, or pending
// approvals, but deliberately preserves controller session records for resume.
// It publishes the closing state first, waits for any provider startup that
// already crossed the gate, and only then scans and closes live sessions. The
// barrier guarantees a process returned late by Start or Resume is registered
// before the scan and cannot be orphaned. The mutex is released before taking
// per-session lifecycle locks; the closing bit prevents new startup, while the
// release avoids reversing Exec's lifecycle-lock-then-startup-lock order.
// Subsequent calls are idempotent.
func (c *Controller) CloseAllLiveSessions(ctx context.Context) CloseAllLiveSessionsResult {
	if c == nil {
		return CloseAllLiveSessionsResult{}
	}
	c.shutdown.closing.Store(true)
	c.shutdown.once.Do(func() {
		// Wait for the startup critical section, then release it before closing
		// individual sessions. No startup can cross the published closing bit.
		c.waitForProviderStartupBarrier()
		c.shutdown.result = c.closeAllLiveSessions(ctx)
	})
	// Waiting is intentionally outside shutdown.once. If one caller's deadline
	// expires while a report is in progress, a later caller can still wait for
	// the already-sealed worker to finish; the provider close pass remains once.
	c.closeReportWorker(ctx)
	return c.shutdown.result
}

func (c *Controller) waitForProviderStartupBarrier() {
	c.startMu.Lock()
	defer c.startMu.Unlock()
	if !c.shutdown.closing.Load() {
		// CloseAllLiveSessions publishes closing before it waits on startMu.
		// Keep the store here as a defensive invariant repair for direct helper
		// calls in future tests while preserving the same startup barrier.
		c.shutdown.closing.Store(true)
	}
}

func (c *Controller) closeAllLiveSessions(ctx context.Context) CloseAllLiveSessionsResult {
	var result CloseAllLiveSessionsResult
	type candidate struct {
		session Session
		adapter Adapter
	}
	c.mu.Lock()
	candidates := make([]candidate, 0, len(c.sessions))
	for _, session := range c.sessions {
		candidates = append(candidates, candidate{
			session: session,
			adapter: c.adapters[session.Provider],
		})
	}
	c.mu.Unlock()

	for _, cand := range candidates {
		probe, ok := cand.adapter.(LiveSessionProbeAdapter)
		if !ok || !probe.HasLiveSession(cand.session) {
			continue
		}
		result.Scanned++
		releaseLifecycleLock := c.acquireLifecycleLock(cand.session.RoomID, cand.session.AgentSessionID)
		err := cand.adapter.Close(ctx, cand.session)
		releaseLifecycleLock()
		if err != nil {
			result.Failed++
			slog.Warn("agent live session shutdown close failed",
				"event", "agent_session.shutdown_close.failed",
				"room_id", cand.session.RoomID,
				"agent_session_id", cand.session.AgentSessionID,
				"provider", cand.session.Provider,
				"error", err.Error(),
			)
			continue
		}
		result.Closed++
	}
	return result
}

// closeReportWorker seals the queue before waiting, so callbacks arriving from
// provider goroutines during shutdown cannot send on a closed channel. Closing
// the channel makes the worker flush its coalescer and all queued reports. A
// shutdown deadline bounds waiting for a reporter that is itself stuck; the
// sealed worker still exits later if that reporter returns.
func (c *Controller) closeReportWorker(ctx context.Context) {
	c.reportMu.Lock()
	if !c.reportClosed {
		c.reportClosed = true
		if c.reportCh != nil {
			close(c.reportCh)
		}
	}
	done := c.reportDone
	c.reportMu.Unlock()

	if done == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-done:
	case <-ctx.Done():
	}
}
