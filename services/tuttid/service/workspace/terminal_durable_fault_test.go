package workspace

import (
	"context"
	"errors"
	"io"
	"sync"
	"testing"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func TestDurableTerminalRejectsOutputWithoutPositiveRunnerSequence(t *testing.T) {
	tests := []struct {
		name string
		seq  *int64
	}{
		{name: "missing", seq: nil},
		{name: "zero", seq: durableInt64Pointer(0)},
		{name: "negative", seq: durableInt64Pointer(-1)},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store := newDurableTerminalTestStore()
			pty := newDurableTerminalTestPTY()
			backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
			service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
			defer func() { _ = service.Close() }()

			created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
			if err != nil {
				t.Fatalf("Create() error = %v", err)
			}
			stream, err := service.AttachStream(
				context.Background(),
				"assignment-1",
				created.ID,
				AttachTerminalInput{},
			)
			if err != nil {
				t.Fatalf("AttachStream() error = %v", err)
			}
			defer stream.Close()
			assertDurableEventType(t, stream.Events, TerminalStreamEventMeta)
			assertDurableEventType(t, stream.Events, TerminalStreamEventState)

			pty.send(TerminalPTYFrame{Output: []byte("must-not-be-checkpointed"), Seq: test.seq})
			event := waitDurableTerminalEvent(t, stream.Events)
			if event.Type != TerminalStreamEventError || event.Status != TerminalStatusFailed ||
				event.Error == nil || *event.Error != ErrTerminalExecutionStreamLost.Error() {
				t.Fatalf("terminal failure event = %#v", event)
			}

			record := waitDurableRecordState(
				t,
				store,
				"assignment-1",
				created.ID,
				workspacebiz.TerminalRuntimeStateFailed,
			)
			if record.LastSeq != 0 {
				t.Fatalf("record LastSeq = %d, want 0", record.LastSeq)
			}
			if got := durableCheckpointCount(store); got != 0 {
				t.Fatalf("checkpoint calls = %d, want 0", got)
			}
			if chunks := durableOutputSnapshot(store, "assignment-1", created.ID); len(chunks) != 0 {
				t.Fatalf("persisted output = %#v, want none", chunks)
			}
			session, err := service.Get(context.Background(), "assignment-1", created.ID)
			if err != nil {
				t.Fatalf("Get() error = %v", err)
			}
			if session.Status != TerminalStatusFailed || session.LastError == nil ||
				*session.LastError != ErrTerminalExecutionStreamLost.Error() {
				t.Fatalf("failed session = %#v", session)
			}
			waitDurablePTYCalls(t, pty, 1, 1)
		})
	}
}

func TestDurableTerminalEndPersistenceFailureDoesNotPublishTerminalState(t *testing.T) {
	baseStore := newDurableTerminalTestStore()
	store := &durableTerminalEndFailureStore{
		durableTerminalTestStore: baseStore,
		err:                      errors.New("database unavailable: private detail"),
	}
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	stream, err := service.AttachStream(
		context.Background(),
		"assignment-1",
		created.ID,
		AttachTerminalInput{},
	)
	if err != nil {
		t.Fatalf("AttachStream() error = %v", err)
	}
	defer stream.Close()
	assertDurableEventType(t, stream.Events, TerminalStreamEventMeta)
	assertDurableEventType(t, stream.Events, TerminalStreamEventState)

	exitCode := 0
	pty.send(TerminalPTYFrame{Exit: &TerminalPTYExit{Code: &exitCode}})
	assertDurableStreamClosedWithoutEvent(t, stream.Events)
	waitDurablePTYCalls(t, pty, 1, 1)
	if got := store.endCallCount(); got != 2 {
		t.Fatalf("EndTerminalRuntime() calls = %d, want primary and fail-closed fallback", got)
	}
	record, ok := baseStore.record("assignment-1", created.ID)
	if !ok || record.State != workspacebiz.TerminalRuntimeStateActive || record.EndedAt != nil {
		t.Fatalf("durable record after end failures = %#v, present=%v, want unchanged active", record, ok)
	}
	if _, err := service.List(context.Background(), "assignment-1"); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("List() after persistence fault error = %v, want %v", err, ErrTerminalServiceClosing)
	}
	if _, err := service.Get(context.Background(), "assignment-1", created.ID); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("Get() after persistence fault error = %v, want %v", err, ErrTerminalServiceClosing)
	}
	startsBefore := len(backend.startRequestsSnapshot())
	if _, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{}); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("Create() after persistence fault error = %v, want %v", err, ErrTerminalServiceClosing)
	}
	if got := len(backend.startRequestsSnapshot()); got != startsBefore {
		t.Fatalf("StartPTY() calls after persistence fault = %d, want %d", got, startsBefore)
	}
	if _, err := service.List(context.Background(), "assignment-2"); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("foreign List() after persistence fault error = %v, want workspace not found", err)
	}
	if _, err := service.Create(context.Background(), "assignment-2", CreateTerminalInput{}); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("foreign Create() after persistence fault error = %v, want workspace not found", err)
	}
	assertForeignTerminalOperationsNotFound(t, service, created.ID)
	if got := len(backend.startRequestsSnapshot()); got != startsBefore {
		t.Fatalf("StartPTY() calls after foreign fault probes = %d, want %d", got, startsBefore)
	}
	waitDurablePTYCalls(t, pty, 1, 1)
}

func TestDurableTerminalCreateCleansPTYWhenPersistenceFaultWinsCommitRace(t *testing.T) {
	baseStore := newDurableTerminalTestStore()
	store := &durableTerminalCreateCommitRaceStore{durableTerminalTestStore: baseStore}
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()
	store.afterCreate = func() {
		service.ensureManager().sessionPersistenceFault(nil)
	}

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("Create() = (%#v, %v), want service closing", created, err)
	}
	waitDurablePTYCalls(t, pty, 1, 1)
	requests := backend.startRequestsSnapshot()
	if len(requests) != 1 {
		t.Fatalf("StartPTY() calls = %d, want 1", len(requests))
	}
	record, ok := baseStore.record("assignment-1", requests[0].SessionID)
	if !ok || record.State != workspacebiz.TerminalRuntimeStateExited || record.EndedAt == nil {
		t.Fatalf("durable record after lost manager commit = %#v, present=%v, want exited", record, ok)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 0 || stats.active != 0 || stats.starting != 0 {
		t.Fatalf("manager after lost create commit = %#v", stats)
	}
	if _, err := service.List(context.Background(), "assignment-1"); !errors.Is(err, ErrTerminalServiceClosing) {
		t.Fatalf("List() after lost create commit error = %v, want %v", err, ErrTerminalServiceClosing)
	}
}

func TestDurableTerminalCreateCommitsAfterCallerCancellationLosesOwnershipHandoff(t *testing.T) {
	baseStore := newDurableTerminalTestStore()
	store := &durableTerminalBlockingCreateStore{
		durableTerminalTestStore: baseStore,
		entered:                  make(chan struct{}),
		release:                  make(chan struct{}),
	}
	firstPTY := newDurableTerminalTestPTY()
	secondPTY := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{firstPTY, secondPTY}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()

	first, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("first Create() error = %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	type createResult struct {
		session TerminalSession
		err     error
	}
	resultCh := make(chan createResult, 1)
	go func() {
		session, createErr := service.Create(ctx, "assignment-1", CreateTerminalInput{})
		resultCh <- createResult{session: session, err: createErr}
	}()
	select {
	case <-store.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("second create did not reach durable commit")
	}
	cancel()
	close(store.release)

	var second TerminalSession
	select {
	case result := <-resultCh:
		if result.err != nil {
			t.Fatalf("second Create() error = %v", result.err)
		}
		second = result.session
	case <-time.After(2 * time.Second):
		t.Fatal("second Create() did not finish after releasing durable commit")
	}
	if second.ID == "" || second.ID == first.ID {
		t.Fatalf("second session = %#v", second)
	}
	sessions, err := service.List(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("List() after caller cancellation error = %v", err)
	}
	if len(sessions) != 2 {
		t.Fatalf("sessions after caller cancellation = %#v, want two committed sessions", sessions)
	}
	if firstTerminate, firstClose := firstPTY.callCounts(); firstTerminate != 0 || firstClose != 0 {
		t.Fatalf("first PTY cleanup = terminate:%d close:%d, want 0/0", firstTerminate, firstClose)
	}
	if secondTerminate, secondClose := secondPTY.callCounts(); secondTerminate != 0 || secondClose != 0 {
		t.Fatalf("second PTY cleanup = terminate:%d close:%d, want 0/0", secondTerminate, secondClose)
	}
}

func TestDurableTerminalRejectsForeignAssignmentBeforeExecution(t *testing.T) {
	store := newDurableTerminalTestStore()
	pty := newObservedDurableTerminalPTY()
	backend := &observedDurableTerminalBackend{pty: pty}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}

	if _, err := service.List(context.Background(), "assignment-2"); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("foreign List() error = %v, want workspace not found", err)
	}
	if _, err := service.Create(context.Background(), "assignment-2", CreateTerminalInput{}); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("foreign Create() error = %v, want workspace not found", err)
	}
	assertForeignTerminalOperationsNotFound(t, service, created.ID)

	startCalls, attachCalls := backend.callCounts()
	writeCalls, resizeCalls, terminateCalls, closeCalls := pty.callCounts()
	if startCalls != 1 || attachCalls != 0 {
		t.Fatalf("backend calls = start:%d attach:%d, want 1/0", startCalls, attachCalls)
	}
	if writeCalls != 0 || resizeCalls != 0 || terminateCalls != 0 || closeCalls != 0 {
		t.Fatalf(
			"PTY calls after foreign operations = write:%d resize:%d terminate:%d close:%d, want all zero",
			writeCalls,
			resizeCalls,
			terminateCalls,
			closeCalls,
		)
	}
}

func assertForeignTerminalOperationsNotFound(t *testing.T, service *TerminalService, terminalID string) {
	t.Helper()
	assertForeignTerminalNotFound(t, "Get", func() error {
		_, callErr := service.Get(context.Background(), "assignment-2", terminalID)
		return callErr
	})
	assertForeignTerminalNotFound(t, "Resize", func() error {
		_, callErr := service.Resize(context.Background(), "assignment-2", terminalID, ResizeTerminalInput{Cols: 120, Rows: 40})
		return callErr
	})
	assertForeignTerminalNotFound(t, "Terminate", func() error {
		_, callErr := service.Terminate(context.Background(), "assignment-2", terminalID)
		return callErr
	})
	assertForeignTerminalNotFound(t, "AttachStream", func() error {
		_, callErr := service.AttachStream(context.Background(), "assignment-2", terminalID, AttachTerminalInput{})
		return callErr
	})
	assertForeignTerminalNotFound(t, "Write", func() error {
		return service.Write(context.Background(), "assignment-2", terminalID, "secret")
	})
	assertForeignTerminalNotFound(t, "Snapshot", func() error {
		_, callErr := service.Snapshot(context.Background(), "assignment-2", terminalID)
		return callErr
	})
	assertForeignTerminalNotFound(t, "CloseGuard", func() error {
		_, callErr := service.CloseGuard(context.Background(), "assignment-2", terminalID)
		return callErr
	})
}

type durableTerminalEndFailureStore struct {
	*durableTerminalTestStore

	mu       sync.Mutex
	err      error
	endCalls int
}

func (s *durableTerminalEndFailureStore) EndTerminalRuntime(
	_ context.Context,
	_ workspacedata.TerminalRuntimeEnd,
) error {
	s.mu.Lock()
	s.endCalls++
	err := s.err
	s.mu.Unlock()
	return err
}

func (s *durableTerminalEndFailureStore) endCallCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.endCalls
}

type durableTerminalCreateCommitRaceStore struct {
	*durableTerminalTestStore
	afterCreate func()
}

type durableTerminalBlockingCreateStore struct {
	*durableTerminalTestStore

	mu      sync.Mutex
	calls   int
	entered chan struct{}
	release chan struct{}
}

func (s *durableTerminalBlockingCreateStore) CreateTerminalRuntime(
	ctx context.Context,
	record workspacebiz.TerminalRuntimeRecord,
) error {
	s.mu.Lock()
	s.calls++
	call := s.calls
	s.mu.Unlock()
	if call == 2 {
		close(s.entered)
		select {
		case <-s.release:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return s.durableTerminalTestStore.CreateTerminalRuntime(ctx, record)
}

func (s *durableTerminalCreateCommitRaceStore) CreateTerminalRuntime(
	ctx context.Context,
	record workspacebiz.TerminalRuntimeRecord,
) error {
	if err := s.durableTerminalTestStore.CreateTerminalRuntime(ctx, record); err != nil {
		return err
	}
	if s.afterCreate != nil {
		s.afterCreate()
	}
	return nil
}

type observedDurableTerminalBackend struct {
	mu sync.Mutex

	pty         TerminalPTY
	startCalls  int
	attachCalls int
}

func (b *observedDurableTerminalBackend) StartPTY(
	startCtx context.Context,
	_ context.Context,
	_ TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	if err := startCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	b.mu.Lock()
	b.startCalls++
	b.mu.Unlock()
	return TerminalPTYStartResult{
		PTY:         b.pty,
		PTYID:       "runner-pty-observed",
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}, nil
}

func (b *observedDurableTerminalBackend) AttachPTY(
	context.Context,
	context.Context,
	TerminalPTYAttachRequest,
) (TerminalPTY, error) {
	b.mu.Lock()
	b.attachCalls++
	b.mu.Unlock()
	return nil, errors.New("unexpected AttachPTY call")
}

func (b *observedDurableTerminalBackend) callCounts() (int, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.startCalls, b.attachCalls
}

type observedDurableTerminalPTY struct {
	frames chan durableTerminalPTYResult

	mu             sync.Mutex
	writeCalls     int
	resizeCalls    int
	terminateCalls int
	closeCalls     int
	closeOnce      sync.Once
}

func newObservedDurableTerminalPTY() *observedDurableTerminalPTY {
	return &observedDurableTerminalPTY{frames: make(chan durableTerminalPTYResult)}
}

func (p *observedDurableTerminalPTY) Recv() (TerminalPTYFrame, error) {
	result, ok := <-p.frames
	if !ok {
		return TerminalPTYFrame{}, io.EOF
	}
	return result.frame, result.err
}

func (p *observedDurableTerminalPTY) Write(context.Context, []byte) error {
	p.mu.Lock()
	p.writeCalls++
	p.mu.Unlock()
	return nil
}

func (p *observedDurableTerminalPTY) Resize(context.Context, TerminalPTYSize) error {
	p.mu.Lock()
	p.resizeCalls++
	p.mu.Unlock()
	return nil
}

func (p *observedDurableTerminalPTY) Terminate(context.Context) error {
	p.mu.Lock()
	p.terminateCalls++
	p.mu.Unlock()
	return nil
}

func (p *observedDurableTerminalPTY) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.closeCalls++
		p.mu.Unlock()
		close(p.frames)
	})
	return nil
}

func (p *observedDurableTerminalPTY) callCounts() (int, int, int, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.writeCalls, p.resizeCalls, p.terminateCalls, p.closeCalls
}

func assertForeignTerminalNotFound(t *testing.T, operation string, call func() error) {
	t.Helper()
	if err := call(); !errors.Is(err, ErrTerminalNotFound) {
		t.Fatalf("foreign %s() error = %v, want %v", operation, err, ErrTerminalNotFound)
	}
}

func assertDurableStreamClosedWithoutEvent(t *testing.T, events <-chan TerminalStreamEvent) {
	t.Helper()
	select {
	case event, ok := <-events:
		if ok {
			t.Fatalf("received unpersisted terminal event: %#v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for fail-closed terminal stream")
	}
}

func durableCheckpointCount(store *durableTerminalTestStore) int {
	store.mu.Lock()
	defer store.mu.Unlock()
	return len(store.checkpoints)
}

func durableOutputSnapshot(
	store *durableTerminalTestStore,
	workspaceID string,
	terminalID string,
) []workspacebiz.TerminalRuntimeOutputChunk {
	store.mu.Lock()
	defer store.mu.Unlock()
	return append(
		[]workspacebiz.TerminalRuntimeOutputChunk(nil),
		store.output[durableTerminalStoreKey(workspaceID, terminalID)]...,
	)
}

func waitDurableRecordState(
	t *testing.T,
	store *durableTerminalTestStore,
	workspaceID string,
	terminalID string,
	want workspacebiz.TerminalRuntimeState,
) workspacebiz.TerminalRuntimeRecord {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		record, ok := store.record(workspaceID, terminalID)
		if ok && record.State == want {
			return record
		}
		if time.Now().After(deadline) {
			t.Fatalf("durable terminal record = %#v, present=%v, want state %q", record, ok, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func waitDurablePTYCalls(t *testing.T, pty *durableTerminalTestPTY, wantTerminate int, wantClose int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		terminateCalls, closeCalls := pty.callCounts()
		if terminateCalls == wantTerminate && closeCalls == wantClose {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf(
				"PTY calls = terminate:%d close:%d, want %d/%d",
				terminateCalls,
				closeCalls,
				wantTerminate,
				wantClose,
			)
		}
		time.Sleep(time.Millisecond)
	}
}

func durableInt64Pointer(value int64) *int64 {
	return &value
}
