package workspace

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func TestDurableTerminalCreateCommitsStoreBeforeSessionVisibility(t *testing.T) {
	store := newDurableTerminalTestStore()
	store.createGate = make(chan struct{})
	store.createEntered = make(chan struct{}, 1)
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())

	result := make(chan durableTerminalCreateResult, 1)
	go func() {
		session, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
		result <- durableTerminalCreateResult{session: session, err: err}
	}()

	waitDurableSignal(t, store.createEntered, "durable create checkpoint")
	requests := backend.startRequestsSnapshot()
	if len(requests) != 1 {
		t.Fatalf("StartPTY() calls = %d, want 1", len(requests))
	}
	if _, err := service.Get(context.Background(), "assignment-1", requests[0].SessionID); !errors.Is(err, ErrTerminalNotFound) {
		t.Fatalf("Get() before durable create commit error = %v, want %v", err, ErrTerminalNotFound)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 0 || stats.active != 0 || stats.starting != 1 {
		t.Fatalf("manager before durable create commit = %#v", stats)
	}
	assertDurableCreateStillBlocked(t, result)

	close(store.createGate)
	created := waitDurableCreateResult(t, result)
	if created.err != nil {
		t.Fatalf("Create() error = %v", created.err)
	}
	if created.session.ID != requests[0].SessionID {
		t.Fatalf("Create() session ID = %q, want %q", created.session.ID, requests[0].SessionID)
	}
	if _, ok := store.record("assignment-1", created.session.ID); !ok {
		t.Fatal("Create() returned before durable record existed")
	}
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
}

func TestDurableTerminalCreatePersistenceFailureTerminatesUncommittedPTY(t *testing.T) {
	store := newDurableTerminalTestStore()
	store.createErr = errors.New("database unavailable: secret detail")
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if !errors.Is(err, ErrTerminalRuntimePersistenceFailed) {
		t.Fatalf("Create() = (%#v, %v), want persistence failure", created, err)
	}
	if strings.Contains(err.Error(), "secret detail") {
		t.Fatalf("Create() exposed private store detail: %v", err)
	}
	terminateCalls, closeCalls := pty.callCounts()
	if terminateCalls != 1 || closeCalls != 1 {
		t.Fatalf("uncommitted PTY calls = terminate:%d close:%d, want 1/1", terminateCalls, closeCalls)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 0 || stats.active != 0 || stats.starting != 0 {
		t.Fatalf("manager after durable create failure = %#v", stats)
	}
	if len(store.recordsSnapshot()) != 0 {
		t.Fatalf("durable records after failed create = %#v", store.recordsSnapshot())
	}
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
}

func TestDurableTerminalCreateRejectsInvalidPTYIDAndTerminatesUncommittedPTY(t *testing.T) {
	store := newDurableTerminalTestStore()
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{
		startPTYs:   []*durableTerminalTestPTY{pty},
		startPTYIDs: []string{"runner-private-detail\n"},
	}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if !errors.Is(err, ErrTerminalExecutionResultInvalid) {
		t.Fatalf("Create() = (%#v, %v), want invalid execution result", created, err)
	}
	if strings.Contains(err.Error(), "runner-private-detail") {
		t.Fatalf("Create() exposed private runner PTY detail: %v", err)
	}
	terminateCalls, closeCalls := pty.callCounts()
	if terminateCalls != 1 || closeCalls != 1 {
		t.Fatalf("invalid-result PTY calls = terminate:%d close:%d, want 1/1", terminateCalls, closeCalls)
	}
	stats := terminalManagerStatsForTest(service)
	if stats.sessions != 0 || stats.active != 0 || stats.starting != 0 {
		t.Fatalf("manager after invalid durable result = %#v", stats)
	}
	if len(store.recordsSnapshot()) != 0 {
		t.Fatalf("durable records after invalid result = %#v", store.recordsSnapshot())
	}
	if err := service.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
}

func TestDurableTerminalCheckpointsBeforeGapAndOutputBroadcast(t *testing.T) {
	store := newDurableTerminalTestStore()
	pty := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()

	created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	stream, err := service.AttachStream(context.Background(), "assignment-1", created.ID, AttachTerminalInput{})
	if err != nil {
		t.Fatalf("AttachStream() error = %v", err)
	}
	defer stream.Close()
	assertDurableEventType(t, stream.Events, TerminalStreamEventMeta)
	assertDurableEventType(t, stream.Events, TerminalStreamEventState)

	outputGate := make(chan struct{})
	outputEntered := make(chan struct{}, 1)
	store.setCheckpointGate(outputGate, outputEntered)
	seqThree := int64(3)
	pty.send(TerminalPTYFrame{Output: []byte("three"), Seq: &seqThree})
	waitDurableSignal(t, outputEntered, "output checkpoint")
	outputCheckpoint := store.lastCheckpoint(t)
	if outputCheckpoint.ExpectedLastSeq != 0 || outputCheckpoint.LastSeq != 3 ||
		outputCheckpoint.Output == nil || outputCheckpoint.Output.Seq != 3 || outputCheckpoint.Output.Data != "three" {
		t.Fatalf("output checkpoint = %#v, want CAS 0->3 with output", outputCheckpoint)
	}
	assertNoDurableTerminalEvent(t, stream.Events, "output before checkpoint commit")
	close(outputGate)
	assertDurableGapEvent(t, stream.Events, 1, 2)
	outputEvent := waitDurableTerminalEvent(t, stream.Events)
	if outputEvent.Type != TerminalStreamEventOutput || outputEvent.Seq == nil || *outputEvent.Seq != 3 || outputEvent.Data != "three" {
		t.Fatalf("output event = %#v, want seq=3 data=three", outputEvent)
	}

	gapGate := make(chan struct{})
	gapEntered := make(chan struct{}, 1)
	store.setCheckpointGate(gapGate, gapEntered)
	gapEnd := int64(7)
	pty.send(TerminalPTYFrame{GapEnd: &gapEnd})
	waitDurableSignal(t, gapEntered, "gap checkpoint")
	gapCheckpoint := store.lastCheckpoint(t)
	if gapCheckpoint.ExpectedLastSeq != 3 || gapCheckpoint.LastSeq != 7 || gapCheckpoint.Output != nil {
		t.Fatalf("gap checkpoint = %#v, want CAS 3->7 without output", gapCheckpoint)
	}
	assertNoDurableTerminalEvent(t, stream.Events, "gap before checkpoint commit")
	close(gapGate)
	assertDurableGapEvent(t, stream.Events, 4, 7)
}

func TestDurableTerminalCloseDetachesWithoutTerminatingAndLocalCloseTerminates(t *testing.T) {
	t.Run("durable", func(t *testing.T) {
		store := newDurableTerminalTestStore()
		pty := newDurableTerminalTestPTY()
		backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
		service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
		created, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
		if err != nil {
			t.Fatalf("Create() error = %v", err)
		}
		if err := service.Close(); err != nil {
			t.Fatalf("Close() error = %v", err)
		}
		terminateCalls, closeCalls := pty.callCounts()
		if terminateCalls != 0 || closeCalls != 1 {
			t.Fatalf("durable Close() PTY calls = terminate:%d close:%d, want 0/1", terminateCalls, closeCalls)
		}
		record, ok := store.record("assignment-1", created.ID)
		if !ok || record.State != workspacebiz.TerminalRuntimeStateActive {
			t.Fatalf("durable Close() record = %#v, present=%v, want active", record, ok)
		}
	})

	t.Run("local construction", func(t *testing.T) {
		pty := newDurableTerminalTestPTY()
		backend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{pty}}
		service, err := NewTerminalService(backend)
		if err != nil {
			t.Fatalf("NewTerminalService() error = %v", err)
		}
		if _, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{}); err != nil {
			t.Fatalf("Create() error = %v", err)
		}
		if err := service.Close(); err != nil {
			t.Fatalf("Close() error = %v", err)
		}
		terminateCalls, closeCalls := pty.callCounts()
		if terminateCalls != 1 || closeCalls != 1 {
			t.Fatalf("Local Close() PTY calls = terminate:%d close:%d, want 1/1", terminateCalls, closeCalls)
		}
	})
}

func TestDurableTerminalRecoveryAttachesActiveSessionAtPersistedCursor(t *testing.T) {
	store := newDurableTerminalTestStore()
	firstPTY := newDurableTerminalTestPTY()
	firstBackend := &durableTerminalTestBackend{startPTYs: []*durableTerminalTestPTY{firstPTY}}
	firstService := mustDurableTerminalService(t, firstBackend, store, defaultTerminalServiceLimits())
	created, err := firstService.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("first Create() error = %v", err)
	}
	seqFour := int64(4)
	firstPTY.send(TerminalPTYFrame{Output: []byte("persisted"), Seq: &seqFour})
	waitDurableLastSeq(t, store, "assignment-1", created.ID, 4)
	if err := firstService.Close(); err != nil {
		t.Fatalf("first Close() error = %v", err)
	}

	attachedPTY := newDurableTerminalTestPTY()
	secondBackend := &durableTerminalTestBackend{
		attachResults: []durableTerminalAttachResult{{pty: attachedPTY}},
	}
	secondService := mustDurableTerminalService(t, secondBackend, store, defaultTerminalServiceLimits())
	defer func() { _ = secondService.Close() }()
	if starts := secondBackend.startRequestsSnapshot(); len(starts) != 0 {
		t.Fatalf("recovery StartPTY() calls = %#v, want none", starts)
	}
	attaches := secondBackend.attachRequestsSnapshot()
	if len(attaches) != 1 || attaches[0].SessionID != created.ID || attaches[0].PTYID != "runner-pty-1" ||
		attaches[0].AfterSeq == nil || *attaches[0].AfterSeq != 4 {
		t.Fatalf("recovery AttachPTY() requests = %#v", attaches)
	}
	recovered, err := secondService.Get(context.Background(), "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("recovered Get() error = %v", err)
	}
	if recovered.ID != created.ID || recovered.Status != TerminalStatusDetached {
		t.Fatalf("recovered session = %#v, want same ID and detached", recovered)
	}
	snapshot, err := secondService.Snapshot(context.Background(), "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("recovered Snapshot() error = %v", err)
	}
	if snapshot.Data != "persisted" || snapshot.ToSeq == nil || *snapshot.ToSeq != 4 {
		t.Fatalf("recovered snapshot = %#v", snapshot)
	}
	afterZero := int64(0)
	stream, err := secondService.AttachStream(context.Background(), "assignment-1", created.ID, AttachTerminalInput{AfterSeq: &afterZero})
	if err != nil {
		t.Fatalf("recovered AttachStream() error = %v", err)
	}
	defer stream.Close()
	assertDurableGapEvent(t, stream.Events, 1, 3)
	output := waitDurableTerminalEvent(t, stream.Events)
	if output.Type != TerminalStreamEventOutput || output.Seq == nil || *output.Seq != 4 || output.Data != "persisted" {
		t.Fatalf("recovered output = %#v", output)
	}
}

func TestDurableTerminalRecoveryRestoresEndedSessionWithoutAttach(t *testing.T) {
	store := newDurableTerminalTestStore()
	createdAt := time.Now().UTC().Add(-time.Minute)
	endedAt := createdAt.Add(time.Second)
	record := durableTerminalRecord("11111111-1111-4111-8111-111111111111", "assignment-1", createdAt)
	record.State = workspacebiz.TerminalRuntimeStateExited
	record.LastSeq = 1
	record.UpdatedAt = endedAt
	record.EndedAt = &endedAt
	store.preload(record, []workspacebiz.TerminalRuntimeOutputChunk{{
		WorkspaceID: "assignment-1",
		TerminalID:  record.TerminalID,
		Seq:         1,
		Data:        "done",
	}})
	backend := &durableTerminalTestBackend{}
	service := mustDurableTerminalService(t, backend, store, defaultTerminalServiceLimits())
	defer func() { _ = service.Close() }()

	if attaches := backend.attachRequestsSnapshot(); len(attaches) != 0 {
		t.Fatalf("ended recovery AttachPTY() calls = %#v, want none", attaches)
	}
	recovered, err := service.Get(context.Background(), "assignment-1", record.TerminalID)
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	if recovered.Status != TerminalStatusExited || recovered.EndedAt == nil || !recovered.EndedAt.Equal(endedAt) {
		t.Fatalf("ended recovered session = %#v", recovered)
	}
	afterZero := int64(0)
	stream, err := service.AttachStream(context.Background(), "assignment-1", record.TerminalID, AttachTerminalInput{AfterSeq: &afterZero})
	if err != nil {
		t.Fatalf("AttachStream() error = %v", err)
	}
	events := make([]TerminalStreamEvent, 0, 4)
	for event := range stream.Events {
		events = append(events, event)
	}
	if len(events) != 4 || events[0].Type != TerminalStreamEventOutput || events[3].Type != TerminalStreamEventExit ||
		events[3].Status != TerminalStatusExited {
		t.Fatalf("ended replay events = %#v", events)
	}
}

func TestDurableTerminalRecoveryRejectsForeignOrCorruptRowsBeforeAttach(t *testing.T) {
	now := time.Now().UTC()
	tests := []struct {
		name   string
		record workspacebiz.TerminalRuntimeRecord
	}{
		{
			name:   "foreign workspace",
			record: durableTerminalRecord("22222222-2222-4222-8222-222222222222", "assignment-2", now),
		},
		{
			name: "missing runner PTY id",
			record: func() workspacebiz.TerminalRuntimeRecord {
				record := durableTerminalRecord("33333333-3333-4333-8333-333333333333", "assignment-1", now)
				record.RunnerPTYID = ""
				return record
			}(),
		},
		{
			name: "sequence above JavaScript safe integer maximum",
			record: func() workspacebiz.TerminalRuntimeRecord {
				record := durableTerminalRecord("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "assignment-1", now)
				record.LastSeq = maxTerminalSequence + 1
				return record
			}(),
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store := newDurableTerminalTestStore()
			store.preload(test.record, nil)
			backend := &durableTerminalTestBackend{attachResults: []durableTerminalAttachResult{{pty: newDurableTerminalTestPTY()}}}
			service, err := NewDurableTerminalService(context.Background(), backend, store, "assignment-1")
			if service != nil || !errors.Is(err, ErrTerminalRuntimeRecoveryDataInvalid) {
				t.Fatalf("NewDurableTerminalService() = (%T, %v), want nil invalid data", service, err)
			}
			if attaches := backend.attachRequestsSnapshot(); len(attaches) != 0 {
				t.Fatalf("invalid recovery AttachPTY() calls = %#v, want none", attaches)
			}
		})
	}
}

func TestDurableTerminalRecoveryRejectsOutputSequenceAboveSafeIntegerMaximumBeforeAttach(t *testing.T) {
	store := newDurableTerminalTestStore()
	now := time.Now().UTC()
	record := durableTerminalRecord("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "assignment-1", now)
	record.LastSeq = maxTerminalSequence
	store.preload(record, []workspacebiz.TerminalRuntimeOutputChunk{{
		WorkspaceID: record.WorkspaceID,
		TerminalID:  record.TerminalID,
		Seq:         maxTerminalSequence + 1,
		Data:        "unsafe",
	}})
	backend := &durableTerminalTestBackend{
		attachResults: []durableTerminalAttachResult{{pty: newDurableTerminalTestPTY()}},
	}

	service, err := NewDurableTerminalService(context.Background(), backend, store, "assignment-1")
	if service != nil || !errors.Is(err, ErrTerminalRuntimeRecoveryDataInvalid) {
		t.Fatalf("NewDurableTerminalService() = (%T, %v), want nil invalid data", service, err)
	}
	if attaches := backend.attachRequestsSnapshot(); len(attaches) != 0 {
		t.Fatalf("invalid recovery AttachPTY() calls = %#v, want none", attaches)
	}
}

func TestDurableTerminalRecoveryAttachFailureClosesPriorAttachmentsWithoutTerminate(t *testing.T) {
	store := newDurableTerminalTestStore()
	now := time.Now().UTC()
	store.preload(durableTerminalRecord("44444444-4444-4444-8444-444444444444", "assignment-1", now), nil)
	store.preload(durableTerminalRecord("55555555-5555-4555-8555-555555555555", "assignment-1", now.Add(time.Second)), nil)
	firstPTY := newDurableTerminalTestPTY()
	backend := &durableTerminalTestBackend{attachResults: []durableTerminalAttachResult{
		{pty: firstPTY},
		{err: errors.New("runner unavailable: private detail")},
	}}

	service, err := NewDurableTerminalService(context.Background(), backend, store, "assignment-1")
	if service != nil || !errors.Is(err, ErrTerminalRuntimeRecoveryAttachFailed) {
		t.Fatalf("NewDurableTerminalService() = (%T, %v), want nil attach failure", service, err)
	}
	if strings.Contains(err.Error(), "private detail") {
		t.Fatalf("NewDurableTerminalService() exposed private runner detail: %v", err)
	}
	if attaches := backend.attachRequestsSnapshot(); len(attaches) != 2 {
		t.Fatalf("AttachPTY() calls = %#v, want 2", attaches)
	}
	terminateCalls, closeCalls := firstPTY.callCounts()
	if terminateCalls != 0 || closeCalls != 1 {
		t.Fatalf("prior attachment cleanup = terminate:%d close:%d, want 0/1", terminateCalls, closeCalls)
	}
	for _, record := range store.recordsSnapshot() {
		if record.State != workspacebiz.TerminalRuntimeStateActive {
			t.Fatalf("attach failure changed durable record = %#v", record)
		}
	}
}

func TestDurableTerminalRecoveryDeletesEndedRecordsBeyondRetention(t *testing.T) {
	store := newDurableTerminalTestStore()
	base := time.Now().UTC().Add(-time.Hour)
	ids := []string{
		"66666666-6666-4666-8666-666666666666",
		"77777777-7777-4777-8777-777777777777",
		"88888888-8888-4888-8888-888888888888",
	}
	for index, id := range ids {
		createdAt := base.Add(time.Duration(index) * time.Minute)
		endedAt := createdAt.Add(time.Second)
		record := durableTerminalRecord(id, "assignment-1", createdAt)
		record.State = workspacebiz.TerminalRuntimeStateExited
		record.UpdatedAt = endedAt
		record.EndedAt = &endedAt
		store.preload(record, nil)
	}
	backend := &durableTerminalTestBackend{}
	service := mustDurableTerminalService(t, backend, store, TerminalServiceLimits{
		MaxActiveSessions:        2,
		MaxRetainedEndedSessions: 1,
	})
	defer func() { _ = service.Close() }()

	if got, want := store.deletedSnapshot(), ids[:2]; !reflect.DeepEqual(got, want) {
		t.Fatalf("retention deletes = %#v, want %#v", got, want)
	}
	sessions, err := service.List(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(sessions) != 1 || sessions[0].ID != ids[2] {
		t.Fatalf("retained sessions = %#v, want newest only", sessions)
	}
	if attaches := backend.attachRequestsSnapshot(); len(attaches) != 0 {
		t.Fatalf("ended retention AttachPTY() calls = %#v, want none", attaches)
	}
}

type durableTerminalCreateResult struct {
	session TerminalSession
	err     error
}

type durableTerminalAttachResult struct {
	pty TerminalPTY
	err error
}

type durableTerminalTestBackend struct {
	mu             sync.Mutex
	startPTYs      []*durableTerminalTestPTY
	startPTYIDs    []string
	startRequests  []TerminalPTYStartRequest
	attachResults  []durableTerminalAttachResult
	attachRequests []TerminalPTYAttachRequest
}

func (b *durableTerminalTestBackend) StartPTY(
	startCtx context.Context,
	_ context.Context,
	request TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	if err := startCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	request.InitialInput = append([]byte(nil), request.InitialInput...)
	b.startRequests = append(b.startRequests, request)
	index := len(b.startRequests) - 1
	if index >= len(b.startPTYs) || b.startPTYs[index] == nil {
		return TerminalPTYStartResult{}, errors.New("unexpected StartPTY call")
	}
	ptyID := "runner-pty-" + strconv.Itoa(index+1)
	if index < len(b.startPTYIDs) {
		ptyID = b.startPTYIDs[index]
	}
	return TerminalPTYStartResult{
		PTY:         b.startPTYs[index],
		PTYID:       ptyID,
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}, nil
}

func (b *durableTerminalTestBackend) AttachPTY(
	startCtx context.Context,
	_ context.Context,
	request TerminalPTYAttachRequest,
) (TerminalPTY, error) {
	if err := startCtx.Err(); err != nil {
		return nil, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	request.AfterSeq = cloneInt64PointerForDurableTest(request.AfterSeq)
	b.attachRequests = append(b.attachRequests, request)
	index := len(b.attachRequests) - 1
	if index >= len(b.attachResults) {
		return nil, errors.New("unexpected AttachPTY call")
	}
	return b.attachResults[index].pty, b.attachResults[index].err
}

func (b *durableTerminalTestBackend) startRequestsSnapshot() []TerminalPTYStartRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]TerminalPTYStartRequest(nil), b.startRequests...)
}

func (b *durableTerminalTestBackend) attachRequestsSnapshot() []TerminalPTYAttachRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	result := make([]TerminalPTYAttachRequest, len(b.attachRequests))
	for index, request := range b.attachRequests {
		result[index] = request
		result[index].AfterSeq = cloneInt64PointerForDurableTest(request.AfterSeq)
	}
	return result
}

type durableTerminalPTYResult struct {
	frame TerminalPTYFrame
	err   error
}

type durableTerminalTestPTY struct {
	frames chan durableTerminalPTYResult

	mu             sync.Mutex
	terminateCalls int
	closeCalls     int
	closeOnce      sync.Once
}

func newDurableTerminalTestPTY() *durableTerminalTestPTY {
	return &durableTerminalTestPTY{frames: make(chan durableTerminalPTYResult, 8)}
}

func (p *durableTerminalTestPTY) Recv() (TerminalPTYFrame, error) {
	result, ok := <-p.frames
	if !ok {
		return TerminalPTYFrame{}, io.EOF
	}
	return result.frame, result.err
}

func (*durableTerminalTestPTY) Write(context.Context, []byte) error { return nil }

func (*durableTerminalTestPTY) Resize(context.Context, TerminalPTYSize) error { return nil }

func (p *durableTerminalTestPTY) Terminate(context.Context) error {
	p.mu.Lock()
	p.terminateCalls++
	p.mu.Unlock()
	return nil
}

func (p *durableTerminalTestPTY) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.closeCalls++
		p.mu.Unlock()
		close(p.frames)
	})
	return nil
}

func (p *durableTerminalTestPTY) send(frame TerminalPTYFrame) {
	p.frames <- durableTerminalPTYResult{frame: frame}
}

func (p *durableTerminalTestPTY) callCounts() (int, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.terminateCalls, p.closeCalls
}

type durableTerminalTestStore struct {
	mu sync.Mutex

	records     map[string]workspacebiz.TerminalRuntimeRecord
	recordOrder []string
	output      map[string][]workspacebiz.TerminalRuntimeOutputChunk
	checkpoints []workspacedata.TerminalRuntimeCheckpoint
	deleted     []string

	createErr     error
	createGate    chan struct{}
	createEntered chan struct{}

	checkpointGate    <-chan struct{}
	checkpointEntered chan struct{}
}

func (s *durableTerminalTestStore) ValidateTerminalRuntimeWorkspace(
	ctx context.Context,
	workspaceID string,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, record := range s.records {
		if record.WorkspaceID != workspaceID {
			return workspacedata.ErrTerminalRuntimeWorkspaceConflict
		}
	}
	return nil
}

func newDurableTerminalTestStore() *durableTerminalTestStore {
	return &durableTerminalTestStore{
		records: make(map[string]workspacebiz.TerminalRuntimeRecord),
		output:  make(map[string][]workspacebiz.TerminalRuntimeOutputChunk),
	}
}

func (s *durableTerminalTestStore) CreateTerminalRuntime(ctx context.Context, record workspacebiz.TerminalRuntimeRecord) error {
	s.mu.Lock()
	gate := s.createGate
	entered := s.createEntered
	createErr := s.createErr
	s.mu.Unlock()
	signalDurableTestChannel(entered)
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if createErr != nil {
		return createErr
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(record.WorkspaceID, record.TerminalID)
	s.records[key] = cloneDurableTerminalRecord(record)
	s.recordOrder = append(s.recordOrder, key)
	return nil
}

func (s *durableTerminalTestStore) ListTerminalRuntimes(ctx context.Context, _ string) ([]workspacebiz.TerminalRuntimeRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]workspacebiz.TerminalRuntimeRecord, 0, len(s.recordOrder))
	for _, key := range s.recordOrder {
		if record, ok := s.records[key]; ok {
			result = append(result, cloneDurableTerminalRecord(record))
		}
	}
	return result, nil
}

func (s *durableTerminalTestStore) ListTerminalRuntimeOutput(ctx context.Context, workspaceID string, terminalID string) ([]workspacebiz.TerminalRuntimeOutputChunk, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]workspacebiz.TerminalRuntimeOutputChunk(nil), s.output[durableTerminalStoreKey(workspaceID, terminalID)]...), nil
}

func (s *durableTerminalTestStore) CheckpointTerminalRuntime(ctx context.Context, checkpoint workspacedata.TerminalRuntimeCheckpoint) error {
	s.mu.Lock()
	checkpoint.Output = cloneDurableTerminalOutputPointer(checkpoint.Output)
	s.checkpoints = append(s.checkpoints, checkpoint)
	gate := s.checkpointGate
	entered := s.checkpointEntered
	s.mu.Unlock()
	signalDurableTestChannel(entered)
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(checkpoint.WorkspaceID, checkpoint.TerminalID)
	record, ok := s.records[key]
	if !ok || record.State != workspacebiz.TerminalRuntimeStateActive || record.LastSeq != checkpoint.ExpectedLastSeq {
		return workspacedata.ErrTerminalRuntimeCheckpointConflict
	}
	record.LastSeq = checkpoint.LastSeq
	record.UpdatedAt = checkpoint.UpdatedAt
	s.records[key] = record
	if checkpoint.Output != nil {
		s.output[key] = append(s.output[key], *cloneDurableTerminalOutputPointer(checkpoint.Output))
	}
	return nil
}

func (s *durableTerminalTestStore) ResizeTerminalRuntime(_ context.Context, resize workspacedata.TerminalRuntimeResize) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(resize.WorkspaceID, resize.TerminalID)
	record, ok := s.records[key]
	if !ok {
		return workspacedata.ErrTerminalRuntimeNotFound
	}
	record.Cols = resize.Cols
	record.Rows = resize.Rows
	record.UpdatedAt = resize.UpdatedAt
	s.records[key] = record
	return nil
}

func (s *durableTerminalTestStore) EndTerminalRuntime(_ context.Context, end workspacedata.TerminalRuntimeEnd) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(end.WorkspaceID, end.TerminalID)
	record, ok := s.records[key]
	if !ok || record.LastSeq != end.ExpectedLastSeq {
		return workspacedata.ErrTerminalRuntimeStateConflict
	}
	record.State = end.State
	record.EndedAt = cloneTimePointer(&end.EndedAt)
	record.UpdatedAt = end.EndedAt
	record.LastError = cloneStringPointer(end.LastError)
	record.ExitCode = cloneIntPointer(end.ExitCode)
	record.ExitSignal = cloneStringPointer(end.ExitSignal)
	s.records[key] = record
	return nil
}

func (s *durableTerminalTestStore) DeleteTerminalRuntime(_ context.Context, workspaceID string, terminalID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(workspaceID, terminalID)
	if _, ok := s.records[key]; !ok {
		return workspacedata.ErrTerminalRuntimeNotFound
	}
	delete(s.records, key)
	delete(s.output, key)
	s.deleted = append(s.deleted, terminalID)
	return nil
}

func (s *durableTerminalTestStore) setCheckpointGate(gate <-chan struct{}, entered chan struct{}) {
	s.mu.Lock()
	s.checkpointGate = gate
	s.checkpointEntered = entered
	s.mu.Unlock()
}

func (s *durableTerminalTestStore) lastCheckpoint(t *testing.T) workspacedata.TerminalRuntimeCheckpoint {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.checkpoints) == 0 {
		t.Fatal("no terminal checkpoint recorded")
	}
	checkpoint := s.checkpoints[len(s.checkpoints)-1]
	checkpoint.Output = cloneDurableTerminalOutputPointer(checkpoint.Output)
	return checkpoint
}

func (s *durableTerminalTestStore) preload(record workspacebiz.TerminalRuntimeRecord, output []workspacebiz.TerminalRuntimeOutputChunk) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := durableTerminalStoreKey(record.WorkspaceID, record.TerminalID)
	s.records[key] = cloneDurableTerminalRecord(record)
	s.recordOrder = append(s.recordOrder, key)
	s.output[key] = append([]workspacebiz.TerminalRuntimeOutputChunk(nil), output...)
}

func (s *durableTerminalTestStore) record(workspaceID string, terminalID string) (workspacebiz.TerminalRuntimeRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.records[durableTerminalStoreKey(workspaceID, terminalID)]
	return cloneDurableTerminalRecord(record), ok
}

func (s *durableTerminalTestStore) recordsSnapshot() []workspacebiz.TerminalRuntimeRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]workspacebiz.TerminalRuntimeRecord, 0, len(s.records))
	for _, key := range s.recordOrder {
		if record, ok := s.records[key]; ok {
			result = append(result, cloneDurableTerminalRecord(record))
		}
	}
	return result
}

func (s *durableTerminalTestStore) deletedSnapshot() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.deleted...)
}

func mustDurableTerminalService(
	t *testing.T,
	backend DurableTerminalExecutionBackend,
	store workspacedata.TerminalRuntimeStore,
	limits TerminalServiceLimits,
) *TerminalService {
	t.Helper()
	service, err := NewDurableTerminalServiceWithLimits(context.Background(), backend, store, "assignment-1", limits)
	if err != nil {
		t.Fatalf("NewDurableTerminalServiceWithLimits() error = %v", err)
	}
	return service
}

func durableTerminalRecord(id string, workspaceID string, createdAt time.Time) workspacebiz.TerminalRuntimeRecord {
	return workspacebiz.TerminalRuntimeRecord{
		WorkspaceID: workspaceID,
		TerminalID:  id,
		RunnerPTYID: "runner-pty-1",
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: string(TerminalRuntimeKindVM),
		State:       workspacebiz.TerminalRuntimeStateActive,
		Cols:        80,
		Rows:        24,
		CreatedAt:   createdAt,
		UpdatedAt:   createdAt,
	}
}

func waitDurableLastSeq(t *testing.T, store *durableTerminalTestStore, workspaceID string, terminalID string, want int64) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		record, ok := store.record(workspaceID, terminalID)
		if ok && record.LastSeq == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("durable terminal last seq = %d, want %d", record.LastSeq, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func waitDurableSignal(t *testing.T, signal <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func waitDurableCreateResult(t *testing.T, result <-chan durableTerminalCreateResult) durableTerminalCreateResult {
	t.Helper()
	select {
	case value := <-result:
		return value
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for durable terminal create")
		return durableTerminalCreateResult{}
	}
}

func assertDurableCreateStillBlocked(t *testing.T, result <-chan durableTerminalCreateResult) {
	t.Helper()
	select {
	case value := <-result:
		t.Fatalf("Create() returned before durable commit: %#v", value)
	case <-time.After(25 * time.Millisecond):
	}
}

func waitDurableTerminalEvent(t *testing.T, events <-chan TerminalStreamEvent) TerminalStreamEvent {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for terminal event")
		return TerminalStreamEvent{}
	}
}

func assertDurableEventType(t *testing.T, events <-chan TerminalStreamEvent, want TerminalStreamEventType) {
	t.Helper()
	if event := waitDurableTerminalEvent(t, events); event.Type != want {
		t.Fatalf("terminal event = %#v, want type %q", event, want)
	}
}

func assertDurableGapEvent(t *testing.T, events <-chan TerminalStreamEvent, from int64, to int64) {
	t.Helper()
	event := waitDurableTerminalEvent(t, events)
	if event.Type != TerminalStreamEventGap || event.FromSeq == nil || *event.FromSeq != from || event.ToSeq == nil || *event.ToSeq != to {
		t.Fatalf("terminal gap event = %#v, want %d..%d", event, from, to)
	}
}

func assertNoDurableTerminalEvent(t *testing.T, events <-chan TerminalStreamEvent, label string) {
	t.Helper()
	select {
	case event := <-events:
		t.Fatalf("received %s: %#v", label, event)
	case <-time.After(25 * time.Millisecond):
	}
}

func signalDurableTestChannel(ch chan struct{}) {
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func durableTerminalStoreKey(workspaceID string, terminalID string) string {
	return workspaceID + "\x00" + terminalID
}

func cloneDurableTerminalRecord(record workspacebiz.TerminalRuntimeRecord) workspacebiz.TerminalRuntimeRecord {
	record.ProfileID = cloneStringPointer(record.ProfileID)
	record.EndedAt = cloneTimePointer(record.EndedAt)
	record.LastError = cloneStringPointer(record.LastError)
	record.ExitCode = cloneIntPointer(record.ExitCode)
	record.ExitSignal = cloneStringPointer(record.ExitSignal)
	return record
}

func cloneDurableTerminalOutputPointer(output *workspacebiz.TerminalRuntimeOutputChunk) *workspacebiz.TerminalRuntimeOutputChunk {
	if output == nil {
		return nil
	}
	cloned := *output
	return &cloned
}

func cloneInt64PointerForDurableTest(value *int64) *int64 {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}
