package workspace

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"
)

const (
	maxTerminalReplayFrames = 900
	// Every retained output can be preceded by a gap and the session cursor can
	// end with one more trailing gap. Metadata, state, and exit are the protocol
	// envelopes. Derive the buffer from all three bounds so replay queueing while
	// holding the session mutex cannot deadlock. Extra headroom absorbs live
	// output while the caller begins draining the newly returned stream.
	terminalReplayMaxGapFrames           = maxTerminalReplayFrames + 1
	terminalReplayProtocolEnvelopeFrames = 3
	terminalReplayEnvelopeFrames         = terminalReplayProtocolEnvelopeFrames + 1
	terminalLiveFrameHeadroom            = 128
	terminalStreamBufferFrames           = maxTerminalReplayFrames + terminalReplayMaxGapFrames + terminalReplayProtocolEnvelopeFrames + terminalLiveFrameHeadroom
)

type terminalRuntimeSession struct {
	mu                 sync.Mutex
	cancelLifetime     context.CancelFunc
	cols               int
	createdAt          time.Time
	cwd                string
	endedAt            *time.Time
	exitCode           *int
	exitSignal         *string
	id                 string
	lastError          *string
	output             string
	outputChunks       []terminalOutputChunk
	outputChars        int
	profileID          *string
	pty                TerminalPTY
	persistenceFaulted bool
	runnerPTYID        string
	runtimeStore       terminalRuntimeStore
	releaseOnce        sync.Once
	releaseErr         error
	rows               int
	runtimeKind        TerminalRuntimeKind
	seq                int64
	status             TerminalStatus
	subscribers        map[chan TerminalStreamEvent]struct{}
	serviceClosing     bool
	termination        *terminalTerminationAttempt
	title              string
	updatedAt          *time.Time
	workspaceID        string
	onEnded            func(*terminalRuntimeSession)
	onPersistenceFault func(*terminalRuntimeSession)
}

// terminalTerminationAttempt linearizes an explicit user termination with the
// single receive loop without holding the session mutex across a runner call.
// The receive loop records a concurrent exit/transport loss here and leaves
// finalization to the caller that owns the termination attempt.
type terminalTerminationAttempt struct {
	done               chan struct{}
	err                error
	observedExit       *TerminalPTYExit
	observedStreamLost bool
	observedEOF        bool
}

type terminalForegroundProcess struct {
	hasForegroundProcess bool
	leaderCommand        *string
}

type terminalOutputChunk struct {
	data string
	seq  int64
}

func (s *terminalRuntimeSession) snapshot() TerminalSession {
	s.mu.Lock()
	defer s.mu.Unlock()

	cwd := s.cwd
	return TerminalSession{
		Cols:        s.cols,
		CreatedAt:   s.createdAt,
		Cwd:         &cwd,
		EndedAt:     cloneTimePointer(s.endedAt),
		ID:          s.id,
		LastError:   cloneStringPointer(s.lastError),
		ProfileID:   cloneStringPointer(s.profileID),
		RuntimeKind: s.runtimeKind,
		Rows:        s.rows,
		Status:      s.status,
		Title:       s.title,
		UpdatedAt:   cloneTimePointer(s.updatedAt),
		WorkspaceID: s.workspaceID,
	}
}

func (s *terminalRuntimeSession) outputSnapshot() TerminalSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()

	data, fromSeq, truncated := s.contiguousSnapshotLocked()
	toSeq := s.seq
	updatedAt := time.Now().UTC().UnixMilli()
	return TerminalSnapshot{
		Data:      data,
		FromSeq:   fromSeq,
		ToSeq:     &toSeq,
		Truncated: &truncated,
		UpdatedAt: &updatedAt,
	}
}

// contiguousSnapshotLocked returns only the newest output suffix whose frame
// sequences are contiguous through the current cursor. Joining bytes across a
// runner gap would fabricate terminal/UTF-8 state that was never observed.
func (s *terminalRuntimeSession) contiguousSnapshotLocked() (string, *int64, bool) {
	if len(s.outputChunks) == 0 || s.outputChunks[len(s.outputChunks)-1].seq != s.seq {
		return "", nil, s.seq > 0
	}
	start := len(s.outputChunks) - 1
	for start > 0 && s.outputChunks[start-1].seq == s.outputChunks[start].seq-1 {
		start--
	}
	truncated := start > 0 || s.outputChunks[start].seq > 1
	var data strings.Builder
	for _, chunk := range s.outputChunks[start:] {
		data.WriteString(chunk.data)
	}
	result := data.String()
	if len(result) > maxTerminalSnapshotChars {
		result = result[len(result)-maxTerminalSnapshotChars:]
		truncated = true
	}
	fromSeq := s.outputChunks[start].seq
	return result, &fromSeq, truncated
}

func (s *terminalRuntimeSession) write(ctx context.Context, data string) error {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing || isNilTerminalDependency(s.pty) {
		s.mu.Unlock()
		return ErrTerminalNotRunning
	}
	pty := s.pty
	s.mu.Unlock()
	return pty.Write(ctx, []byte(data))
}

func (s *terminalRuntimeSession) receiveLoop(pty TerminalPTY) {
	for {
		frame, err := pty.Recv()
		if frame.GapEnd != nil {
			if checkpointErr := s.appendGap(*frame.GapEnd); checkpointErr != nil {
				s.recordExecutionFailure(checkpointErr, false)
				return
			}
		}
		if len(frame.Output) > 0 {
			if checkpointErr := s.appendOutputFrame(string(frame.Output), frame.Seq); checkpointErr != nil {
				s.recordExecutionFailure(checkpointErr, false)
				return
			}
		}
		if frame.Exit != nil {
			s.finishExit(*frame.Exit)
			return
		}
		if err != nil {
			// EOF without an explicit exit frame cannot prove the remote process
			// ended. Fail closed and keep transport details out of client state.
			s.recordExecutionFailure(err, true)
			return
		}
	}
}

func (s *terminalRuntimeSession) appendOutput(data string) {
	_ = s.appendOutputFrame(data, nil)
}

func (s *terminalRuntimeSession) appendOutputFrame(data string, upstreamSeq *int64) error {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing {
		s.mu.Unlock()
		return nil
	}
	if !validTerminalSequenceCursor(s.seq) {
		s.mu.Unlock()
		return ErrTerminalRuntimeSequenceInvalid
	}
	if !isNilTerminalDependency(s.runtimeStore) && upstreamSeq == nil {
		s.mu.Unlock()
		return ErrTerminalRuntimeSequenceRequired
	}

	if upstreamSeq != nil && !validTerminalSequence(*upstreamSeq) {
		s.mu.Unlock()
		return ErrTerminalRuntimeSequenceInvalid
	}
	if upstreamSeq == nil && s.seq == maxTerminalSequence {
		s.mu.Unlock()
		return ErrTerminalRuntimeSequenceInvalid
	}

	seq := s.seq + 1
	if upstreamSeq != nil {
		if *upstreamSeq <= s.seq {
			s.mu.Unlock()
			return nil
		}
		seq = *upstreamSeq
	}
	if err := s.persistCheckpointLocked(seq, data); err != nil {
		s.mu.Unlock()
		return ErrTerminalRuntimePersistenceFailed
	}
	if upstreamSeq != nil && *upstreamSeq > s.seq+1 {
		s.broadcastGapLocked(s.seq+1, *upstreamSeq-1)
	}

	s.output += data
	if len(s.output) > maxTerminalSnapshotChars*2 {
		s.output = s.output[len(s.output)-maxTerminalSnapshotChars:]
	}
	s.seq = seq
	s.outputChunks = append(s.outputChunks, terminalOutputChunk{data: data, seq: seq})
	s.outputChars += len(data)
	for (s.outputChars > maxTerminalReplayChars || len(s.outputChunks) > maxTerminalReplayFrames) && len(s.outputChunks) > 0 {
		s.outputChars -= len(s.outputChunks[0].data)
		s.outputChunks = s.outputChunks[1:]
	}
	s.touchLocked()
	status := s.status
	s.broadcastLocked(TerminalStreamEvent{
		Type:      TerminalStreamEventOutput,
		SessionID: s.id,
		Data:      data,
		Seq:       &seq,
		Status:    status,
	})
	s.mu.Unlock()
	return nil
}

func (s *terminalRuntimeSession) appendGap(gapEnd int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !validTerminalSequence(gapEnd) || !validTerminalSequenceCursor(s.seq) {
		return ErrTerminalRuntimeSequenceInvalid
	}
	if isEndedTerminalStatus(s.status) || s.serviceClosing || gapEnd <= s.seq {
		return nil
	}
	if err := s.persistGapLocked(gapEnd); err != nil {
		return ErrTerminalRuntimePersistenceFailed
	}
	s.broadcastGapLocked(s.seq+1, gapEnd)
	s.seq = gapEnd
	s.touchLocked()
	return nil
}

func (s *terminalRuntimeSession) finishExit(exit TerminalPTYExit) {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing {
		s.mu.Unlock()
		return
	}
	if s.termination != nil {
		s.termination.observedExit = cloneTerminalPTYExit(&exit)
		s.mu.Unlock()
		return
	}
	faultPTY, persistenceFault := s.applyExitLocked(exit)
	s.mu.Unlock()
	if persistenceFault {
		s.completePersistenceFault(faultPTY)
		return
	}
	_ = s.releasePTY()
	s.notifyEnded()
}

// applyExitLocked persists and publishes one runner-observed exit. The caller
// must hold s.mu and must release the PTY/notify retention after unlocking.
func (s *terminalRuntimeSession) applyExitLocked(exit TerminalPTYExit) (TerminalPTY, bool) {
	now := s.nextRuntimeTimeLocked()
	failed := exit.Signal != nil || (exit.Code != nil && *exit.Code != 0) || exit.Message != ""
	status := TerminalStatusExited
	var lastError *string
	if failed {
		message := ErrTerminalProcessFailed.Error()
		if s.runtimeKind == TerminalRuntimeKindLocal && exit.Message != "" {
			message = exit.Message
		}
		lastError = &message
		status = TerminalStatusFailed
	}
	exitCode := cloneIntPointer(exit.Code)
	exitSignal := cloneStringPointer(exit.Signal)
	if err := s.persistEndLocked(status, now, lastError, exitCode, exitSignal); err != nil {
		message := ErrTerminalExecutionStreamLost.Error()
		if fallbackErr := s.persistEndLocked(TerminalStatusFailed, now, &message, nil, nil); fallbackErr != nil {
			return s.markPersistenceFaultLocked(), true
		}
		lastError = &message
		status = TerminalStatusFailed
		exitCode = nil
		exitSignal = nil
	}
	s.endedAt = &now
	s.updatedAt = &now
	s.lastError = cloneStringPointer(lastError)
	s.status = status
	s.exitCode = cloneIntPointer(exitCode)
	s.exitSignal = cloneStringPointer(exitSignal)
	s.broadcastLocked(TerminalStreamEvent{
		Type:      TerminalStreamEventExit,
		SessionID: s.id,
		Status:    status,
		Error:     cloneStringPointer(lastError),
		Code:      cloneIntPointer(exitCode),
		Signal:    cloneStringPointer(exitSignal),
	})
	s.closeSubscribersLocked()
	return nil, false
}

func (s *terminalRuntimeSession) recordExecutionFailure(err error, terminationCanWin bool) {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing {
		s.mu.Unlock()
		return
	}
	if terminationCanWin && s.termination != nil {
		s.termination.observedStreamLost = true
		s.termination.observedEOF = errors.Is(err, io.EOF)
		s.mu.Unlock()
		return
	}
	faultPTY, persistenceFault := s.applyExecutionFailureLocked()
	s.mu.Unlock()
	if persistenceFault {
		s.completePersistenceFault(faultPTY)
		s.logExecutionStreamLost(err)
		return
	}
	terminateTerminalPTYBestEffort(faultPTY)
	_ = s.releasePTY()
	s.notifyEnded()
	s.logExecutionStreamLost(err)
}

// applyExecutionFailureLocked persists and publishes a sanitized stream-loss
// terminal state. The caller must hold s.mu and finish PTY cleanup unlocked.
func (s *terminalRuntimeSession) applyExecutionFailureLocked() (TerminalPTY, bool) {
	message := ErrTerminalExecutionStreamLost.Error()
	now := s.nextRuntimeTimeLocked()
	if persistErr := s.persistEndLocked(TerminalStatusFailed, now, &message, nil, nil); persistErr != nil {
		return s.markPersistenceFaultLocked(), true
	}
	s.lastError = &message
	s.status = TerminalStatusFailed
	s.endedAt = &now
	s.updatedAt = &now
	s.exitCode = nil
	s.exitSignal = nil
	s.broadcastLocked(TerminalStreamEvent{
		Type:      TerminalStreamEventError,
		SessionID: s.id,
		Status:    TerminalStatusFailed,
		Error:     &message,
	})
	s.closeSubscribersLocked()
	return s.pty, false
}

func (s *terminalRuntimeSession) logExecutionStreamLost(err error) {
	slog.Warn(
		"workspace terminal execution stream lost",
		"event", "workspace.terminal.execution_stream_lost",
		"workspace_id", s.workspaceID,
		"terminal_session_id", s.id,
		"runtime_kind", string(s.runtimeKind),
		"eof", errors.Is(err, io.EOF),
	)
}

func (s *terminalRuntimeSession) markPersistenceFaultLocked() TerminalPTY {
	s.serviceClosing = true
	s.persistenceFaulted = true
	s.completeTerminationAttemptLocked(s.termination, ErrTerminalRuntimePersistenceFailed)
	for subscriber := range s.subscribers {
		close(subscriber)
	}
	s.subscribers = nil
	return s.pty
}

func (s *terminalRuntimeSession) completePersistenceFault(pty TerminalPTY) {
	if s.onPersistenceFault != nil {
		s.onPersistenceFault(s)
	}
	terminateTerminalPTYBestEffort(pty)
	_ = s.releasePTY()
	s.mu.Lock()
	s.output = ""
	s.outputChunks = nil
	s.outputChars = 0
	s.pty = nil
	s.cancelLifetime = nil
	s.runnerPTYID = ""
	s.mu.Unlock()
}

func (s *terminalRuntimeSession) failClosedAfterPeerPersistenceFault() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.serviceClosing {
		s.mu.Unlock()
		return
	}
	pty := s.markPersistenceFaultLocked()
	s.mu.Unlock()
	terminateTerminalPTYBestEffort(pty)
	_ = s.releasePTY()
	s.mu.Lock()
	s.output = ""
	s.outputChunks = nil
	s.outputChars = 0
	s.pty = nil
	s.cancelLifetime = nil
	s.runnerPTYID = ""
	s.mu.Unlock()
}

func terminateTerminalPTYBestEffort(pty TerminalPTY) {
	if isNilTerminalDependency(pty) {
		return
	}
	terminateCtx, cancelTerminate := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelTerminate()
	_ = pty.Terminate(terminateCtx)
}

func (s *terminalRuntimeSession) resize(ctx context.Context, size TerminalPTYSize) error {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing || isNilTerminalDependency(s.pty) {
		s.mu.Unlock()
		return ErrTerminalNotRunning
	}
	pty := s.pty
	s.mu.Unlock()
	if err := pty.Resize(ctx, size); err != nil {
		return err
	}

	s.mu.Lock()
	if isEndedTerminalStatus(s.status) || s.serviceClosing {
		s.mu.Unlock()
		return ErrTerminalNotRunning
	}
	now := s.nextRuntimeTimeLocked()
	if err := s.persistResizeLocked(size, now); err != nil {
		faultPTY := s.markPersistenceFaultLocked()
		s.mu.Unlock()
		s.completePersistenceFault(faultPTY)
		return ErrTerminalRuntimePersistenceFailed
	}
	s.cols = size.Cols
	s.rows = size.Rows
	s.updatedAt = &now
	s.mu.Unlock()
	return nil
}

func (s *terminalRuntimeSession) terminate(ctx context.Context) error {
	s.mu.Lock()
	if isEndedTerminalStatus(s.status) {
		s.mu.Unlock()
		return nil
	}
	if s.serviceClosing || isNilTerminalDependency(s.pty) {
		persistenceFaulted := s.persistenceFaulted
		s.mu.Unlock()
		if persistenceFaulted {
			return ErrTerminalRuntimePersistenceFailed
		}
		return ErrTerminalNotRunning
	}
	if s.termination != nil {
		attempt := s.termination
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-attempt.done:
			return attempt.err
		}
	}
	pty := s.pty
	attempt := &terminalTerminationAttempt{done: make(chan struct{})}
	s.termination = attempt
	s.mu.Unlock()

	terminateErr := pty.Terminate(ctx)

	s.mu.Lock()
	if s.serviceClosing {
		persistenceFaulted := s.persistenceFaulted
		s.completeTerminationAttemptLocked(attempt, ErrTerminalNotRunning)
		s.mu.Unlock()
		if persistenceFaulted {
			return ErrTerminalRuntimePersistenceFailed
		}
		return ErrTerminalNotRunning
	}
	if isEndedTerminalStatus(s.status) {
		s.completeTerminationAttemptLocked(attempt, nil)
		s.mu.Unlock()
		return nil
	}
	if terminateErr != nil && attempt.observedExit == nil && !attempt.observedStreamLost {
		s.completeTerminationAttemptLocked(attempt, terminateErr)
		s.mu.Unlock()
		return terminateErr
	}

	if terminateErr != nil && attempt.observedExit != nil {
		exit := *attempt.observedExit
		s.completeTerminationAttemptLocked(attempt, terminateErr)
		faultPTY, persistenceFault := s.applyExitLocked(exit)
		s.mu.Unlock()
		if persistenceFault {
			s.completePersistenceFault(faultPTY)
			return ErrTerminalRuntimePersistenceFailed
		}
		_ = s.releasePTY()
		s.notifyEnded()
		return terminateErr
	}
	if terminateErr != nil && attempt.observedStreamLost {
		observedErr := errors.New("terminal transport ended during termination")
		if attempt.observedEOF {
			observedErr = io.EOF
		}
		s.completeTerminationAttemptLocked(attempt, terminateErr)
		faultPTY, persistenceFault := s.applyExecutionFailureLocked()
		s.mu.Unlock()
		if persistenceFault {
			s.completePersistenceFault(faultPTY)
			s.logExecutionStreamLost(observedErr)
			return ErrTerminalRuntimePersistenceFailed
		}
		terminateTerminalPTYBestEffort(faultPTY)
		_ = s.releasePTY()
		s.notifyEnded()
		s.logExecutionStreamLost(observedErr)
		return terminateErr
	}

	now := s.nextRuntimeTimeLocked()
	if err := s.persistEndLocked(TerminalStatusExited, now, nil, nil, nil); err != nil {
		faultPTY := s.markPersistenceFaultLocked()
		s.mu.Unlock()
		s.completePersistenceFault(faultPTY)
		return ErrTerminalRuntimePersistenceFailed
	}
	s.endedAt = &now
	s.updatedAt = &now
	s.exitCode = nil
	s.exitSignal = nil
	s.status = TerminalStatusExited
	s.broadcastLocked(TerminalStreamEvent{
		Type:      TerminalStreamEventExit,
		SessionID: s.id,
		Status:    TerminalStatusExited,
	})
	s.closeSubscribersLocked()
	s.completeTerminationAttemptLocked(attempt, nil)
	s.mu.Unlock()
	releaseErr := s.releasePTY()
	s.notifyEnded()
	return releaseErr
}

func (s *terminalRuntimeSession) completeTerminationAttemptLocked(
	attempt *terminalTerminationAttempt,
	err error,
) {
	if attempt == nil || s.termination != attempt {
		return
	}
	attempt.err = err
	s.termination = nil
	close(attempt.done)
}

func (s *terminalRuntimeSession) foregroundProcess(ctx context.Context) (terminalForegroundProcess, bool) {
	s.mu.Lock()
	pty := s.pty
	closing := s.serviceClosing
	s.mu.Unlock()
	if closing || isNilTerminalDependency(pty) {
		return terminalForegroundProcess{}, false
	}
	inspector, ok := pty.(TerminalPTYForegroundInspector)
	if !ok {
		return terminalForegroundProcess{}, false
	}
	foreground, supported, err := inspector.ForegroundProcess(ctx)
	if err != nil || !supported {
		return terminalForegroundProcess{}, false
	}
	return terminalForegroundProcess{
		hasForegroundProcess: foreground.HasForegroundProcess,
		leaderCommand:        cloneStringPointer(foreground.LeaderCommand),
	}, true
}

func (s *terminalRuntimeSession) shutdown() error {
	s.mu.Lock()
	ended := isEndedTerminalStatus(s.status)
	s.mu.Unlock()
	if !ended {
		return s.terminate(context.Background())
	}
	return s.releasePTY()
}

// detachForServiceShutdown releases only this daemon's runner attachment. The
// assignment runner remains the process-lifetime owner, and the durable row is
// intentionally kept active so a replacement daemon can attach at lastSeq.
func (s *terminalRuntimeSession) detachForServiceShutdown() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	s.serviceClosing = true
	s.completeTerminationAttemptLocked(s.termination, ErrTerminalNotRunning)
	for subscriber := range s.subscribers {
		close(subscriber)
	}
	s.subscribers = nil
	s.mu.Unlock()

	releaseErr := s.releasePTY()
	s.mu.Lock()
	s.output = ""
	s.outputChunks = nil
	s.outputChars = 0
	s.pty = nil
	s.cancelLifetime = nil
	s.runnerPTYID = ""
	s.mu.Unlock()
	return releaseErr
}

func (s *terminalRuntimeSession) releasePTY() error {
	s.releaseOnce.Do(func() {
		if s.cancelLifetime != nil {
			s.cancelLifetime()
		}
		if !isNilTerminalDependency(s.pty) {
			s.releaseErr = s.pty.Close()
		}
	})
	return s.releaseErr
}

func (s *terminalRuntimeSession) notifyEnded() {
	if s.onEnded != nil {
		s.onEnded(s)
	}
}

// evict performs final resource release and drops manager-owned retained
// buffers before the manager removes its session reference. Existing attached
// streams receive their already-queued terminal events and then observe a
// closed channel.
func (s *terminalRuntimeSession) evict() error {
	shutdownErr := s.shutdown()
	releaseErr := s.releasePTY()

	s.mu.Lock()
	for subscriber := range s.subscribers {
		close(subscriber)
	}
	s.subscribers = nil
	s.output = ""
	s.outputChunks = nil
	s.outputChars = 0
	s.pty = nil
	s.cancelLifetime = nil
	s.mu.Unlock()

	return errors.Join(shutdownErr, releaseErr)
}

func (s *terminalRuntimeSession) touchLocked() {
	now := s.nextRuntimeTimeLocked()
	s.updatedAt = &now
}

func (s *terminalRuntimeSession) nextRuntimeTimeLocked() time.Time {
	now := time.Now().UTC()
	if now.Before(s.createdAt) {
		now = s.createdAt
	}
	if s.updatedAt != nil && now.Before(*s.updatedAt) {
		now = *s.updatedAt
	}
	return now
}

func (s *terminalRuntimeSession) snapshotLocked() TerminalSession {
	cwd := s.cwd
	return TerminalSession{
		Cols:        s.cols,
		CreatedAt:   s.createdAt,
		Cwd:         &cwd,
		EndedAt:     cloneTimePointer(s.endedAt),
		ID:          s.id,
		LastError:   cloneStringPointer(s.lastError),
		ProfileID:   cloneStringPointer(s.profileID),
		Rows:        s.rows,
		RuntimeKind: s.runtimeKind,
		Status:      s.status,
		Title:       s.title,
		UpdatedAt:   cloneTimePointer(s.updatedAt),
		WorkspaceID: s.workspaceID,
	}
}

func cloneIntPointer(value *int) *int {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func cloneTerminalPTYExit(value *TerminalPTYExit) *TerminalPTYExit {
	if value == nil {
		return nil
	}
	return &TerminalPTYExit{
		Code:    cloneIntPointer(value.Code),
		Signal:  cloneStringPointer(value.Signal),
		Message: value.Message,
	}
}

func boolValue(value *bool) bool {
	return value != nil && *value
}

func nullableInt64Value(value *int64) any {
	if value == nil {
		return nil
	}
	return *value
}
