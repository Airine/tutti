package workspace

import (
	"errors"
	"testing"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

func TestDurableTerminalAcceptsMaximumSafeOutputAndGapSequences(t *testing.T) {
	for _, test := range []struct {
		name      string
		append    func(*terminalRuntimeSession) error
		eventType TerminalStreamEventType
	}{
		{
			name: "output",
			append: func(session *terminalRuntimeSession) error {
				sequence := maxTerminalSequence
				return session.appendOutputFrame("maximum", &sequence)
			},
			eventType: TerminalStreamEventOutput,
		},
		{
			name: "gap",
			append: func(session *terminalRuntimeSession) error {
				return session.appendGap(maxTerminalSequence)
			},
			eventType: TerminalStreamEventGap,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			store, session, subscriber := newTerminalSequenceBoundarySession(maxTerminalSequence - 1)
			if err := test.append(session); err != nil {
				t.Fatalf("append maximum sequence error = %v", err)
			}
			if session.seq != maxTerminalSequence {
				t.Fatalf("session sequence = %d, want %d", session.seq, maxTerminalSequence)
			}
			if got := durableCheckpointCount(store); got != 1 {
				t.Fatalf("checkpoint calls = %d, want 1", got)
			}
			select {
			case event := <-subscriber:
				if event.Type != test.eventType {
					t.Fatalf("broadcast event = %#v, want type %q", event, test.eventType)
				}
			case <-time.After(time.Second):
				t.Fatal("maximum sequence was not broadcast")
			}
		})
	}
}

func TestDurableTerminalRejectsUnsafeOutputSequenceWithoutCheckpointOrBroadcast(t *testing.T) {
	for _, sequence := range []int64{-1, 0, maxTerminalSequence + 1} {
		t.Run(sequenceBoundaryTestName(sequence), func(t *testing.T) {
			store, session, subscriber := newTerminalSequenceBoundarySession(0)
			err := session.appendOutputFrame("unsafe", &sequence)
			assertTerminalSequenceRejectedWithoutSideEffects(t, err, store, session, subscriber)
		})
	}
}

func TestDurableTerminalRejectsUnsafeGapSequenceWithoutCheckpointOrBroadcast(t *testing.T) {
	for _, sequence := range []int64{-1, 0, maxTerminalSequence + 1} {
		t.Run(sequenceBoundaryTestName(sequence), func(t *testing.T) {
			store, session, subscriber := newTerminalSequenceBoundarySession(0)
			err := session.appendGap(sequence)
			assertTerminalSequenceRejectedWithoutSideEffects(t, err, store, session, subscriber)
		})
	}
}

func newTerminalSequenceBoundarySession(
	lastSeq int64,
) (*durableTerminalTestStore, *terminalRuntimeSession, chan TerminalStreamEvent) {
	store := newDurableTerminalTestStore()
	record := durableTerminalRecord("terminal-sequence", "assignment-1", time.Now().UTC())
	record.LastSeq = lastSeq
	store.preload(record, nil)
	subscriber := make(chan TerminalStreamEvent, 2)
	session := &terminalRuntimeSession{
		id:           record.TerminalID,
		runtimeKind:  TerminalRuntimeKindVM,
		runtimeStore: store,
		seq:          lastSeq,
		status:       TerminalStatusRunning,
		subscribers: map[chan TerminalStreamEvent]struct{}{
			subscriber: {},
		},
		workspaceID: record.WorkspaceID,
	}
	return store, session, subscriber
}

func assertTerminalSequenceRejectedWithoutSideEffects(
	t *testing.T,
	err error,
	store *durableTerminalTestStore,
	session *terminalRuntimeSession,
	subscriber <-chan TerminalStreamEvent,
) {
	t.Helper()
	if !errors.Is(err, ErrTerminalRuntimeSequenceInvalid) {
		t.Fatalf("append sequence error = %v, want %v", err, ErrTerminalRuntimeSequenceInvalid)
	}
	if session.seq != 0 {
		t.Fatalf("session sequence = %d, want 0", session.seq)
	}
	if got := durableCheckpointCount(store); got != 0 {
		t.Fatalf("checkpoint calls = %d, want 0", got)
	}
	if output := durableOutputSnapshot(store, "assignment-1", "terminal-sequence"); len(output) != 0 {
		t.Fatalf("persisted output = %#v, want none", output)
	}
	select {
	case event := <-subscriber:
		t.Fatalf("invalid sequence broadcast event = %#v", event)
	default:
	}
	record, ok := store.record("assignment-1", "terminal-sequence")
	if !ok || record.State != workspacebiz.TerminalRuntimeStateActive || record.LastSeq != 0 {
		t.Fatalf("record after invalid sequence = %#v, present=%t", record, ok)
	}
}

func sequenceBoundaryTestName(sequence int64) string {
	switch sequence {
	case -1:
		return "negative"
	case 0:
		return "zero"
	default:
		return "above_maximum"
	}
}
