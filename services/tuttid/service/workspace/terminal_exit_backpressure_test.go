package workspace

import (
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func TestTerminalAttachCapsLiveSubscribersBeforeAllocatingReplay(t *testing.T) {
	t.Parallel()

	session := &terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-subscriber-cap",
		rows:        24,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	streams := make([]TerminalStream, 0, maxTerminalSubscribersPerSession)
	for index := 0; index < maxTerminalSubscribersPerSession; index++ {
		stream, err := session.attachStreamValidated(AttachTerminalInput{})
		if err != nil {
			t.Fatalf("AttachStream(%d) error = %v", index, err)
		}
		streams = append(streams, stream)
	}
	if _, err := session.attachStreamValidated(AttachTerminalInput{}); !errors.Is(err, ErrTerminalSubscriberCapacityExhausted) {
		t.Fatalf("AttachStream(over cap) error = %v, want %v", err, ErrTerminalSubscriberCapacityExhausted)
	}
	session.mu.Lock()
	got := len(session.subscribers)
	session.mu.Unlock()
	if got != maxTerminalSubscribersPerSession {
		t.Fatalf("subscriber count = %d, want %d", got, maxTerminalSubscribersPerSession)
	}
	for _, stream := range streams {
		stream.Close()
	}
}

func TestTerminalCompletionClosesLiveSubscriberAfterTerminalEvent(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name      string
		complete  func(*terminalRuntimeSession)
		wantEvent TerminalStreamEventType
	}{
		{
			name: "exit",
			complete: func(session *terminalRuntimeSession) {
				code := 0
				session.finishExit(TerminalPTYExit{Code: &code})
			},
			wantEvent: TerminalStreamEventExit,
		},
		{
			name: "stream failure",
			complete: func(session *terminalRuntimeSession) {
				session.recordExecutionFailure(io.EOF, true)
			},
			wantEvent: TerminalStreamEventError,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			session := &terminalRuntimeSession{
				cols:        80,
				createdAt:   time.Now().UTC(),
				cwd:         "/workspace",
				id:          "terminal-complete-" + test.name,
				rows:        24,
				runtimeKind: TerminalRuntimeKindVM,
				status:      TerminalStatusRunning,
				title:       "runner-shell",
				workspaceID: "assignment-1",
			}
			stream, err := session.attachStreamValidated(AttachTerminalInput{})
			if err != nil {
				t.Fatalf("AttachStream() error = %v", err)
			}
			defer stream.Close()
			<-stream.Events
			<-stream.Events

			test.complete(session)
			event, open := <-stream.Events
			if !open || event.Type != test.wantEvent {
				t.Fatalf("terminal event = %#v, open=%t, want %q", event, open, test.wantEvent)
			}
			if _, open := <-stream.Events; open {
				t.Fatal("completed live subscriber channel remained open")
			}
			session.mu.Lock()
			subscriberCount := len(session.subscribers)
			session.mu.Unlock()
			if subscriberCount != 0 {
				t.Fatalf("completed subscribers = %d, want 0", subscriberCount)
			}
		})
	}
}

func TestTerminalExitProjectionKeepsLocalMessageAndSanitizesRunnerDiagnostics(t *testing.T) {
	t.Parallel()

	exitCode := 7
	local := terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-local",
		rows:        24,
		runtimeKind: TerminalRuntimeKindLocal,
		status:      TerminalStatusRunning,
		title:       "shell",
		workspaceID: "local-workspace",
	}
	local.finishExit(TerminalPTYExit{Code: &exitCode, Message: "exit status 7"})
	localSnapshot := local.snapshot()
	if localSnapshot.Status != TerminalStatusFailed ||
		localSnapshot.LastError == nil || *localSnapshot.LastError != "exit status 7" {
		t.Fatalf("local exit projection = %#v", localSnapshot)
	}

	const runnerDiagnostic = "CANARY_TOKEN=/srv/private/assignment.env"
	runner := terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-runner",
		rows:        24,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	runnerExit := sanitizeRunnerTerminalExit(&TerminalPTYExit{Message: runnerDiagnostic})
	if runnerExit == nil || runnerExit.Message != ErrTerminalProcessFailed.Error() {
		t.Fatalf("sanitized runner exit = %#v", runnerExit)
	}
	runner.finishExit(*runnerExit)
	runnerSnapshot := runner.snapshot()
	if runnerSnapshot.Status != TerminalStatusFailed ||
		runnerSnapshot.LastError == nil || *runnerSnapshot.LastError != ErrTerminalProcessFailed.Error() {
		t.Fatalf("runner exit projection = %#v", runnerSnapshot)
	}
	if strings.Contains(*runnerSnapshot.LastError, "CANARY_TOKEN") ||
		strings.Contains(*runnerSnapshot.LastError, "/srv/private") {
		t.Fatalf("runner exit leaked diagnostics: %q", *runnerSnapshot.LastError)
	}
}

func TestTerminalLiveSubscriberOverflowClosesStreamAndReconnectsWithReplay(t *testing.T) {
	t.Parallel()

	session := &terminalRuntimeSession{
		cols:        80,
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-backpressure",
		rows:        24,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	stream := session.attachStream(AttachTerminalInput{})
	if got := len(stream.Events); got != terminalReplayProtocolEnvelopeFrames-1 {
		t.Fatalf("initial replay events = %d, want %d", got, terminalReplayProtocolEnvelopeFrames-1)
	}

	// Leave the client unread. The final append cannot enter the full live
	// buffer, so the service must close and forget the subscriber rather than
	// silently losing an event on an apparently healthy stream.
	for index := 0; index < terminalStreamBufferFrames-1; index++ {
		session.appendOutput("x")
	}

	session.mu.Lock()
	statusAfterOverflow := session.status
	subscriberCount := len(session.subscribers)
	lastSeq := session.seq
	session.mu.Unlock()
	if statusAfterOverflow != TerminalStatusDetached {
		t.Fatalf("status after overflow = %q, want %q", statusAfterOverflow, TerminalStatusDetached)
	}
	if subscriberCount != 0 {
		t.Fatalf("subscribers after overflow = %d, want 0", subscriberCount)
	}
	if _, open := <-stream.Events; !open {
		t.Fatal("overflow stream closed before delivering its already-buffered replay")
	}
	for range terminalStreamBufferFrames - 1 {
		<-stream.Events
	}
	if _, open := <-stream.Events; open {
		t.Fatal("overflow stream remained open after buffered events drained")
	}

	afterSeq := lastSeq - 2
	reconnected, err := session.attachStreamValidated(AttachTerminalInput{AfterSeq: &afterSeq})
	if err != nil {
		t.Fatalf("reconnect AttachStream() error = %v", err)
	}
	defer reconnected.Close()
	stream.Close()

	wantSeq := map[int64]bool{lastSeq - 1: false, lastSeq: false}
	queued := len(reconnected.Events)
	for range queued {
		event := <-reconnected.Events
		if event.Type == TerminalStreamEventOutput && event.Seq != nil {
			if _, expected := wantSeq[*event.Seq]; expected {
				wantSeq[*event.Seq] = true
			}
		}
	}
	for seq, seen := range wantSeq {
		if !seen {
			t.Fatalf("reconnect replay did not include seq %d", seq)
		}
	}
	session.mu.Lock()
	reconnectedStatus := session.status
	reconnectedSubscribers := len(session.subscribers)
	session.mu.Unlock()
	if reconnectedStatus != TerminalStatusRunning || reconnectedSubscribers != 1 {
		t.Fatalf(
			"reconnected session = status:%q subscribers:%d, want running/1",
			reconnectedStatus,
			reconnectedSubscribers,
		)
	}
}
