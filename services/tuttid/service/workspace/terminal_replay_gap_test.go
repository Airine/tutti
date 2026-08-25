package workspace

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestTerminalServiceAfterSeqRejectsNegativeAndAhead(t *testing.T) {
	pty := newScriptedTerminalPTY()
	service := mustTerminalServiceWithBackend(t, &recordingTerminalExecutionBackend{
		result: TerminalPTYStartResult{
			PTY:         pty,
			CWD:         "/workspace",
			Title:       "runner-shell",
			RuntimeKind: TerminalRuntimeKindVM,
		},
	})
	defer func() { _ = service.Close() }()

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}

	negative := int64(-1)
	if _, err := service.AttachStream(
		context.Background(),
		"assignment-1",
		created.ID,
		AttachTerminalInput{AfterSeq: &negative},
	); !errors.Is(err, ErrTerminalAfterSeqNegative) {
		t.Fatalf("AttachStream(afterSeq=-1) error = %v, want %v", err, ErrTerminalAfterSeqNegative)
	}

	ahead := int64(1)
	if _, err := service.AttachStream(
		context.Background(),
		"assignment-1",
		created.ID,
		AttachTerminalInput{AfterSeq: &ahead},
	); !errors.Is(err, ErrTerminalAfterSeqAhead) {
		t.Fatalf("AttachStream(afterSeq=1, current=0) error = %v, want %v", err, ErrTerminalAfterSeqAhead)
	}

	aboveSafeInteger := maxTerminalSequence + 1
	if _, err := service.AttachStream(
		context.Background(),
		"assignment-1",
		created.ID,
		AttachTerminalInput{AfterSeq: &aboveSafeInteger},
	); !errors.Is(err, ErrTerminalAfterSeqAhead) {
		t.Fatalf("AttachStream(afterSeq=max+1) error = %v, want %v", err, ErrTerminalAfterSeqAhead)
	}
}

func TestTerminalReplayAcceptsMaximumSafeIntegerCursor(t *testing.T) {
	session := newTerminalReplayGapSession(TerminalStatusRunning)
	session.seq = maxTerminalSequence
	afterSeq := maxTerminalSequence
	stream, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("attachStreamValidated(afterSeq=max) error = %v", err)
	}
	defer stream.Close()
	events := drainQueuedTerminalReplayEvents(stream.Events)
	if len(events) != 2 || events[0].Type != TerminalStreamEventMeta ||
		events[1].Type != TerminalStreamEventState {
		t.Fatalf("maximum cursor replay = %#v, want metadata and state", events)
	}
}

func TestTerminalReplayGapReportsMiddleRangeBeforeOutput(t *testing.T) {
	session := newTerminalReplayGapSession(TerminalStatusRunning)
	seqOne := int64(1)
	seqThree := int64(3)
	if err := session.appendOutputFrame("one", &seqOne); err != nil {
		t.Fatalf("append seq one: %v", err)
	}
	if err := session.appendOutputFrame("three", &seqThree); err != nil {
		t.Fatalf("append seq three: %v", err)
	}

	afterSeq := int64(0)
	stream, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("attachStreamValidated() error = %v", err)
	}
	defer stream.Close()
	events := drainQueuedTerminalReplayEvents(stream.Events)

	if len(events) != 5 {
		t.Fatalf("replay events = %#v, want output, gap, output, metadata, state", events)
	}
	assertTerminalReplayOutput(t, events[0], 1, "one")
	assertTerminalReplayGap(t, events[1], 2, 2)
	assertTerminalReplayOutput(t, events[2], 3, "three")
	if events[3].Type != TerminalStreamEventMeta || events[4].Type != TerminalStreamEventState {
		t.Fatalf("replay envelopes = %#v, want metadata then state", events[3:])
	}
}

func TestTerminalReplayGapReportsTrailingRangeAndClosesEndedReplay(t *testing.T) {
	session := newTerminalReplayGapSession(TerminalStatusRunning)
	session.appendOutput("one")
	if err := session.appendGap(4); err != nil {
		t.Fatalf("append trailing gap: %v", err)
	}
	session.mu.Lock()
	session.status = TerminalStatusExited
	session.mu.Unlock()

	afterSeq := int64(0)
	stream, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("attachStreamValidated() error = %v", err)
	}
	defer stream.Close()
	events := drainClosedTerminalReplayEvents(stream.Events)

	if len(events) != 5 {
		t.Fatalf("ended replay events = %#v, want output, gap, metadata, state, exit", events)
	}
	assertTerminalReplayOutput(t, events[0], 1, "one")
	assertTerminalReplayGap(t, events[1], 2, 4)
	if events[2].Type != TerminalStreamEventMeta ||
		events[3].Type != TerminalStreamEventState ||
		events[4].Type != TerminalStreamEventExit {
		t.Fatalf("ended replay envelopes = %#v, want metadata, state, exit", events[2:])
	}
	if events[3].Status != TerminalStatusExited || events[4].Status != TerminalStatusExited {
		t.Fatalf("ended replay statuses = state:%q exit:%q", events[3].Status, events[4].Status)
	}
}

func TestTerminalReplayGapAfterSeqZeroReportsEvictedPrefix(t *testing.T) {
	session := newTerminalReplayGapSession(TerminalStatusRunning)
	for range maxTerminalReplayFrames + 2 {
		session.appendOutput("x")
	}

	afterSeq := int64(0)
	stream, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("attachStreamValidated() error = %v", err)
	}
	defer stream.Close()
	events := drainQueuedTerminalReplayEvents(stream.Events)

	if len(events) == 0 {
		t.Fatal("evicted replay returned no events")
	}
	assertTerminalReplayGap(t, events[0], 1, 2)
	outputCount := 0
	for _, event := range events {
		if event.Type == TerminalStreamEventOutput {
			outputCount++
		}
	}
	if outputCount != maxTerminalReplayFrames {
		t.Fatalf("evicted replay output count = %d, want %d", outputCount, maxTerminalReplayFrames)
	}
}

func TestTerminalReplayGapBufferCoversWorstCase(t *testing.T) {
	minimumCapacity := maxTerminalReplayFrames + terminalReplayMaxGapFrames + terminalReplayProtocolEnvelopeFrames
	if terminalStreamBufferFrames < minimumCapacity {
		t.Fatalf("terminal stream buffer = %d, want at least %d", terminalStreamBufferFrames, minimumCapacity)
	}

	session := newTerminalReplayGapSession(TerminalStatusRunning)
	for index := range maxTerminalReplayFrames {
		seq := int64((index + 1) * 2)
		if err := session.appendOutputFrame("x", &seq); err != nil {
			t.Fatalf("append seq %d: %v", seq, err)
		}
	}
	if err := session.appendGap(int64(maxTerminalReplayFrames*2 + 1)); err != nil {
		t.Fatalf("append final gap: %v", err)
	}
	session.mu.Lock()
	session.status = TerminalStatusExited
	session.mu.Unlock()

	afterSeq := int64(0)
	stream, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("attachStreamValidated() error = %v", err)
	}
	defer stream.Close()
	events := drainClosedTerminalReplayEvents(stream.Events)

	gapCount := 0
	outputCount := 0
	for _, event := range events {
		switch event.Type {
		case TerminalStreamEventGap:
			gapCount++
		case TerminalStreamEventOutput:
			outputCount++
		}
	}
	if gapCount != terminalReplayMaxGapFrames {
		t.Fatalf("worst-case replay gap count = %d, want %d", gapCount, terminalReplayMaxGapFrames)
	}
	if outputCount != maxTerminalReplayFrames {
		t.Fatalf("worst-case replay output count = %d, want %d", outputCount, maxTerminalReplayFrames)
	}
	if len(events) != minimumCapacity {
		t.Fatalf("worst-case replay event count = %d, want %d", len(events), minimumCapacity)
	}
}

func newTerminalReplayGapSession(status TerminalStatus) *terminalRuntimeSession {
	return &terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-replay-gap",
		rows:        24,
		runtimeKind: TerminalRuntimeKindVM,
		status:      status,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
}

func drainQueuedTerminalReplayEvents(events <-chan TerminalStreamEvent) []TerminalStreamEvent {
	result := make([]TerminalStreamEvent, 0, len(events))
	for len(events) > 0 {
		result = append(result, <-events)
	}
	return result
}

func drainClosedTerminalReplayEvents(events <-chan TerminalStreamEvent) []TerminalStreamEvent {
	result := make([]TerminalStreamEvent, 0, len(events))
	for event := range events {
		result = append(result, event)
	}
	return result
}

func assertTerminalReplayGap(t *testing.T, event TerminalStreamEvent, fromSeq int64, toSeq int64) {
	t.Helper()
	if event.Type != TerminalStreamEventGap ||
		event.FromSeq == nil || *event.FromSeq != fromSeq ||
		event.ToSeq == nil || *event.ToSeq != toSeq {
		t.Fatalf("gap event = %#v, want %d..%d", event, fromSeq, toSeq)
	}
}

func assertTerminalReplayOutput(t *testing.T, event TerminalStreamEvent, seq int64, data string) {
	t.Helper()
	if event.Type != TerminalStreamEventOutput ||
		event.Seq == nil || *event.Seq != seq ||
		event.Data != data {
		t.Fatalf("output event = %#v, want seq=%d data=%q", event, seq, data)
	}
}
