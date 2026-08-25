package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestDurableTerminalSQLiteRestartLifecycle(t *testing.T) {
	ctx := context.Background()
	store := openIntegrationSQLiteStore(t)
	if err := store.Create(ctx, workspacebiz.Summary{ID: "assignment-1", Name: "Assignment One"}); err != nil {
		t.Fatalf("Create(workspace) error = %v", err)
	}

	const opaquePTYID = "opaque-runner-pty-secret-9f31"
	firstPTY := newIntegrationDurableTerminalPTY()
	firstBackend := &integrationDurableTerminalBackend{
		startPTYs:   []*integrationDurableTerminalPTY{firstPTY},
		startPTYIDs: []string{opaquePTYID},
	}
	firstService := mustIntegrationDurableTerminalService(t, firstBackend, store)
	t.Cleanup(func() { _ = firstService.Close() })
	created, err := firstService.Create(ctx, "assignment-1", workspaceservice.CreateTerminalInput{})
	if err != nil {
		t.Fatalf("first Create() error = %v", err)
	}
	assertIntegrationTerminalPublicValueOmitsPTYID(t, opaquePTYID, created)

	seqOne := int64(1)
	gapEnd := int64(4)
	seqFive := int64(5)
	firstPTY.send(workspaceservice.TerminalPTYFrame{Output: []byte("alpha"), Seq: &seqOne})
	firstPTY.send(workspaceservice.TerminalPTYFrame{GapEnd: &gapEnd})
	firstPTY.send(workspaceservice.TerminalPTYFrame{Output: []byte("omega"), Seq: &seqFive})
	activeRecord := waitIntegrationDurableRuntime(t, store, created.ID, func(record workspacebiz.TerminalRuntimeRecord) bool {
		return record.State == workspacebiz.TerminalRuntimeStateActive && record.LastSeq == 5
	})
	if activeRecord.RunnerPTYID != opaquePTYID {
		t.Fatalf("stored runner PTY ID = %q, want opaque internal ID", activeRecord.RunnerPTYID)
	}
	storedOutput, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("ListTerminalRuntimeOutput() error = %v", err)
	}
	if len(storedOutput) != 2 || storedOutput[0].Seq != 1 || storedOutput[0].Data != "alpha" ||
		storedOutput[1].Seq != 5 || storedOutput[1].Data != "omega" {
		t.Fatalf("stored output = %#v, want output at seq 1 and 5", storedOutput)
	}
	firstSnapshot, err := firstService.Snapshot(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("first Snapshot() error = %v", err)
	}
	if firstSnapshot.Data != "omega" || firstSnapshot.FromSeq == nil || *firstSnapshot.FromSeq != 5 ||
		firstSnapshot.ToSeq == nil || *firstSnapshot.ToSeq != 5 ||
		firstSnapshot.Truncated == nil || !*firstSnapshot.Truncated {
		t.Fatalf("first snapshot = %#v", firstSnapshot)
	}
	assertIntegrationTerminalPublicValueOmitsPTYID(t, opaquePTYID, firstSnapshot)
	if err := firstService.Close(); err != nil {
		t.Fatalf("first Close() error = %v", err)
	}

	secondPTY := newIntegrationDurableTerminalPTY()
	secondBackend := &integrationDurableTerminalBackend{
		attachResults: []integrationDurableTerminalAttachResult{{pty: secondPTY}},
	}
	secondService := mustIntegrationDurableTerminalService(t, secondBackend, store)
	t.Cleanup(func() { _ = secondService.Close() })
	if starts := secondBackend.startRequestsSnapshot(); len(starts) != 0 {
		t.Fatalf("second service StartPTY() calls = %#v, want none", starts)
	}
	attaches := secondBackend.attachRequestsSnapshot()
	if len(attaches) != 1 || attaches[0].SessionID != created.ID || attaches[0].PTYID != opaquePTYID ||
		attaches[0].AfterSeq == nil || *attaches[0].AfterSeq != 5 {
		t.Fatalf("second service AttachPTY() requests = %#v", attaches)
	}
	recovered, err := secondService.Get(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("second Get() error = %v", err)
	}
	if recovered.ID != created.ID || recovered.Status != workspaceservice.TerminalStatusDetached {
		t.Fatalf("second recovered session = %#v", recovered)
	}
	secondSnapshot, err := secondService.Snapshot(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("second Snapshot() error = %v", err)
	}
	if secondSnapshot.Data != firstSnapshot.Data || secondSnapshot.ToSeq == nil || *secondSnapshot.ToSeq != 5 {
		t.Fatalf("second snapshot = %#v, want persisted first snapshot", secondSnapshot)
	}
	assertIntegrationTerminalPublicValueOmitsPTYID(t, opaquePTYID, struct {
		Session  workspaceservice.TerminalSession
		Snapshot workspaceservice.TerminalSnapshot
	}{recovered, secondSnapshot})

	exitCode := 0
	secondPTY.send(workspaceservice.TerminalPTYFrame{Exit: &workspaceservice.TerminalPTYExit{Code: &exitCode}})
	exited := waitIntegrationTerminalStatus(
		t,
		secondService,
		"assignment-1",
		created.ID,
		workspaceservice.TerminalStatusExited,
	)
	exitedRecord := waitIntegrationDurableRuntime(t, store, created.ID, func(record workspacebiz.TerminalRuntimeRecord) bool {
		return record.State == workspacebiz.TerminalRuntimeStateExited && record.EndedAt != nil
	})
	if exitedRecord.LastSeq != 5 || exitedRecord.ExitCode == nil || *exitedRecord.ExitCode != 0 {
		t.Fatalf("persisted exited record = %#v", exitedRecord)
	}
	assertIntegrationTerminalPublicValueOmitsPTYID(t, opaquePTYID, exited)
	if err := secondService.Close(); err != nil {
		t.Fatalf("second Close() error = %v", err)
	}

	thirdBackend := &integrationDurableTerminalBackend{}
	thirdService := mustIntegrationDurableTerminalService(t, thirdBackend, store)
	t.Cleanup(func() { _ = thirdService.Close() })
	if starts := thirdBackend.startRequestsSnapshot(); len(starts) != 0 {
		t.Fatalf("third service StartPTY() calls = %#v, want none", starts)
	}
	if attaches := thirdBackend.attachRequestsSnapshot(); len(attaches) != 0 {
		t.Fatalf("third service AttachPTY() calls = %#v, want ended replay only", attaches)
	}
	ended, err := thirdService.Get(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("third Get() error = %v", err)
	}
	if ended.ID != created.ID || ended.Status != workspaceservice.TerminalStatusExited || ended.EndedAt == nil {
		t.Fatalf("third recovered session = %#v", ended)
	}
	thirdSnapshot, err := thirdService.Snapshot(ctx, "assignment-1", created.ID)
	if err != nil {
		t.Fatalf("third Snapshot() error = %v", err)
	}
	if thirdSnapshot.Data != "omega" || thirdSnapshot.FromSeq == nil || *thirdSnapshot.FromSeq != 5 ||
		thirdSnapshot.ToSeq == nil || *thirdSnapshot.ToSeq != 5 ||
		thirdSnapshot.Truncated == nil || !*thirdSnapshot.Truncated {
		t.Fatalf("third snapshot = %#v", thirdSnapshot)
	}
	afterZero := int64(0)
	replay, err := thirdService.AttachStream(
		ctx,
		"assignment-1",
		created.ID,
		workspaceservice.AttachTerminalInput{AfterSeq: &afterZero},
	)
	if err != nil {
		t.Fatalf("third AttachStream() error = %v", err)
	}
	replayEvents := make([]workspaceservice.TerminalStreamEvent, 0, 6)
	for event := range replay.Events {
		replayEvents = append(replayEvents, event)
	}
	if len(replayEvents) != 6 || replayEvents[0].Type != workspaceservice.TerminalStreamEventOutput ||
		replayEvents[1].Type != workspaceservice.TerminalStreamEventGap ||
		replayEvents[2].Type != workspaceservice.TerminalStreamEventOutput ||
		replayEvents[5].Type != workspaceservice.TerminalStreamEventExit ||
		replayEvents[5].Status != workspaceservice.TerminalStatusExited {
		t.Fatalf("third replay events = %#v", replayEvents)
	}
	if replayEvents[1].FromSeq == nil || *replayEvents[1].FromSeq != 2 ||
		replayEvents[1].ToSeq == nil || *replayEvents[1].ToSeq != 4 {
		t.Fatalf("third replay gap = %#v, want 2..4", replayEvents[1])
	}
	assertIntegrationTerminalPublicValueOmitsPTYID(t, opaquePTYID, struct {
		Session  workspaceservice.TerminalSession
		Snapshot workspaceservice.TerminalSnapshot
		Events   []workspaceservice.TerminalStreamEvent
	}{ended, thirdSnapshot, replayEvents})
}

type integrationDurableTerminalAttachResult struct {
	pty workspaceservice.TerminalPTY
	err error
}

type integrationDurableTerminalBackend struct {
	mu             sync.Mutex
	startPTYs      []*integrationDurableTerminalPTY
	startPTYIDs    []string
	startRequests  []workspaceservice.TerminalPTYStartRequest
	attachResults  []integrationDurableTerminalAttachResult
	attachRequests []workspaceservice.TerminalPTYAttachRequest
}

func (b *integrationDurableTerminalBackend) StartPTY(
	startCtx context.Context,
	_ context.Context,
	request workspaceservice.TerminalPTYStartRequest,
) (workspaceservice.TerminalPTYStartResult, error) {
	if err := startCtx.Err(); err != nil {
		return workspaceservice.TerminalPTYStartResult{}, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	request.InitialInput = append([]byte(nil), request.InitialInput...)
	b.startRequests = append(b.startRequests, request)
	index := len(b.startRequests) - 1
	if index >= len(b.startPTYs) || b.startPTYs[index] == nil {
		return workspaceservice.TerminalPTYStartResult{}, errors.New("unexpected StartPTY call")
	}
	ptyID := "runner-pty"
	if index < len(b.startPTYIDs) {
		ptyID = b.startPTYIDs[index]
	}
	return workspaceservice.TerminalPTYStartResult{
		PTY:         b.startPTYs[index],
		PTYID:       ptyID,
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: workspaceservice.TerminalRuntimeKindVM,
	}, nil
}

func (b *integrationDurableTerminalBackend) AttachPTY(
	startCtx context.Context,
	_ context.Context,
	request workspaceservice.TerminalPTYAttachRequest,
) (workspaceservice.TerminalPTY, error) {
	if err := startCtx.Err(); err != nil {
		return nil, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	request.AfterSeq = cloneIntegrationInt64Pointer(request.AfterSeq)
	b.attachRequests = append(b.attachRequests, request)
	index := len(b.attachRequests) - 1
	if index >= len(b.attachResults) {
		return nil, errors.New("unexpected AttachPTY call")
	}
	return b.attachResults[index].pty, b.attachResults[index].err
}

func (b *integrationDurableTerminalBackend) startRequestsSnapshot() []workspaceservice.TerminalPTYStartRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]workspaceservice.TerminalPTYStartRequest(nil), b.startRequests...)
}

func (b *integrationDurableTerminalBackend) attachRequestsSnapshot() []workspaceservice.TerminalPTYAttachRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	result := make([]workspaceservice.TerminalPTYAttachRequest, len(b.attachRequests))
	for index, request := range b.attachRequests {
		result[index] = request
		result[index].AfterSeq = cloneIntegrationInt64Pointer(request.AfterSeq)
	}
	return result
}

type integrationDurableTerminalPTYResult struct {
	frame workspaceservice.TerminalPTYFrame
	err   error
}

type integrationDurableTerminalPTY struct {
	frames    chan integrationDurableTerminalPTYResult
	closeOnce sync.Once
}

func newIntegrationDurableTerminalPTY() *integrationDurableTerminalPTY {
	return &integrationDurableTerminalPTY{
		frames: make(chan integrationDurableTerminalPTYResult, 8),
	}
}

func (p *integrationDurableTerminalPTY) Recv() (workspaceservice.TerminalPTYFrame, error) {
	result, ok := <-p.frames
	if !ok {
		return workspaceservice.TerminalPTYFrame{}, io.EOF
	}
	return result.frame, result.err
}

func (*integrationDurableTerminalPTY) Write(context.Context, []byte) error { return nil }

func (*integrationDurableTerminalPTY) Resize(
	context.Context,
	workspaceservice.TerminalPTYSize,
) error {
	return nil
}

func (*integrationDurableTerminalPTY) Terminate(context.Context) error { return nil }

func (p *integrationDurableTerminalPTY) Close() error {
	p.closeOnce.Do(func() { close(p.frames) })
	return nil
}

func (p *integrationDurableTerminalPTY) send(frame workspaceservice.TerminalPTYFrame) {
	p.frames <- integrationDurableTerminalPTYResult{frame: frame}
}

func mustIntegrationDurableTerminalService(
	t *testing.T,
	backend workspaceservice.DurableTerminalExecutionBackend,
	store workspacedata.TerminalRuntimeStore,
) *workspaceservice.TerminalService {
	t.Helper()
	service, err := workspaceservice.NewDurableTerminalService(
		context.Background(),
		backend,
		store,
		"assignment-1",
	)
	if err != nil {
		t.Fatalf("NewDurableTerminalService() error = %v", err)
	}
	return service
}

func waitIntegrationDurableRuntime(
	t *testing.T,
	store *workspacedata.SQLiteStore,
	terminalID string,
	ready func(workspacebiz.TerminalRuntimeRecord) bool,
) workspacebiz.TerminalRuntimeRecord {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		records, err := store.ListTerminalRuntimes(context.Background(), "assignment-1")
		if err != nil {
			t.Fatalf("ListTerminalRuntimes() error = %v", err)
		}
		for _, record := range records {
			if record.TerminalID == terminalID && ready(record) {
				return record
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal runtime %q did not reach expected durable state: %#v", terminalID, records)
		}
		time.Sleep(time.Millisecond)
	}
}

func waitIntegrationTerminalStatus(
	t *testing.T,
	service *workspaceservice.TerminalService,
	workspaceID string,
	terminalID string,
	want workspaceservice.TerminalStatus,
) workspaceservice.TerminalSession {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		session, err := service.Get(context.Background(), workspaceID, terminalID)
		if err != nil {
			t.Fatalf("Get(%q) error = %v", terminalID, err)
		}
		if session.Status == want {
			return session
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal %q status = %q, want %q", terminalID, session.Status, want)
		}
		time.Sleep(time.Millisecond)
	}
}

func assertIntegrationTerminalPublicValueOmitsPTYID(
	t *testing.T,
	opaquePTYID string,
	value any,
) {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal(public terminal value) error = %v", err)
	}
	if strings.Contains(string(encoded), opaquePTYID) {
		t.Fatalf("public terminal value exposed opaque runner PTY ID: %s", encoded)
	}
}

func cloneIntegrationInt64Pointer(value *int64) *int64 {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

var _ workspaceservice.DurableTerminalExecutionBackend = (*integrationDurableTerminalBackend)(nil)
var _ workspaceservice.TerminalPTY = (*integrationDurableTerminalPTY)(nil)
