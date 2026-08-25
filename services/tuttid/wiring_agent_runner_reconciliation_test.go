package main

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestAgentRunnerReconciliationDoesNotRequireSettlementForEmptyStore(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	transport := newAgentReconciliationTransport(t, &agentReconciliationUnsupportedClient{})
	if err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		store,
		transport,
		"assignment-1",
	); err != nil {
		t.Fatalf("reconcileFixedAssignmentAgentRunnerProcesses() error = %v", err)
	}
}

func TestAgentRunnerReconciliationRechecksAnInitiallyEmptyStore(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	injecting := &agentReconciliationEmptyFirstReadStore{SQLiteStore: store}
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		injecting,
		newAgentReconciliationTransport(t, &agentReconciliationUnsupportedClient{}),
		"assignment-1",
	)
	if !errors.Is(err, errDaemonAgentProcessReconciliation) {
		t.Fatalf("reconciliation error = %v", err)
	}
	records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
	if listErr != nil || len(records) != 1 || records[0].LaunchID != "launch-after-empty-read" {
		t.Fatalf("records after empty-read race = %#v, %v", records, listErr)
	}
}

func TestAgentRunnerReconciliationSettlesAndDeletesReservedAndActive(t *testing.T) {
	t.Parallel()

	for _, state := range []agentdaemon.RunnerProcessRegistryState{
		agentdaemon.RunnerProcessRegistryStateReserved,
		agentdaemon.RunnerProcessRegistryStateActive,
	} {
		state := state
		t.Run(string(state), func(t *testing.T) {
			t.Parallel()
			store := openAgentReconciliationStore(t)
			record := createAgentReconciliationRecord(t, store, state, "session-1", "launch-1")
			client := &agentReconciliationSettlementClient{}
			transport := newAgentReconciliationTransport(t, client)
			if err := reconcileFixedAssignmentAgentRunnerProcesses(
				context.Background(),
				store,
				transport,
				"assignment-1",
			); err != nil {
				t.Fatalf("reconcileFixedAssignmentAgentRunnerProcesses() error = %v", err)
			}
			requests := client.requestsSnapshot()
			if len(requests) != 1 || requests[0].RuntimeSessionID != record.LaunchID {
				t.Fatalf("settlement requests = %#v", requests)
			}
			if state == agentdaemon.RunnerProcessRegistryStateReserved && requests[0].ExpectedProcessID != nil {
				t.Fatalf("reserved process id = %#v, want nil", requests[0].ExpectedProcessID)
			}
			if state == agentdaemon.RunnerProcessRegistryStateActive &&
				(requests[0].ExpectedProcessID == nil || *requests[0].ExpectedProcessID != record.ProcessID) {
				t.Fatalf("active process id = %#v, want exact %q", requests[0].ExpectedProcessID, record.ProcessID)
			}
			if client.startCalls != 0 || client.attachCalls != 0 {
				t.Fatalf("reconciliation used start/attach: %d/%d", client.startCalls, client.attachCalls)
			}
			records, err := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
			if err != nil || len(records) != 0 {
				t.Fatalf("records after reconciliation = %#v, %v", records, err)
			}
		})
	}
}

func TestAgentRunnerReconciliationKeepsQuarantineOnAmbiguousSettlement(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		client    agentdaemon.RunnerProcessClient
		parentCtx func() (context.Context, context.CancelFunc)
	}{
		{
			name:   "unsupported",
			client: &agentReconciliationUnsupportedClient{},
		},
		{
			name: "mismatched result",
			client: &agentReconciliationSettlementClient{settle: func(
				_ context.Context,
				request executionbackend.ProcessSettleRequest,
			) (executionbackend.ProcessSettleResult, error) {
				return executionbackend.ProcessSettleResult{
					ScopeID:          request.ScopeID,
					RuntimeSessionID: "another-launch",
					Sealed:           true,
				}, nil
			}},
		},
		{
			name: "runner failure",
			client: &agentReconciliationSettlementClient{settle: func(
				context.Context,
				executionbackend.ProcessSettleRequest,
			) (executionbackend.ProcessSettleResult, error) {
				return executionbackend.ProcessSettleResult{}, errors.New("CANARY runner failure")
			}},
		},
		{
			name: "timeout",
			client: &agentReconciliationSettlementClient{settle: func(
				ctx context.Context,
				_ executionbackend.ProcessSettleRequest,
			) (executionbackend.ProcessSettleResult, error) {
				<-ctx.Done()
				return executionbackend.ProcessSettleResult{}, ctx.Err()
			}},
			parentCtx: func() (context.Context, context.CancelFunc) {
				return context.WithTimeout(context.Background(), 20*time.Millisecond)
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			store := openAgentReconciliationStore(t)
			createAgentReconciliationRecord(
				t,
				store,
				agentdaemon.RunnerProcessRegistryStateReserved,
				"session-1",
				"launch-1",
			)
			ctx, cancel := context.WithCancel(context.Background())
			if test.parentCtx != nil {
				cancel()
				ctx, cancel = test.parentCtx()
			}
			defer cancel()
			err := reconcileFixedAssignmentAgentRunnerProcesses(
				ctx,
				store,
				newAgentReconciliationTransport(t, test.client),
				"assignment-1",
			)
			if !errors.Is(err, errDaemonAgentProcessReconciliation) {
				t.Fatalf("reconciliation error = %v", err)
			}
			if err != errDaemonAgentProcessReconciliation {
				t.Fatalf("reconciliation exposed dependency error: %v", err)
			}
			records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
			if listErr != nil || len(records) != 1 {
				t.Fatalf("quarantined records = %#v, %v", records, listErr)
			}
		})
	}
}

func TestAgentRunnerReconciliationFailsClosedOnCASConflict(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	createAgentReconciliationRecord(
		t,
		store,
		agentdaemon.RunnerProcessRegistryStateReserved,
		"session-1",
		"launch-1",
	)
	conflicting := &agentReconciliationConflictingStore{SQLiteStore: store}
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		conflicting,
		newAgentReconciliationTransport(t, &agentReconciliationSettlementClient{}),
		"assignment-1",
	)
	if !errors.Is(err, errDaemonAgentProcessReconciliation) {
		t.Fatalf("reconciliation error = %v", err)
	}
	records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
	if listErr != nil || len(records) != 1 {
		t.Fatalf("records after CAS conflict = %#v, %v", records, listErr)
	}
}

func TestAgentRunnerReconciliationBoundsInitialStoreRead(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	blocking := &agentReconciliationBlockingOwnershipStore{SQLiteStore: store}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	startedAt := time.Now()
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		ctx,
		blocking,
		newAgentReconciliationTransport(t, &agentReconciliationUnsupportedClient{}),
		"assignment-1",
	)
	if err != errDaemonAgentProcessStoreFailed {
		t.Fatalf("reconciliation error = %v", err)
	}
	if elapsed := time.Since(startedAt); elapsed > time.Second {
		t.Fatalf("initial store read ignored deadline: %v", elapsed)
	}
}

func TestAgentRunnerReconciliationSanitizesStoreFailure(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	createAgentReconciliationRecord(
		t,
		store,
		agentdaemon.RunnerProcessRegistryStateReserved,
		"session-1",
		"launch-1",
	)
	failing := &agentReconciliationFailingDeleteStore{SQLiteStore: store}
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		failing,
		newAgentReconciliationTransport(t, &agentReconciliationSettlementClient{}),
		"assignment-1",
	)
	if err != errDaemonAgentProcessStoreFailed {
		t.Fatalf("reconciliation error = %v", err)
	}
	if strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("reconciliation leaked store failure: %v", err)
	}
}

func TestAgentRunnerReconciliationFinalReadCatchesNewRecord(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	createAgentReconciliationRecord(
		t,
		store,
		agentdaemon.RunnerProcessRegistryStateReserved,
		"session-1",
		"launch-1",
	)
	injecting := &agentReconciliationInjectingStore{SQLiteStore: store}
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		injecting,
		newAgentReconciliationTransport(t, &agentReconciliationSettlementClient{}),
		"assignment-1",
	)
	if !errors.Is(err, errDaemonAgentProcessReconciliation) {
		t.Fatalf("reconciliation error = %v", err)
	}
	records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
	if listErr != nil || len(records) != 1 || records[0].LaunchID != "launch-injected" {
		t.Fatalf("records after final-read race = %#v, %v", records, listErr)
	}
}

func TestAgentRunnerReconciliationMakesIdempotentPartialProgress(t *testing.T) {
	t.Parallel()

	store := openAgentReconciliationStore(t)
	createAgentReconciliationRecord(
		t,
		store,
		agentdaemon.RunnerProcessRegistryStateReserved,
		"session-1",
		"launch-1",
	)
	createAgentReconciliationRecord(
		t,
		store,
		agentdaemon.RunnerProcessRegistryStateReserved,
		"session-2",
		"launch-2",
	)
	client := &agentReconciliationSettlementClient{settle: func(
		_ context.Context,
		request executionbackend.ProcessSettleRequest,
	) (executionbackend.ProcessSettleResult, error) {
		if request.RuntimeSessionID == "launch-2" {
			return executionbackend.ProcessSettleResult{}, errors.New("second settlement unavailable")
		}
		return executionbackend.ProcessSettleResult{
			ScopeID:          request.ScopeID,
			RuntimeSessionID: request.RuntimeSessionID,
			Sealed:           true,
		}, nil
	}}
	err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		store,
		newAgentReconciliationTransport(t, client),
		"assignment-1",
	)
	if !errors.Is(err, errDaemonAgentProcessReconciliation) {
		t.Fatalf("first reconciliation error = %v", err)
	}
	records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
	if listErr != nil || len(records) != 1 || records[0].LaunchID != "launch-2" {
		t.Fatalf("records after partial reconciliation = %#v, %v", records, listErr)
	}

	if err := reconcileFixedAssignmentAgentRunnerProcesses(
		context.Background(),
		store,
		newAgentReconciliationTransport(t, &agentReconciliationSettlementClient{}),
		"assignment-1",
	); err != nil {
		t.Fatalf("retry reconciliation error = %v", err)
	}
	records, listErr = store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
	if listErr != nil || len(records) != 0 {
		t.Fatalf("records after retry = %#v, %v", records, listErr)
	}
}

func TestFixedAssignmentDaemonReconcilesBeforeRuntimeExposure(t *testing.T) {
	t.Parallel()

	for _, state := range []agentdaemon.RunnerProcessRegistryState{
		agentdaemon.RunnerProcessRegistryStateReserved,
		agentdaemon.RunnerProcessRegistryStateActive,
	} {
		state := state
		t.Run(string(state), func(t *testing.T) {
			t.Parallel()
			store := openAgentReconciliationStore(t)
			createAgentReconciliationRecord(t, store, state, "session-1", "launch-1")
			client := &agentReconciliationSettlementClient{}
			api, appCenter, runtime, watcher, err := buildDaemonAPIWithComposition(
				context.Background(),
				store,
				nil,
				nil,
				nil,
				newAgentRegistryWiringTestComposition(t, client),
			)
			if err != nil {
				t.Fatalf("buildDaemonAPIWithComposition() error = %v", err)
			}
			if runtime == nil || api.AgentSessionService == nil || watcher != nil || appCenter != nil {
				t.Fatalf("runtime exposure = api:%T runtime:%T watcher:%T appCenter:%T", api.AgentSessionService, runtime, watcher, appCenter)
			}
			runtime.Close()
			if terminalService, ok := api.TerminalService.(*workspaceservice.TerminalService); ok {
				_ = terminalService.Close()
			}
			if client.startCalls != 0 || client.attachCalls != 0 {
				t.Fatalf("startup reconciliation used start/attach: %d/%d", client.startCalls, client.attachCalls)
			}
			records, listErr := store.ListAgentRunnerProcesses(context.Background(), "assignment-1")
			if listErr != nil || len(records) != 0 {
				t.Fatalf("records after daemon construction = %#v, %v", records, listErr)
			}
		})
	}
}

func openAgentReconciliationStore(t testing.TB) *workspacedata.SQLiteStore {
	t.Helper()
	store, err := workspacedata.OpenSQLiteStore(filepath.Join(t.TempDir(), "tuttid.db"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx := context.Background()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}
	if err := store.Create(ctx, workspacebiz.Summary{ID: "assignment-1", Name: "Assignment 1"}); err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	return store
}

func createAgentReconciliationRecord(
	t testing.TB,
	store *workspacedata.SQLiteStore,
	state agentdaemon.RunnerProcessRegistryState,
	agentSessionID string,
	launchID string,
) agentdaemon.RunnerProcessRegistryRecord {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 7, 12, 5, 30, 0, 0, time.UTC)
	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: agentSessionID,
		Provider:       "codex",
		LaunchID:       launchID,
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	if state == agentdaemon.RunnerProcessRegistryStateActive {
		if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
			AssignmentID:   reservation.AssignmentID,
			AgentSessionID: reservation.AgentSessionID,
			Provider:       reservation.Provider,
			LaunchID:       reservation.LaunchID,
			ProcessID:      " opaque/process:reconcile ",
			ActivatedAt:    now.Add(time.Second),
		}); err != nil {
			t.Fatalf("ActivateRunnerProcess() error = %v", err)
		}
	}
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	for _, record := range records {
		if record.LaunchID == launchID {
			return record
		}
	}
	t.Fatalf("record %q was not stored", launchID)
	return agentdaemon.RunnerProcessRegistryRecord{}
}

func newAgentReconciliationTransport(
	t testing.TB,
	client agentdaemon.RunnerProcessClient,
) agentdaemon.RunnerBackedProcessTransport {
	t.Helper()
	transport, err := agentdaemon.NewRunnerProcessTransport(client, "assignment-1")
	if err != nil {
		t.Fatalf("NewRunnerProcessTransport() error = %v", err)
	}
	return transport
}

type agentReconciliationUnsupportedClient struct{}

func (*agentReconciliationUnsupportedClient) StartProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessStartRequest,
) (executionbackend.ProcessStartResult, error) {
	return executionbackend.ProcessStartResult{}, errors.New("unexpected start")
}

func (*agentReconciliationUnsupportedClient) AttachProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	return nil, errors.New("unexpected attach")
}

type agentReconciliationSettlementClient struct {
	mu          sync.Mutex
	requests    []executionbackend.ProcessSettleRequest
	startCalls  int
	attachCalls int
	settle      func(context.Context, executionbackend.ProcessSettleRequest) (executionbackend.ProcessSettleResult, error)
}

func (c *agentReconciliationSettlementClient) StartProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessStartRequest,
) (executionbackend.ProcessStartResult, error) {
	c.mu.Lock()
	c.startCalls++
	c.mu.Unlock()
	return executionbackend.ProcessStartResult{}, errors.New("unexpected start")
}

func (c *agentReconciliationSettlementClient) AttachProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	c.mu.Lock()
	c.attachCalls++
	c.mu.Unlock()
	return nil, errors.New("unexpected attach")
}

func (c *agentReconciliationSettlementClient) SettleProcess(
	ctx context.Context,
	request executionbackend.ProcessSettleRequest,
) (executionbackend.ProcessSettleResult, error) {
	c.mu.Lock()
	c.requests = append(c.requests, request.Clone())
	settle := c.settle
	c.mu.Unlock()
	if settle != nil {
		return settle(ctx, request)
	}
	return executionbackend.ProcessSettleResult{
		ScopeID:           request.ScopeID,
		RuntimeSessionID:  request.RuntimeSessionID,
		ExpectedProcessID: request.ExpectedProcessID,
		Sealed:            true,
	}.Clone(), nil
}

func (c *agentReconciliationSettlementClient) requestsSnapshot() []executionbackend.ProcessSettleRequest {
	c.mu.Lock()
	defer c.mu.Unlock()
	result := make([]executionbackend.ProcessSettleRequest, len(c.requests))
	for index := range c.requests {
		result[index] = c.requests[index].Clone()
	}
	return result
}

type agentReconciliationConflictingStore struct {
	*workspacedata.SQLiteStore
}

type agentReconciliationBlockingOwnershipStore struct {
	*workspacedata.SQLiteStore
}

func (*agentReconciliationBlockingOwnershipStore) ValidateAgentRunnerProcessWorkspace(
	ctx context.Context,
	_ string,
) error {
	<-ctx.Done()
	return errors.New("CANARY blocked store: " + ctx.Err().Error())
}

type agentReconciliationFailingDeleteStore struct {
	*workspacedata.SQLiteStore
}

func (*agentReconciliationFailingDeleteStore) DeleteSettledRunnerProcess(
	context.Context,
	agentdaemon.RunnerProcessRegistryRecord,
) error {
	return errors.New("CANARY_LONG_TERM_TOKEN=/srv/private")
}

func (*agentReconciliationConflictingStore) DeleteSettledRunnerProcess(
	context.Context,
	agentdaemon.RunnerProcessRegistryRecord,
) error {
	return workspacedata.ErrAgentRunnerProcessConflict
}

type agentReconciliationInjectingStore struct {
	*workspacedata.SQLiteStore
	once sync.Once
}

type agentReconciliationEmptyFirstReadStore struct {
	*workspacedata.SQLiteStore
	once sync.Once
}

func (s *agentReconciliationEmptyFirstReadStore) ListAgentRunnerProcesses(
	ctx context.Context,
	assignmentID string,
) ([]agentdaemon.RunnerProcessRegistryRecord, error) {
	records, err := s.SQLiteStore.ListAgentRunnerProcesses(ctx, assignmentID)
	if err != nil {
		return nil, err
	}
	s.once.Do(func() {
		_ = s.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
			AssignmentID:   "assignment-1",
			AgentSessionID: "session-after-empty-read",
			Provider:       "codex",
			LaunchID:       "launch-after-empty-read",
			CreatedAt:      time.Date(2026, 7, 12, 5, 29, 0, 0, time.UTC),
		})
	})
	return records, nil
}

func (s *agentReconciliationInjectingStore) DeleteSettledRunnerProcess(
	ctx context.Context,
	record agentdaemon.RunnerProcessRegistryRecord,
) error {
	if err := s.SQLiteStore.DeleteSettledRunnerProcess(ctx, record); err != nil {
		return err
	}
	s.once.Do(func() {
		_ = s.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
			AssignmentID:   "assignment-1",
			AgentSessionID: "session-injected",
			Provider:       "codex",
			LaunchID:       "launch-injected",
			CreatedAt:      time.Date(2026, 7, 12, 5, 31, 0, 0, time.UTC),
		})
	})
	return nil
}
