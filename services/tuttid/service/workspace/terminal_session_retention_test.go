package workspace

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestNewTerminalServiceWithLimitsValidatesConfiguration(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	for _, limits := range []TerminalServiceLimits{
		{MaxActiveSessions: 0, MaxRetainedEndedSessions: 1},
		{MaxActiveSessions: -1, MaxRetainedEndedSessions: 1},
		{MaxActiveSessions: 1, MaxRetainedEndedSessions: -1},
	} {
		service, err := NewTerminalServiceWithLimits(backend, limits)
		if service != nil || !errors.Is(err, ErrTerminalServiceLimitsInvalid) {
			t.Fatalf("NewTerminalServiceWithLimits(%#v) = (%#v, %v)", limits, service, err)
		}
	}

	service, err := NewTerminalServiceWithLimits(backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 0,
	})
	if err != nil {
		t.Fatalf("zero-retention limits error = %v", err)
	}
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	defaultService, err := NewTerminalService(backend)
	if err != nil {
		t.Fatalf("NewTerminalService() error = %v", err)
	}
	manager := defaultService.ensureManager()
	if manager.limits != defaultTerminalServiceLimits() {
		t.Fatalf("default limits = %#v, want %#v", manager.limits, defaultTerminalServiceLimits())
	}
	if err := defaultService.Close(); err != nil {
		t.Fatalf("default Close() error = %v", err)
	}
}

func TestTerminalServiceActiveLimitCountsInFlightStarts(t *testing.T) {
	t.Parallel()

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
				PTY:         newScriptedTerminalPTY(),
				CWD:         "/workspace",
				Title:       "capacity-shell",
				RuntimeKind: TerminalRuntimeKindVM,
			}, nil
		},
	}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 1,
	})
	defer func() { _ = service.Close() }()
	firstDone := make(chan error, 1)
	go func() {
		_, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
		firstDone <- err
	}()
	<-startEntered

	if _, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{}); !errors.Is(err, ErrTerminalActiveCapacityExhausted) {
		t.Fatalf("Create() during in-flight start error = %v, want %v", err, ErrTerminalActiveCapacityExhausted)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.starting != 1 || stats.active != 0 || stats.sessions != 0 {
		t.Fatalf("in-flight reservation stats = %#v", stats)
	}
	close(releaseStart)
	if err := <-firstDone; err != nil {
		t.Fatalf("first Create() error = %v", err)
	}
}

func TestTerminalServiceZeroRetentionRemovesEndedSession(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 0,
	})
	defer func() { _ = service.Close() }()
	created, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	ended, err := service.Terminate(context.Background(), "workspace-1", created.ID)
	if err != nil || ended.Status != TerminalStatusExited {
		t.Fatalf("Terminate() = %#v, %v", ended, err)
	}
	if _, err := service.Get(context.Background(), "workspace-1", created.ID); !errors.Is(err, ErrTerminalNotFound) {
		t.Fatalf("Get() after zero-retention terminate error = %v", err)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 0 || stats.active != 0 || stats.retained != 0 {
		t.Fatalf("zero-retention manager stats = %#v", stats)
	}
}

func TestTerminalServiceActiveLimitFailsBeforeBackendStart(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 1,
	})
	defer func() { _ = service.Close() }()

	first, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("first Create() error = %v", err)
	}
	if _, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{}); !errors.Is(err, ErrTerminalActiveCapacityExhausted) {
		t.Fatalf("second Create() error = %v, want %v", err, ErrTerminalActiveCapacityExhausted)
	}
	if starts := backend.startCount(); starts != 1 {
		t.Fatalf("backend starts = %d, want capacity rejection before second start", starts)
	}
	stored, err := service.Get(context.Background(), "workspace-1", first.ID)
	if err != nil || stored.Status != TerminalStatusRunning {
		t.Fatalf("running session was evicted: session=%#v error=%v", stored, err)
	}

	if _, err := service.Terminate(context.Background(), "workspace-1", first.ID); err != nil {
		t.Fatalf("Terminate() error = %v", err)
	}
	if _, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{}); err != nil {
		t.Fatalf("Create() after capacity release error = %v", err)
	}
	if starts := backend.startCount(); starts != 2 {
		t.Fatalf("backend starts after capacity release = %d, want 2", starts)
	}
}

func TestTerminalServiceEvictsEndedSessionsInCompletionOrder(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        3,
		MaxRetainedEndedSessions: 2,
	})
	defer func() { _ = service.Close() }()

	sessions := make([]TerminalSession, 3)
	for index := range sessions {
		created, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
		if err != nil {
			t.Fatalf("Create(%d) error = %v", index, err)
		}
		sessions[index] = created
	}
	evictedStream, err := service.AttachStream(
		context.Background(),
		"workspace-1",
		sessions[1].ID,
		AttachTerminalInput{},
	)
	if err != nil {
		t.Fatalf("AttachStream(oldest active) error = %v", err)
	}
	defer evictedStream.Close()
	if _, err := service.Terminate(context.Background(), "workspace-1", sessions[1].ID); err != nil {
		t.Fatalf("Terminate(second) error = %v", err)
	}
	if _, err := service.Terminate(context.Background(), "workspace-1", sessions[0].ID); err != nil {
		t.Fatalf("Terminate(first) error = %v", err)
	}
	zero := 0
	backend.ptyAt(t, 2).frames <- scriptedTerminalPTYResult{
		frame: TerminalPTYFrame{Exit: &TerminalPTYExit{Code: &zero}},
	}
	waitForTerminalStatus(t, service, "workspace-1", sessions[2].ID, TerminalStatusExited)
	streamClosed := make(chan struct{})
	go func() {
		for event := range evictedStream.Events {
			_ = event
		}
		close(streamClosed)
	}()
	select {
	case <-streamClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("evicted ended session did not close retained stream")
	}

	if _, err := service.Snapshot(context.Background(), "workspace-1", sessions[1].ID); !errors.Is(err, ErrTerminalNotFound) {
		t.Fatalf("oldest ended Snapshot() error = %v, want eviction", err)
	}
	for _, retained := range []TerminalSession{sessions[0], sessions[2]} {
		if _, err := service.Snapshot(context.Background(), "workspace-1", retained.ID); err != nil {
			t.Fatalf("retained Snapshot(%s) error = %v", retained.ID, err)
		}
		stream, err := service.AttachStream(context.Background(), "workspace-1", retained.ID, AttachTerminalInput{})
		if err != nil {
			t.Fatalf("retained AttachStream(%s) error = %v", retained.ID, err)
		}
		stream.Close()
	}

	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 2 || stats.active != 0 || stats.retained != 2 {
		t.Fatalf("manager stats = %#v, want exactly two retained ended sessions", stats)
	}
	if len(stats.endedOrder) != 2 || stats.endedOrder[0] != sessions[0].ID || stats.endedOrder[1] != sessions[2].ID {
		t.Fatalf("ended retention order = %#v, want first then third", stats.endedOrder)
	}
}

func TestTerminalServiceRetainedMapAndBuffersStayBounded(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 3,
	})
	defer func() { _ = service.Close() }()

	const sessionCount = 24
	runtimes := make([]*terminalRuntimeSession, 0, sessionCount)
	ids := make([]string, 0, sessionCount)
	for index := range sessionCount {
		created, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
		if err != nil {
			t.Fatalf("Create(%d) error = %v", index, err)
		}
		runtime, err := service.ensureManager().find("workspace-1", created.ID)
		if err != nil {
			t.Fatalf("find(%d) error = %v", index, err)
		}
		runtime.appendOutput("bounded-terminal-output")
		runtimes = append(runtimes, runtime)
		ids = append(ids, created.ID)
		if _, err := service.Terminate(context.Background(), "workspace-1", created.ID); err != nil {
			t.Fatalf("Terminate(%d) error = %v", index, err)
		}
		stats := terminalManagerStatsForTest(service)
		if stats.sessions > 3 || stats.active != 0 || stats.starting != 0 || stats.retained > 3 {
			t.Fatalf("manager exceeded bounds after iteration %d: %#v", index, stats)
		}
	}

	for index, runtime := range runtimes[:sessionCount-3] {
		runtime.mu.Lock()
		output := runtime.output
		chunks := len(runtime.outputChunks)
		pty := runtime.pty
		runtime.mu.Unlock()
		if output != "" || chunks != 0 || pty != nil {
			t.Fatalf("evicted runtime %d retained memory/resources: output=%d chunks=%d pty=%T", index, len(output), chunks, pty)
		}
		if _, err := service.Get(context.Background(), "workspace-1", ids[index]); !errors.Is(err, ErrTerminalNotFound) {
			t.Fatalf("Get(evicted %d) error = %v, want not found", index, err)
		}
	}
	for _, retainedID := range ids[sessionCount-3:] {
		snapshot, err := service.Snapshot(context.Background(), "workspace-1", retainedID)
		if err != nil || snapshot.Data != "bounded-terminal-output" {
			t.Fatalf("retained Snapshot(%s) = %#v, %v", retainedID, snapshot, err)
		}
	}
}

func TestTerminalServiceConcurrentTerminateAndCreateRespectsLimits(t *testing.T) {
	t.Parallel()

	backend := &boundedTerminalBackend{}
	service := mustTerminalServiceWithLimits(t, backend, TerminalServiceLimits{
		MaxActiveSessions:        1,
		MaxRetainedEndedSessions: 2,
	})
	defer func() { _ = service.Close() }()
	current, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("initial Create() error = %v", err)
	}

	for iteration := range 64 {
		start := make(chan struct{})
		terminateDone := make(chan error, 1)
		createDone := make(chan terminalCreateTestResult, 1)
		go func(sessionID string) {
			<-start
			_, terminateErr := service.Terminate(context.Background(), "workspace-1", sessionID)
			terminateDone <- terminateErr
		}(current.ID)
		go func() {
			<-start
			created, createErr := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
			createDone <- terminalCreateTestResult{session: created, err: createErr}
		}()
		close(start)
		if err := <-terminateDone; err != nil {
			t.Fatalf("Terminate(%d) error = %v", iteration, err)
		}
		created := <-createDone
		if errors.Is(created.err, ErrTerminalActiveCapacityExhausted) {
			created.session, created.err = service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
		}
		if created.err != nil {
			t.Fatalf("Create(%d) error = %v", iteration, created.err)
		}
		current = created.session
		stats := terminalManagerStatsForTest(service)
		if stats.active != 1 || stats.starting != 0 || stats.retained > 2 || stats.sessions > 3 {
			t.Fatalf("manager exceeded concurrent bounds at iteration %d: %#v", iteration, stats)
		}
	}
}

type terminalCreateTestResult struct {
	session TerminalSession
	err     error
}

type terminalManagerTestStats struct {
	sessions   int
	active     int
	starting   int
	retained   int
	endedOrder []string
}

func terminalManagerStatsForTest(service *TerminalService) terminalManagerTestStats {
	manager := service.ensureManager()
	manager.mu.Lock()
	defer manager.mu.Unlock()
	return terminalManagerTestStats{
		sessions:   len(manager.sessions),
		active:     manager.activeSessions,
		starting:   manager.startingSessions,
		retained:   len(manager.retainedEnded),
		endedOrder: append([]string(nil), manager.endedOrder...),
	}
}

type boundedTerminalBackend struct {
	mu     sync.Mutex
	ptys   []*scriptedTerminalPTY
	starts int
}

func (b *boundedTerminalBackend) StartPTY(
	startCtx context.Context,
	_ context.Context,
	_ TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	if err := startCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	pty := newScriptedTerminalPTY()
	b.mu.Lock()
	b.starts++
	b.ptys = append(b.ptys, pty)
	b.mu.Unlock()
	return TerminalPTYStartResult{
		PTY:         pty,
		CWD:         "/workspace",
		Title:       "bounded-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}, nil
}

func (b *boundedTerminalBackend) startCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.starts
}

func (b *boundedTerminalBackend) ptyAt(t *testing.T, index int) *scriptedTerminalPTY {
	t.Helper()
	b.mu.Lock()
	defer b.mu.Unlock()
	if index < 0 || index >= len(b.ptys) {
		t.Fatalf("PTY index %d outside %d starts", index, len(b.ptys))
	}
	return b.ptys[index]
}

func mustTerminalServiceWithLimits(
	t *testing.T,
	backend TerminalExecutionBackend,
	limits TerminalServiceLimits,
) *TerminalService {
	t.Helper()
	service, err := NewTerminalServiceWithLimits(backend, limits)
	if err != nil {
		t.Fatalf("NewTerminalServiceWithLimits() error = %v", err)
	}
	return service
}
