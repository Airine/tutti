package workspace

import (
	"context"
	"log/slog"
	"sync"
)

func (m *terminalSessionManager) reserveCreate() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closing {
		return ErrTerminalServiceClosing
	}
	if m.activeSessions+m.startingSessions >= m.limits.MaxActiveSessions {
		return ErrTerminalActiveCapacityExhausted
	}
	m.startingSessions++
	return nil
}

func (m *terminalSessionManager) releaseCreateReservation() {
	m.mu.Lock()
	if m.startingSessions > 0 {
		m.startingSessions--
	}
	m.mu.Unlock()
}

func (m *terminalSessionManager) commitCreate(session *terminalRuntimeSession) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.startingSessions > 0 {
		m.startingSessions--
	}
	if m.closing {
		return ErrTerminalServiceClosing
	}
	m.sessions[session.id] = session
	m.activeSessions++
	return nil
}

// sessionEnded is invoked exactly after a session publishes its first terminal
// state. Completion order at this mutex is the deterministic retention order.
// Running sessions never enter endedOrder and therefore cannot be evicted.
func (m *terminalSessionManager) sessionEnded(session *terminalRuntimeSession) {
	if m == nil || session == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if current := m.sessions[session.id]; current != session {
		return
	}
	if _, alreadyEnded := m.retainedEnded[session.id]; alreadyEnded {
		return
	}
	if m.activeSessions > 0 {
		m.activeSessions--
	}
	if m.closing {
		return
	}
	m.retainedEnded[session.id] = struct{}{}
	m.endedOrder = append(m.endedOrder, session.id)
	m.evictEndedOverLimitLocked()
}

// sessionPersistenceFault removes a session from this daemon's public view
// without deleting its active durable row. The runner attachment is failed
// closed by the session; a replacement daemon must re-read the authoritative
// row and reconcile it with the runner instead of trusting divergent memory.
func (m *terminalSessionManager) sessionPersistenceFault(session *terminalRuntimeSession) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if m.closing {
		m.mu.Unlock()
		return
	}
	if session != nil {
		if current := m.sessions[session.id]; current != session {
			m.mu.Unlock()
			return
		}
	}
	m.closing = true
	sessions := make([]*terminalRuntimeSession, 0, len(m.sessions))
	for _, current := range m.sessions {
		if current != session {
			sessions = append(sessions, current)
		}
	}
	clear(m.sessions)
	clear(m.retainedEnded)
	m.endedOrder = nil
	m.activeSessions = 0
	m.startingSessions = 0
	m.mu.Unlock()

	var wait sync.WaitGroup
	for _, current := range sessions {
		wait.Add(1)
		go func(value *terminalRuntimeSession) {
			defer wait.Done()
			value.failClosedAfterPeerPersistenceFault()
		}(current)
	}
	wait.Wait()
	workspaceID := m.runtimeWorkspace
	terminalID := ""
	if session != nil {
		workspaceID = session.workspaceID
		terminalID = session.id
	}
	slog.Error(
		"workspace terminal service stopped after durable state failure",
		"event", "workspace.terminal.persistence.fail_closed",
		"workspace_id", workspaceID,
		"terminal_session_id", terminalID,
	)
}

func (m *terminalSessionManager) evictEndedOverLimitLocked() {
	for len(m.endedOrder) > m.limits.MaxRetainedEndedSessions {
		sessionID := m.endedOrder[0]
		m.endedOrder[0] = ""
		m.endedOrder = m.endedOrder[1:]
		delete(m.retainedEnded, sessionID)
		session := m.sessions[sessionID]
		if session == nil {
			continue
		}
		// Release the PTY, lifetime context, subscribers, and retained output
		// before the final manager reference is removed. The manager lock keeps
		// concurrent attach/snapshot from observing a half-evicted session.
		closeErr := session.evict()
		delete(m.sessions, sessionID)
		if m.durable && !isNilTerminalDependency(m.runtimeStore) {
			persistCtx, cancelPersist := terminalRuntimeStoreContext(context.Background())
			err := m.runtimeStore.DeleteTerminalRuntime(persistCtx, session.workspaceID, sessionID)
			cancelPersist()
			if err != nil {
				slog.Warn(
					"workspace terminal retained record cleanup failed",
					"event", "workspace.terminal.persistence.retention_delete_failed",
					"workspace_id", session.workspaceID,
					"terminal_session_id", sessionID,
				)
			}
		}
		if closeErr != nil {
			slog.Warn(
				"workspace terminal retained session cleanup failed",
				"event", "workspace.terminal.retention.cleanup_failed",
				"workspace_id", session.workspaceID,
				"terminal_session_id", sessionID,
			)
		}
		slog.Debug(
			"workspace terminal ended session evicted",
			"event", "workspace.terminal.retention.evicted",
			"workspace_id", session.workspaceID,
			"terminal_session_id", sessionID,
			"retained_limit", m.limits.MaxRetainedEndedSessions,
		)
	}
}
