package workspace

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNewTerminalServiceRejectsNilExecutionBackend(t *testing.T) {
	t.Parallel()

	var typedNil *recordingTerminalExecutionBackend
	for _, test := range []struct {
		name    string
		backend TerminalExecutionBackend
	}{
		{name: "nil"},
		{name: "typed nil", backend: typedNil},
	} {
		t.Run(test.name, func(t *testing.T) {
			service, err := NewTerminalService(test.backend)
			if service != nil || !errors.Is(err, ErrTerminalExecutionBackendRequired) {
				t.Fatalf("NewTerminalService() = (%#v, %v), want nil, %v", service, err, ErrTerminalExecutionBackendRequired)
			}
		})
	}
}

func TestTerminalServiceUsesInjectedBackendAndDetachesSuccessfulStartLifetime(t *testing.T) {
	t.Parallel()

	pty := newScriptedTerminalPTY()
	backend := &recordingTerminalExecutionBackend{
		result: TerminalPTYStartResult{
			PTY:         pty,
			CWD:         "/workspace/repo",
			Title:       "runner-shell",
			RuntimeKind: TerminalRuntimeKindVM,
		},
	}
	service := mustTerminalServiceWithBackend(t, backend)
	defer func() { _ = service.Close() }()
	ctx, cancel := context.WithCancel(context.Background())
	session, err := service.Create(ctx, "assignment-1", CreateTerminalInput{
		Cwd:          stringPointerForTerminalTest("/workspace/repo"),
		InitialInput: stringPointerForTerminalTest("echo ready\r"),
		Cols:         intPointerForTerminalTest(120),
		Rows:         intPointerForTerminalTest(40),
	})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	cancel()

	select {
	case <-backend.lifetimeCtx.Done():
		t.Fatal("successful PTY lifetime followed Create request cancellation")
	case <-time.After(25 * time.Millisecond):
	}
	if session.RuntimeKind != TerminalRuntimeKindVM || session.Cwd == nil || *session.Cwd != "/workspace/repo" {
		t.Fatalf("Create() session = %#v", session)
	}
	if backend.request.WorkspaceID != "assignment-1" ||
		backend.request.RequestedCWD != "/workspace/repo" ||
		string(backend.request.InitialInput) != "echo ready\r" ||
		backend.request.Cols != 120 || backend.request.Rows != 40 {
		t.Fatalf("backend request = %#v", backend.request)
	}

	if err := service.Write(context.Background(), "assignment-1", session.ID, "echo next\r"); err != nil {
		t.Fatalf("Write() error = %v", err)
	}
	if _, err := service.Resize(context.Background(), "assignment-1", session.ID, ResizeTerminalInput{Cols: 100, Rows: 30}); err != nil {
		t.Fatalf("Resize() error = %v", err)
	}
	if got := string(pty.writes[0]); got != "echo next\r" {
		t.Fatalf("PTY write = %q", got)
	}
	if pty.lastSize != (TerminalPTYSize{Cols: 100, Rows: 30}) {
		t.Fatalf("PTY size = %#v", pty.lastSize)
	}

	pty.frames <- scriptedTerminalPTYResult{frame: TerminalPTYFrame{Output: []byte("ready\r\n")}}
	zero := 0
	pty.frames <- scriptedTerminalPTYResult{frame: TerminalPTYFrame{Exit: &TerminalPTYExit{Code: &zero}}}
	waitForTerminalStatus(t, service, "assignment-1", session.ID, TerminalStatusExited)
	snapshot, err := service.Snapshot(context.Background(), "assignment-1", session.ID)
	if err != nil {
		t.Fatalf("Snapshot() error = %v", err)
	}
	if !strings.Contains(snapshot.Data, "ready") {
		t.Fatalf("Snapshot() data = %q", snapshot.Data)
	}
}

func TestTerminalServiceCanceledStartClosesLatePTYWithoutRegisteringSession(t *testing.T) {
	t.Parallel()

	pty := newScriptedTerminalPTY()
	startEntered := make(chan struct{})
	releaseStart := make(chan struct{})
	backend := &recordingTerminalExecutionBackend{
		start: func(
			_ context.Context,
			_ context.Context,
			_ TerminalPTYStartRequest,
		) (TerminalPTYStartResult, error) {
			close(startEntered)
			<-releaseStart
			return TerminalPTYStartResult{
				PTY:         pty,
				CWD:         "/workspace",
				Title:       "runner-shell",
				RuntimeKind: TerminalRuntimeKindVM,
			}, nil
		},
	}
	service := mustTerminalServiceWithBackend(t, backend)
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() {
		_, err := service.Create(ctx, "assignment-1", CreateTerminalInput{})
		result <- err
	}()
	<-startEntered
	cancel()
	close(releaseStart)
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("Create() error = %v, want context canceled", err)
	}
	if pty.closeCalls != 1 {
		t.Fatalf("late PTY close calls = %d, want 1", pty.closeCalls)
	}
	sessions, err := service.List(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(sessions) != 0 {
		t.Fatalf("List() sessions = %#v, want none", sessions)
	}
}

func TestTerminalServiceSanitizesExecutionStreamFailure(t *testing.T) {
	t.Parallel()

	pty := newScriptedTerminalPTY()
	backend := &recordingTerminalExecutionBackend{result: TerminalPTYStartResult{
		PTY:         pty,
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}}
	service := mustTerminalServiceWithBackend(t, backend)
	defer func() { _ = service.Close() }()
	session, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	pty.frames <- scriptedTerminalPTYResult{err: errors.New("runner read /srv/private/assignment-1 failed")}
	failed := waitForTerminalStatus(t, service, "assignment-1", session.ID, TerminalStatusFailed)
	if failed.LastError == nil || *failed.LastError != ErrTerminalExecutionStreamLost.Error() {
		t.Fatalf("LastError = %v, want sanitized stream error", failed.LastError)
	}
	if strings.Contains(*failed.LastError, "/srv/private") {
		t.Fatalf("LastError leaked runner path: %q", *failed.LastError)
	}
}

func TestTerminalReplayIsFrameBoundedAndOrdered(t *testing.T) {
	t.Parallel()

	session := &terminalRuntimeSession{
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-1",
		rows:        24,
		cols:        80,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	for index := range maxTerminalReplayFrames + 100 {
		session.appendOutput(string(rune('a' + index%26)))
	}
	afterSeq := int64(1)
	stream := session.attachStream(AttachTerminalInput{AfterSeq: &afterSeq})
	defer stream.Close()

	outputCount := 0
	var previousSeq int64
	gapSeen := false
	for len(stream.Events) > 0 {
		event := <-stream.Events
		switch event.Type {
		case TerminalStreamEventGap:
			gapSeen = true
		case TerminalStreamEventOutput:
			outputCount++
			if event.Seq == nil || *event.Seq <= previousSeq {
				t.Fatalf("output seq = %v after %d", event.Seq, previousSeq)
			}
			previousSeq = *event.Seq
		}
	}
	if !gapSeen {
		t.Fatal("bounded replay did not report an evicted-frame gap")
	}
	if outputCount != maxTerminalReplayFrames {
		t.Fatalf("replay output frames = %d, want %d", outputCount, maxTerminalReplayFrames)
	}
}

func TestTerminalRuntimePreservesUpstreamSeqAndGap(t *testing.T) {
	t.Parallel()

	session := &terminalRuntimeSession{
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-1",
		rows:        24,
		cols:        80,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	stream := session.attachStream(AttachTerminalInput{})
	defer stream.Close()
	for len(stream.Events) > 0 {
		<-stream.Events
	}

	seq := int64(5)
	if err := session.appendOutputFrame("runner-output", &seq); err != nil {
		t.Fatalf("append runner output: %v", err)
	}
	gap := <-stream.Events
	if gap.Type != TerminalStreamEventGap || gap.FromSeq == nil || *gap.FromSeq != 1 ||
		gap.ToSeq == nil || *gap.ToSeq != 4 {
		t.Fatalf("gap event = %#v", gap)
	}
	output := <-stream.Events
	if output.Type != TerminalStreamEventOutput || output.Seq == nil || *output.Seq != 5 ||
		output.Data != "runner-output" {
		t.Fatalf("output event = %#v", output)
	}

	duplicateSeq := int64(5)
	if err := session.appendOutputFrame("duplicate", &duplicateSeq); err != nil {
		t.Fatalf("append duplicate output: %v", err)
	}
	select {
	case event := <-stream.Events:
		t.Fatalf("duplicate upstream seq emitted event: %#v", event)
	default:
	}
}

func TestTerminalReplayBufferCoversWorstCaseEnvelope(t *testing.T) {
	t.Parallel()

	if terminalStreamBufferFrames < maxTerminalReplayFrames+terminalReplayEnvelopeFrames {
		t.Fatalf(
			"terminal stream buffer = %d, want at least %d",
			terminalStreamBufferFrames,
			maxTerminalReplayFrames+terminalReplayEnvelopeFrames,
		)
	}

	session := &terminalRuntimeSession{
		createdAt:   time.Now().UTC(),
		cwd:         "/workspace",
		id:          "terminal-worst-case",
		rows:        24,
		cols:        80,
		runtimeKind: TerminalRuntimeKindVM,
		status:      TerminalStatusRunning,
		title:       "runner-shell",
		workspaceID: "assignment-1",
	}
	for range maxTerminalReplayFrames + 2 {
		session.appendOutput("x")
	}
	session.mu.Lock()
	session.status = TerminalStatusExited
	session.mu.Unlock()
	afterSeq := int64(1)
	stream := session.attachStream(AttachTerminalInput{AfterSeq: &afterSeq})
	defer stream.Close()

	if got, want := len(stream.Events), maxTerminalReplayFrames+terminalReplayEnvelopeFrames; got != want {
		t.Fatalf("worst-case replay events = %d, want %d", got, want)
	}
}

func TestTerminalServiceCloseReapsDetachedPTY(t *testing.T) {
	t.Parallel()

	pty := newScriptedTerminalPTY()
	service := mustTerminalServiceWithBackend(t, &recordingTerminalExecutionBackend{result: TerminalPTYStartResult{
		PTY:         pty,
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}})
	session, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	stream, err := service.AttachStream(context.Background(), "assignment-1", session.ID, AttachTerminalInput{})
	if err != nil {
		t.Fatalf("AttachStream() error = %v", err)
	}
	stream.Close()
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	if pty.terminateCalls != 1 || pty.closeCalls != 1 {
		t.Fatalf("PTY cleanup calls = terminate:%d close:%d, want 1 each", pty.terminateCalls, pty.closeCalls)
	}
}

func TestTerminalServiceCloseWaitsForLateCreateAndReapsPTY(t *testing.T) {
	t.Parallel()

	pty := newScriptedTerminalPTY()
	startEntered := make(chan struct{})
	releaseStart := make(chan struct{})
	backend := &recordingTerminalExecutionBackend{
		start: func(
			_ context.Context,
			_ context.Context,
			_ TerminalPTYStartRequest,
		) (TerminalPTYStartResult, error) {
			close(startEntered)
			<-releaseStart
			return TerminalPTYStartResult{
				PTY:         pty,
				CWD:         "/workspace",
				Title:       "runner-shell",
				RuntimeKind: TerminalRuntimeKindVM,
			}, nil
		},
	}
	service := mustTerminalServiceWithBackend(t, backend)
	createDone := make(chan error, 1)
	go func() {
		_, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
		createDone <- err
	}()
	<-startEntered

	closeDone := make(chan error, 1)
	go func() { closeDone <- service.Close() }()
	waitForTerminalServiceClosing(t, service)
	if _, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{}); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("Create() during Close error = %v, want %v", err, ErrTerminalServiceClosing)
	}
	select {
	case err := <-closeDone:
		t.Fatalf("Close() returned before in-flight Create: %v", err)
	default:
	}

	close(releaseStart)
	if err := <-createDone; err != nil {
		t.Fatalf("in-flight Create() error = %v", err)
	}
	if err := <-closeDone; err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	pty.mu.Lock()
	terminateCalls := pty.terminateCalls
	closeCalls := pty.closeCalls
	pty.mu.Unlock()
	if terminateCalls != 1 || closeCalls != 1 {
		t.Fatalf("late PTY cleanup calls = terminate:%d close:%d, want 1 each", terminateCalls, closeCalls)
	}
	if _, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{}); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("Create() after Close error = %v, want %v", err, ErrTerminalServiceClosing)
	}
	if err := service.Close(); err != nil {
		t.Fatalf("repeated Close() error = %v", err)
	}
}

func waitForTerminalServiceClosing(t *testing.T, service *TerminalService) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		service.lifecycleMu.Lock()
		closing := service.closing
		service.lifecycleMu.Unlock()
		if closing {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("terminal service did not enter closing state")
		}
		time.Sleep(time.Millisecond)
	}
}

type recordingTerminalExecutionBackend struct {
	request     TerminalPTYStartRequest
	startCtx    context.Context
	lifetimeCtx context.Context
	result      TerminalPTYStartResult
	err         error
	start       func(context.Context, context.Context, TerminalPTYStartRequest) (TerminalPTYStartResult, error)
}

func (b *recordingTerminalExecutionBackend) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	b.startCtx = startCtx
	b.lifetimeCtx = lifetimeCtx
	b.request = request
	b.request.InitialInput = append([]byte(nil), request.InitialInput...)
	if b.start != nil {
		return b.start(startCtx, lifetimeCtx, request)
	}
	return b.result, b.err
}

type scriptedTerminalPTYResult struct {
	frame TerminalPTYFrame
	err   error
}

type scriptedTerminalPTY struct {
	frames chan scriptedTerminalPTYResult

	mu             sync.Mutex
	writes         [][]byte
	lastSize       TerminalPTYSize
	terminateCalls int
	closeCalls     int
	closeOnce      sync.Once
}

func newScriptedTerminalPTY() *scriptedTerminalPTY {
	return &scriptedTerminalPTY{frames: make(chan scriptedTerminalPTYResult, 16)}
}

func (p *scriptedTerminalPTY) Recv() (TerminalPTYFrame, error) {
	result, ok := <-p.frames
	if !ok {
		return TerminalPTYFrame{}, io.EOF
	}
	return result.frame, result.err
}

func (p *scriptedTerminalPTY) Write(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.writes = append(p.writes, append([]byte(nil), data...))
	return nil
}

func (p *scriptedTerminalPTY) Resize(ctx context.Context, size TerminalPTYSize) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lastSize = size
	return nil
}

func (p *scriptedTerminalPTY) Terminate(context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.terminateCalls++
	return nil
}

func (p *scriptedTerminalPTY) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.closeCalls++
		p.mu.Unlock()
		close(p.frames)
	})
	return nil
}

func mustTerminalServiceWithBackend(t *testing.T, backend TerminalExecutionBackend) *TerminalService {
	t.Helper()
	service, err := NewTerminalService(backend)
	if err != nil {
		t.Fatalf("NewTerminalService() error = %v", err)
	}
	return service
}

func waitForTerminalStatus(
	t *testing.T,
	service *TerminalService,
	workspaceID string,
	sessionID string,
	want TerminalStatus,
) TerminalSession {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		session, err := service.Get(context.Background(), workspaceID, sessionID)
		if err != nil {
			t.Fatalf("Get() error = %v", err)
		}
		if session.Status == want {
			return session
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal status = %q, want %q", session.Status, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func stringPointerForTerminalTest(value string) *string {
	return &value
}

func intPointerForTerminalTest(value int) *int {
	return &value
}
