package workspace

import (
	"log/slog"
	"sync"
)

func (s *terminalRuntimeSession) attachStream(input AttachTerminalInput) TerminalStream {
	stream, _ := s.attachStreamValidated(input)
	return stream
}

func (s *terminalRuntimeSession) attachStreamValidated(input AttachTerminalInput) (TerminalStream, error) {
	var gapFromSeq *int64
	var gapToSeq *int64
	replayGapCount := 0
	replayOutputCount := 0

	s.mu.Lock()
	if s.serviceClosing {
		s.mu.Unlock()
		return TerminalStream{}, ErrTerminalNotRunning
	}
	if err := s.validateAfterSeqLocked(input.AfterSeq); err != nil {
		s.mu.Unlock()
		return TerminalStream{}, err
	}
	ended := isEndedTerminalStatus(s.status)
	if !ended && len(s.subscribers) >= maxTerminalSubscribersPerSession {
		s.mu.Unlock()
		return TerminalStream{}, ErrTerminalSubscriberCapacityExhausted
	}
	ch := make(chan TerminalStreamEvent, terminalStreamBufferFrames)
	if s.status == TerminalStatusDetached {
		s.status = TerminalStatusRunning
		s.touchLocked()
	}

	afterSeq := int64(0)
	if input.AfterSeq != nil {
		afterSeq = *input.AfterSeq
	}
	cursor := afterSeq
	queueGap := func(fromSeq int64, toSeq int64) {
		if fromSeq > toSeq {
			return
		}
		if gapFromSeq == nil {
			firstGapSeq := fromSeq
			gapFromSeq = &firstGapSeq
		}
		lastGapSeq := toSeq
		gapToSeq = &lastGapSeq
		replayGapCount++
		ch <- TerminalStreamEvent{
			Type:      TerminalStreamEventGap,
			SessionID: s.id,
			FromSeq:   &fromSeq,
			ToSeq:     &toSeq,
			Status:    s.status,
		}
	}
	for _, chunk := range s.outputChunks {
		if chunk.seq <= cursor {
			continue
		}
		queueGap(cursor+1, chunk.seq-1)
		replayOutputCount++
		seq := chunk.seq
		ch <- TerminalStreamEvent{
			Type:      TerminalStreamEventOutput,
			SessionID: s.id,
			Data:      chunk.data,
			Seq:       &seq,
			Status:    s.status,
		}
		cursor = chunk.seq
	}
	if s.seq > cursor {
		queueGap(cursor+1, s.seq)
	}
	ch <- s.metadataEventLocked()
	ch <- TerminalStreamEvent{
		Type:      TerminalStreamEventState,
		SessionID: s.id,
		Status:    s.status,
		Error:     cloneStringPointer(s.lastError),
	}
	if ended {
		ch <- TerminalStreamEvent{
			Type:      TerminalStreamEventExit,
			SessionID: s.id,
			Status:    s.status,
			Error:     cloneStringPointer(s.lastError),
			Code:      cloneIntPointer(s.exitCode),
			Signal:    cloneStringPointer(s.exitSignal),
		}
	}
	// Register only after replay is fully queued while holding the same mutex
	// used by broadcast. Ended sessions close replay-only channels immediately.
	if ended {
		close(ch)
	} else {
		if s.subscribers == nil {
			s.subscribers = make(map[chan TerminalStreamEvent]struct{})
		}
		s.subscribers[ch] = struct{}{}
	}
	subscriberCount := len(s.subscribers)
	snapshot := s.snapshotLocked()
	s.mu.Unlock()
	slog.Info(
		"workspace terminal attach stream prepared",
		"event", "workspace.terminal.attach",
		"workspace_id", s.workspaceID,
		"terminal_session_id", s.id,
		"after_seq", nullableInt64Value(input.AfterSeq),
		"gap_from_seq", nullableInt64Value(gapFromSeq),
		"gap_to_seq", nullableInt64Value(gapToSeq),
		"replay_gap_count", replayGapCount,
		"replay_event_count", len(ch),
		"replay_output_count", replayOutputCount,
		"status", string(snapshot.Status),
		"subscriber_count", subscriberCount,
	)

	var once sync.Once
	return TerminalStream{
		Events:  ch,
		Session: snapshot,
		close: func() {
			once.Do(func() {
				detached := false
				s.mu.Lock()
				delete(s.subscribers, ch)
				if len(s.subscribers) == 0 && !isEndedTerminalStatus(s.status) {
					s.status = TerminalStatusDetached
					s.touchLocked()
					s.broadcastLocked(TerminalStreamEvent{
						Type:      TerminalStreamEventState,
						SessionID: s.id,
						Status:    TerminalStatusDetached,
					})
					detached = true
				}
				s.mu.Unlock()
				if detached {
					slog.Info(
						"workspace terminal stream detached",
						"event", "workspace.terminal.detach",
						"workspace_id", s.workspaceID,
						"terminal_session_id", s.id,
					)
				}
			})
		},
	}, nil
}

func (s *terminalRuntimeSession) validateAfterSeqLocked(afterSeq *int64) error {
	if afterSeq == nil {
		return nil
	}
	if *afterSeq < 0 {
		return ErrTerminalAfterSeqNegative
	}
	if !validTerminalSequenceCursor(*afterSeq) || *afterSeq > s.seq {
		return ErrTerminalAfterSeqAhead
	}
	return nil
}

func (s *terminalRuntimeSession) broadcastLocked(event TerminalStreamEvent) {
	droppedSubscriber := false
	for subscriber := range s.subscribers {
		select {
		case subscriber <- event:
		default:
			close(subscriber)
			delete(s.subscribers, subscriber)
			droppedSubscriber = true
			slog.Warn(
				"workspace terminal subscriber backlog closed stream",
				"event", "workspace.terminal.stream.backpressure_closed",
				"terminal_session_id", event.SessionID,
				"stream_event_type", string(event.Type),
				"stream_event_seq", nullableInt64Value(event.Seq),
				"subscriber_buffer_cap", cap(subscriber),
				"subscriber_buffer_len", len(subscriber),
			)
		}
	}
	if droppedSubscriber && len(s.subscribers) == 0 && !isEndedTerminalStatus(s.status) {
		s.status = TerminalStatusDetached
		s.touchLocked()
	}
}

func (s *terminalRuntimeSession) broadcastGapLocked(fromSeq int64, toSeq int64) {
	if fromSeq > toSeq {
		return
	}
	s.broadcastLocked(TerminalStreamEvent{
		Type:      TerminalStreamEventGap,
		SessionID: s.id,
		FromSeq:   &fromSeq,
		ToSeq:     &toSeq,
		Status:    s.status,
	})
}

func (s *terminalRuntimeSession) closeSubscribersLocked() {
	for subscriber := range s.subscribers {
		close(subscriber)
	}
	s.subscribers = nil
}

func (s *terminalRuntimeSession) metadataEventLocked() TerminalStreamEvent {
	cwd := s.cwd
	runtimeKind := string(s.runtimeKind)
	title := s.title
	return TerminalStreamEvent{
		Type:        TerminalStreamEventMeta,
		SessionID:   s.id,
		Cwd:         &cwd,
		ProfileID:   cloneStringPointer(s.profileID),
		RuntimeKind: &runtimeKind,
		Title:       &title,
	}
}
