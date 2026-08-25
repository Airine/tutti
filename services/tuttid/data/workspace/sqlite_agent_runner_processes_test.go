package workspace

import (
	"context"
	"errors"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	agentruntime "github.com/tutti-os/tutti/packages/agent/daemon/runtime"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

func TestSQLiteAgentRunnerProcessReserveActivateExitRoundtrip(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 10, 0, 0, 0, time.UTC)

	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}

	processID := "process-1"
	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		ProcessID:      processID,
		// A restored VM clock may move backwards between reservation and
		// activation. The store keeps its logical timestamp monotonic.
		ActivatedAt: now.Add(-time.Second),
	}); err != nil {
		t.Fatalf("ActivateRunnerProcess() error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	if len(records) != 1 {
		t.Fatalf("ListAgentRunnerProcesses() len = %d, want 1", len(records))
	}
	got := records[0]
	if got.AssignmentID != "assignment-1" || got.AgentSessionID != "session-1" ||
		got.Provider != "codex" || got.LaunchID != "launch-1" || got.ProcessID != processID ||
		got.State != agentdaemon.RunnerProcessRegistryStateActive || got.LastSeq != 0 {
		t.Fatalf("record = %#v", got)
	}
	if !got.UpdatedAt.Equal(now) {
		t.Fatalf("activation timestamp = %v, want logical reservation time %v", got.UpdatedAt, now)
	}

	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       processID,
		ExpectedLastSeq: 0,
		LastSeq:         1,
		UpdatedAt:       now.Add(2 * time.Second),
	}); err != nil {
		t.Fatalf("CheckpointRunnerProcess() error = %v", err)
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       processID,
		ExpectedLastSeq: 1,
		LastSeq:         2,
		ExitedAt:        now.Add(3 * time.Second),
	}); err != nil {
		t.Fatalf("ExitRunnerProcess() error = %v", err)
	}

	records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() after exit error = %v", err)
	}
	if len(records) != 0 {
		t.Fatalf("ListAgentRunnerProcesses() after exit len = %d, want 0", len(records))
	}
}

func TestSQLiteAgentRunnerProcessPreservesOpaqueProcessIDExactly(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 10, 30, 0, 0, time.UTC)

	processID := " process-id:with spaces "
	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		ProcessID:      processID,
		ActivatedAt:    now.Add(time.Second),
	}); err != nil {
		t.Fatalf("ActivateRunnerProcess() error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	if len(records) != 1 || records[0].ProcessID != processID {
		t.Fatalf("process id = %q, want exact %q", records[0].ProcessID, processID)
	}
}

func TestSQLiteAgentRunnerProcessIntegratesWithRunnerTransport(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	stream := &agentRunnerProcessIntegrationStream{frames: make(chan executionbackend.ProcessFrame, 2)}
	transport, err := agentdaemon.NewRunnerProcessTransportWithConfig(
		agentRunnerProcessIntegrationClient{stream: stream},
		agentdaemon.RunnerProcessTransportConfig{
			AssignmentID: "assignment-1",
			LogicalRoot:  "/workspace",
		},
	)
	if err != nil {
		t.Fatalf("NewRunnerProcessTransportWithConfig() error = %v", err)
	}
	bound, err := agentdaemon.BindRunnerProcessRegistry(transport, store)
	if err != nil {
		t.Fatalf("BindRunnerProcessRegistry() error = %v", err)
	}
	connection, err := bound.Start(ctx, agentruntime.ProcessSpec{
		Provider:       agentruntime.ProviderCodex,
		AgentSessionID: "session-1",
		LaunchID:       "launch-1",
		RoomID:         "assignment-1",
		CWD:            "/workspace",
		Command:        []string{"agent"},
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	defer func() { _ = connection.Close() }()

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 ||
		records[0].State != agentdaemon.RunnerProcessRegistryStateActive ||
		records[0].ProcessID != " opaque/process:integration " {
		t.Fatalf("active registry records = %#v, error = %v", records, err)
	}
	sequenceOne, sequenceTwo, exitCode := int64(1), int64(2), 0
	stream.frames <- executionbackend.ProcessFrame{Seq: &sequenceOne, Stdout: []byte("protocol-frame")}
	stream.frames <- executionbackend.ProcessFrame{Seq: &sequenceTwo, ExitCode: &exitCode}
	first, err := connection.Recv()
	if err != nil || string(first.Stdout) != "protocol-frame" {
		t.Fatalf("Recv() first = %#v, %v", first, err)
	}
	second, err := connection.Recv()
	if err != nil || second.ExitCode == nil || *second.ExitCode != 0 {
		t.Fatalf("Recv() exit = %#v, %v", second, err)
	}
	records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 0 {
		t.Fatalf("registry after exit = %#v, error = %v", records, err)
	}
}

func TestSQLiteAgentRunnerProcessReserveIsIdempotentForMatchingIdentity(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 11, 0, 0, 0, time.UTC)

	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() first error = %v", err)
	}
	retry := reservation
	retry.CreatedAt = now.Add(time.Second)
	if err := store.ReserveRunnerProcess(ctx, retry); err != nil {
		t.Fatalf("ReserveRunnerProcess() second error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	if len(records) != 1 || records[0].State != agentdaemon.RunnerProcessRegistryStateReserved {
		t.Fatalf("records = %#v", records)
	}
	if !records[0].CreatedAt.Equal(now) || !records[0].UpdatedAt.Equal(now) {
		t.Fatalf("retry replaced first reservation timestamps: %#v", records[0])
	}
}

func TestSQLiteAgentRunnerProcessReserveRejectsConflictingRows(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 11, 30, 0, 0, time.UTC)

	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}

	differentSession := reservation
	differentSession.AgentSessionID = "session-2"
	if err := store.ReserveRunnerProcess(ctx, differentSession); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ReserveRunnerProcess(different session) error = %v", err)
	}

	differentProvider := reservation
	differentProvider.Provider = "claude-code"
	if err := store.ReserveRunnerProcess(ctx, differentProvider); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ReserveRunnerProcess(different provider) error = %v", err)
	}

}

func TestSQLiteAgentRunnerProcessReserveRejectsDuplicateActiveOrDifferentSession(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 12, 0, 0, 0, time.UTC)

	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		ProcessID:      "process-1",
		ActivatedAt:    now.Add(time.Second),
	}); err != nil {
		t.Fatalf("ActivateRunnerProcess() error = %v", err)
	}

	if err := store.ReserveRunnerProcess(ctx, reservation); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ReserveRunnerProcess(active) error = %v", err)
	}

	sameSessionDifferentLaunch := reservation
	sameSessionDifferentLaunch.LaunchID = "launch-2"
	if err := store.ReserveRunnerProcess(ctx, sameSessionDifferentLaunch); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ReserveRunnerProcess(same session different launch) error = %v", err)
	}
}

func TestSQLiteAgentRunnerProcessActivateAndCheckpointCAS(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 13, 0, 0, 0, time.UTC)

	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}

	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		ProcessID:      "process-1",
		ActivatedAt:    now.Add(time.Second),
	}); err != nil {
		t.Fatalf("ActivateRunnerProcess() error = %v", err)
	}

	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		ProcessID:      "process-2",
		ActivatedAt:    now.Add(2 * time.Second),
	}); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ActivateRunnerProcess(second time) error = %v", err)
	}

	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 0,
		LastSeq:         2,
		UpdatedAt:       now.Add(2 * time.Second),
	}); err != nil {
		t.Fatalf("CheckpointRunnerProcess() error = %v", err)
	}

	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 0,
		LastSeq:         3,
		UpdatedAt:       now.Add(3 * time.Second),
	}); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("CheckpointRunnerProcess(stale expected) error = %v", err)
	}

	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-2",
		ExpectedLastSeq: 2,
		LastSeq:         3,
		UpdatedAt:       now.Add(3 * time.Second),
	}); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("CheckpointRunnerProcess(wrong process id) error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	if len(records) != 1 || records[0].LastSeq != 2 {
		t.Fatalf("records = %#v", records)
	}
}

func TestSQLiteAgentRunnerProcessExitCAS(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 13, 30, 0, 0, time.UTC)

	reserveAndActivate(t, store, ctx, "assignment-1", "session-1", "codex", "launch-1", "process-1", now)
	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 0,
		LastSeq:         5,
		UpdatedAt:       now.Add(time.Second),
	}); err != nil {
		t.Fatalf("CheckpointRunnerProcess() error = %v", err)
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 0,
		LastSeq:         6,
		ExitedAt:        now.Add(2 * time.Second),
	}); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ExitRunnerProcess(stale expected) error = %v", err)
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-2",
		ExpectedLastSeq: 5,
		LastSeq:         6,
		ExitedAt:        now.Add(2 * time.Second),
	}); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ExitRunnerProcess(wrong process id) error = %v", err)
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 5,
		LastSeq:         5,
		ExitedAt:        now.Add(2 * time.Second),
	}); err == nil {
		t.Fatal("ExitRunnerProcess(last seq not increasing) error = nil")
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 5,
		LastSeq:         6,
		ExitedAt:        now.Add(2 * time.Second),
	}); err != nil {
		t.Fatalf("ExitRunnerProcess() error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListAgentRunnerProcesses() error = %v", err)
	}
	if len(records) != 0 {
		t.Fatalf("ListAgentRunnerProcesses() len = %d, want 0", len(records))
	}
}

func TestSQLiteAgentRunnerProcessDeletesExactSettledSnapshot(t *testing.T) {
	t.Parallel()

	for _, state := range []agentdaemon.RunnerProcessRegistryState{
		agentdaemon.RunnerProcessRegistryStateReserved,
		agentdaemon.RunnerProcessRegistryStateActive,
	} {
		state := state
		t.Run(string(state), func(t *testing.T) {
			t.Parallel()
			store := openTestSQLiteStore(t)
			ctx := context.Background()
			createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
			now := time.Date(2026, 7, 12, 4, 0, 0, 0, time.UTC)
			reservation := agentdaemon.RunnerProcessReservation{
				AssignmentID:   "assignment-1",
				AgentSessionID: "session-1",
				Provider:       "codex",
				LaunchID:       "launch-1",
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
					ProcessID:      " opaque/process:42 ",
					ActivatedAt:    now.Add(time.Second),
				}); err != nil {
					t.Fatalf("ActivateRunnerProcess() error = %v", err)
				}
				if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
					AssignmentID:    reservation.AssignmentID,
					LaunchID:        reservation.LaunchID,
					ProcessID:       " opaque/process:42 ",
					ExpectedLastSeq: 0,
					LastSeq:         7,
					UpdatedAt:       now.Add(2 * time.Second),
				}); err != nil {
					t.Fatalf("CheckpointRunnerProcess() error = %v", err)
				}
			}
			records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
			if err != nil || len(records) != 1 {
				t.Fatalf("ListAgentRunnerProcesses() = %#v, %v", records, err)
			}
			if err := store.DeleteSettledRunnerProcess(ctx, records[0]); err != nil {
				t.Fatalf("DeleteSettledRunnerProcess() error = %v", err)
			}
			records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
			if err != nil || len(records) != 0 {
				t.Fatalf("records after settled delete = %#v, %v", records, err)
			}
		})
	}
}

func TestSQLiteAgentRunnerProcessSettledDeleteRejectsEveryStaleSnapshotField(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-2")
	now := time.Date(2026, 7, 12, 4, 30, 0, 0, time.UTC)
	reserveAndActivate(t, store, ctx, "assignment-1", "session-1", "codex", "launch-1", " opaque/process:42 ", now)
	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       " opaque/process:42 ",
		ExpectedLastSeq: 0,
		LastSeq:         8,
		UpdatedAt:       now.Add(time.Second),
	}); err != nil {
		t.Fatalf("CheckpointRunnerProcess() error = %v", err)
	}
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListAgentRunnerProcesses() = %#v, %v", records, err)
	}
	original := records[0]

	tests := []struct {
		name   string
		mutate func(*agentdaemon.RunnerProcessRegistryRecord)
	}{
		{name: "assignment", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.AssignmentID = "assignment-2" }},
		{name: "launch", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.LaunchID = "launch-2" }},
		{name: "session", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.AgentSessionID = "session-2" }},
		{name: "provider", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.Provider = "claude-code" }},
		{name: "process", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.ProcessID = "process-2" }},
		{name: "state", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) {
			record.State = agentdaemon.RunnerProcessRegistryStateReserved
			record.ProcessID = ""
			record.LastSeq = 0
		}},
		{name: "sequence", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) { record.LastSeq++ }},
		{name: "created timestamp", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) {
			record.CreatedAt = record.CreatedAt.Add(time.Millisecond)
		}},
		{name: "updated timestamp", mutate: func(record *agentdaemon.RunnerProcessRegistryRecord) {
			record.UpdatedAt = record.UpdatedAt.Add(time.Millisecond)
		}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			stale := original
			test.mutate(&stale)
			if err := store.DeleteSettledRunnerProcess(ctx, stale); !errors.Is(err, ErrAgentRunnerProcessConflict) {
				t.Fatalf("DeleteSettledRunnerProcess(stale) error = %v", err)
			}
		})
	}

	records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 || records[0] != original {
		t.Fatalf("stale deletes changed record = %#v, %v", records, err)
	}
}

func TestSQLiteAgentRunnerProcessActivationRacesSettledDelete(t *testing.T) {
	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 12, 5, 0, 0, 0, time.UTC)
	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListAgentRunnerProcesses() = %#v, %v", records, err)
	}
	reserved := records[0]

	start := make(chan struct{})
	results := make(chan error, 2)
	go func() {
		<-start
		results <- store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
			AssignmentID:   reservation.AssignmentID,
			AgentSessionID: reservation.AgentSessionID,
			Provider:       reservation.Provider,
			LaunchID:       reservation.LaunchID,
			ProcessID:      "process-1",
			ActivatedAt:    now.Add(time.Second),
		})
	}()
	go func() {
		<-start
		results <- store.DeleteSettledRunnerProcess(ctx, reserved)
	}()
	close(start)
	first, second := <-results, <-results
	if (first == nil) == (second == nil) {
		t.Fatalf("activation/delete results = %v, %v; want exactly one success", first, second)
	}
	failed := first
	if failed == nil {
		failed = second
	}
	if !errors.Is(failed, ErrAgentRunnerProcessConflict) {
		t.Fatalf("losing CAS error = %v", failed)
	}
}

func TestSQLiteAgentRunnerProcessCheckpointRacesSettledDelete(t *testing.T) {
	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 12, 5, 15, 0, 0, time.UTC)
	reserveAndActivate(t, store, ctx, "assignment-1", "session-1", "codex", "launch-1", "process-1", now)
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListAgentRunnerProcesses() = %#v, %v", records, err)
	}
	active := records[0]

	start := make(chan struct{})
	results := make(chan error, 2)
	go func() {
		<-start
		results <- store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
			AssignmentID:    "assignment-1",
			LaunchID:        "launch-1",
			ProcessID:       "process-1",
			ExpectedLastSeq: 0,
			LastSeq:         1,
			UpdatedAt:       now.Add(time.Second),
		})
	}()
	go func() {
		<-start
		results <- store.DeleteSettledRunnerProcess(ctx, active)
	}()
	close(start)
	first, second := <-results, <-results
	if (first == nil) == (second == nil) {
		t.Fatalf("checkpoint/delete results = %v, %v; want exactly one success", first, second)
	}
	failed := first
	if failed == nil {
		failed = second
	}
	if !errors.Is(failed, ErrAgentRunnerProcessConflict) {
		t.Fatalf("losing CAS error = %v", failed)
	}
}

func TestSQLiteAgentRunnerProcessOldSnapshotCannotDeleteRecreatedGeneration(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	firstCreatedAt := time.Date(2026, 7, 12, 5, 20, 0, 0, time.UTC)
	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      firstCreatedAt,
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess(first) error = %v", err)
	}
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListAgentRunnerProcesses(first) = %#v, %v", records, err)
	}
	oldSnapshot := records[0]
	if err := store.DeleteSettledRunnerProcess(ctx, oldSnapshot); err != nil {
		t.Fatalf("DeleteSettledRunnerProcess(first) error = %v", err)
	}

	reservation.CreatedAt = firstCreatedAt.Add(time.Second)
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess(recreated) error = %v", err)
	}
	if err := store.DeleteSettledRunnerProcess(ctx, oldSnapshot); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("DeleteSettledRunnerProcess(old snapshot) error = %v", err)
	}
	records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 || !records[0].CreatedAt.Equal(reservation.CreatedAt) {
		t.Fatalf("recreated record = %#v, %v", records, err)
	}
}

func TestSQLiteAgentRunnerProcessSequenceBounds(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 14, 0, 0, 0, time.UTC)

	reserveAndActivate(t, store, ctx, "assignment-1", "session-1", "codex", "launch-1", "process-1", now)
	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: 0,
		LastSeq:         executionbackend.MaxSequence - 1,
		UpdatedAt:       now.Add(time.Second),
	}); err != nil {
		t.Fatalf("CheckpointRunnerProcess(max-1) error = %v", err)
	}

	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 1 || records[0].LastSeq != executionbackend.MaxSequence-1 {
		t.Fatalf("records = %#v, err = %v", records, err)
	}

	if err := store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: executionbackend.MaxSequence - 1,
		LastSeq:         executionbackend.MaxSequence + 1,
		UpdatedAt:       now.Add(2 * time.Second),
	}); err == nil {
		t.Fatal("CheckpointRunnerProcess(max+1) error = nil")
	}

	if _, err := store.db.ExecContext(ctx, `
UPDATE workspace_agent_runner_processes SET last_seq = ?
WHERE workspace_id = 'assignment-1' AND launch_id = 'launch-1'
`, executionbackend.MaxSequence+1); err == nil {
		t.Fatal("DDL accepted sequence above JavaScript safe integer maximum")
	}

	if err := store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
		AssignmentID:    "assignment-1",
		LaunchID:        "launch-1",
		ProcessID:       "process-1",
		ExpectedLastSeq: executionbackend.MaxSequence - 1,
		LastSeq:         executionbackend.MaxSequence,
		ExitedAt:        now.Add(2 * time.Second),
	}); err != nil {
		t.Fatalf("ExitRunnerProcess(max) error = %v", err)
	}

	records, err = store.ListAgentRunnerProcesses(ctx, "assignment-1")
	if err != nil || len(records) != 0 {
		t.Fatalf("records = %#v, err = %v", records, err)
	}
}

func TestSQLiteAgentRunnerProcessUniquenessPerSession(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 14, 30, 0, 0, time.UTC)

	first := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, first); err != nil {
		t.Fatalf("ReserveRunnerProcess() first error = %v", err)
	}

	second := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-2",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, second); !errors.Is(err, ErrAgentRunnerProcessConflict) {
		t.Fatalf("ReserveRunnerProcess(duplicate session) error = %v", err)
	}

	differentSession := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-2",
		Provider:       "codex",
		LaunchID:       "launch-2",
		CreatedAt:      now,
	}
	if err := store.ReserveRunnerProcess(ctx, differentSession); err != nil {
		t.Fatalf("ReserveRunnerProcess(different session) error = %v", err)
	}
}

func TestSQLiteAgentRunnerProcessValidatesExclusiveWorkspaceOwnership(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-2")
	now := time.Date(2026, 7, 11, 15, 0, 0, 0, time.UTC)

	if err := store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-2",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}

	if err := store.ValidateAgentRunnerProcessWorkspace(ctx, "assignment-2"); err != nil {
		t.Fatalf("ValidateAgentRunnerProcessWorkspace(owner) error = %v", err)
	}

	err := store.ValidateAgentRunnerProcessWorkspace(ctx, "assignment-1")
	if !errors.Is(err, ErrAgentRunnerProcessWorkspaceConflict) {
		t.Fatalf("ValidateAgentRunnerProcessWorkspace(foreign) error = %v", err)
	}
	if strings.Contains(err.Error(), "assignment-2") || strings.Contains(err.Error(), "launch-1") {
		t.Fatalf("workspace validation leaked stored identity: %v", err)
	}
}

func TestSQLiteAgentRunnerProcessRecoveryRejectsCorruptStoredRowsWithoutLeakingValues(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		query string
		args  []any
	}{
		{
			name:  "control in provider",
			query: "UPDATE workspace_agent_runner_processes SET provider = ?",
			args:  []any{"codex\nCANARY_TOKEN"},
		},
		{
			name:  "invalid state",
			query: "UPDATE workspace_agent_runner_processes SET state = 'abandoned'",
		},
		{
			name:  "reserved with process id",
			query: "UPDATE workspace_agent_runner_processes SET state = 'reserved', process_id = ?",
			args:  []any{"CANARY_PROCESS_ID"},
		},
		{
			name:  "reserved with checkpoint",
			query: "UPDATE workspace_agent_runner_processes SET state = 'reserved', process_id = '', last_seq = 1",
		},
		{
			name:  "active without process id",
			query: "UPDATE workspace_agent_runner_processes SET state = 'active', process_id = ''",
		},
		{
			name:  "sequence above safe integer",
			query: "UPDATE workspace_agent_runner_processes SET last_seq = ?",
			args:  []any{executionbackend.MaxSequence + 1},
		},
		{
			name:  "regressed timestamp",
			query: "UPDATE workspace_agent_runner_processes SET updated_at_unix_ms = created_at_unix_ms - 1",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			store := openTestSQLiteStore(t)
			ctx := context.Background()
			createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
			now := time.Date(2026, 7, 11, 15, 30, 0, 0, time.UTC)
			reserveAndActivate(t, store, ctx, "assignment-1", "session-1", "codex", "launch-1", "process-1", now)

			setAgentRunnerProcessIgnoreChecks(t, store, true)
			if _, err := store.db.ExecContext(ctx, tc.query, tc.args...); err != nil {
				t.Fatalf("corrupt agent runner process row: %v", err)
			}
			setAgentRunnerProcessIgnoreChecks(t, store, false)

			_, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
			if err == nil {
				t.Fatal("ListAgentRunnerProcesses() error = nil")
			}
			if strings.Contains(err.Error(), "CANARY") {
				t.Fatalf("ListAgentRunnerProcesses() leaked stored value: %v", err)
			}
		})
	}
}

func TestSQLiteAgentRunnerProcessForeignKeyCascadesOnWorkspaceDelete(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 16, 0, 0, 0, time.UTC)

	if err := store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "session-1",
		Provider:       "codex",
		LaunchID:       "launch-1",
		CreatedAt:      now,
	}); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}

	if err := store.Delete(ctx, "assignment-1"); err != nil {
		t.Fatalf("Delete() workspace error = %v", err)
	}

	var count int
	if err := store.db.QueryRowContext(ctx, `
SELECT COUNT(*) FROM workspace_agent_runner_processes WHERE workspace_id = ?
`, "assignment-1").Scan(&count); err != nil {
		t.Fatalf("count agent runner processes after delete error = %v", err)
	}
	if count != 0 {
		t.Fatalf("agent runner processes after delete = %d, want 0", count)
	}
}

func TestSQLiteAgentRunnerProcessMigrationIsIdempotentUnderConcurrentRepair(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "tuttid.db")
	first, err := OpenSQLiteStore(dbPath)
	if err != nil {
		t.Fatalf("OpenSQLiteStore() first error = %v", err)
	}
	t.Cleanup(func() { _ = first.Close() })
	if err := first.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}
	if _, err := first.db.ExecContext(context.Background(), `
DELETE FROM tuttid_schema_migrations WHERE id = ?
`, schemaMigrationWorkspaceAgentRunnerProcessesV1); err != nil {
		t.Fatalf("delete agent runner process migration marker: %v", err)
	}

	second, err := OpenSQLiteStore(dbPath)
	if err != nil {
		t.Fatalf("OpenSQLiteStore() second error = %v", err)
	}
	t.Cleanup(func() { _ = second.Close() })

	start := make(chan struct{})
	errorsByStore := make(chan error, 2)
	var wait sync.WaitGroup
	for _, store := range []*SQLiteStore{first, second} {
		wait.Add(1)
		go func(store *SQLiteStore) {
			defer wait.Done()
			<-start
			errorsByStore <- store.applyWorkspaceAgentRunnerProcessesV1(context.Background())
		}(store)
	}
	close(start)
	wait.Wait()
	close(errorsByStore)
	for err := range errorsByStore {
		if err != nil {
			t.Fatalf("applyWorkspaceAgentRunnerProcessesV1() error = %v", err)
		}
	}

	var markers int
	if err := first.db.QueryRowContext(context.Background(), `
SELECT COUNT(*) FROM tuttid_schema_migrations WHERE id = ?
`, schemaMigrationWorkspaceAgentRunnerProcessesV1).Scan(&markers); err != nil {
		t.Fatalf("count agent runner process migration markers: %v", err)
	}
	if markers != 1 {
		t.Fatalf("agent runner process migration markers = %d, want 1", markers)
	}

	var ddl string
	if err := first.db.QueryRowContext(context.Background(), `
SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_agent_runner_processes'
`).Scan(&ddl); err != nil {
		t.Fatalf("read workspace_agent_runner_processes DDL: %v", err)
	}
	if !strings.Contains(ddl, "9007199254740991") {
		t.Fatalf("workspace_agent_runner_processes DDL does not enforce JavaScript safe integer sequence maximum: %s", ddl)
	}
	if !strings.Contains(ddl, "BETWEEN 1 AND 64") {
		t.Fatalf("workspace_agent_runner_processes DDL does not cap provider at 64 bytes: %s", ddl)
	}
}

func TestSQLiteAgentRunnerProcessRejectsInvalidInput(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createAgentRunnerProcessTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 16, 30, 0, 0, time.UTC)

	cases := []struct {
		name string
		do   func() error
	}{
		{
			name: "empty launch id",
			do: func() error {
				return store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
					AssignmentID:   "assignment-1",
					AgentSessionID: "session-1",
					Provider:       "codex",
					LaunchID:       "",
					CreatedAt:      now,
				})
			},
		},
		{
			name: "control in agent session id",
			do: func() error {
				return store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
					AssignmentID:   "assignment-1",
					AgentSessionID: "session\n1",
					Provider:       "codex",
					LaunchID:       "launch-1",
					CreatedAt:      now,
				})
			},
		},
		{
			name: "oversized provider",
			do: func() error {
				return store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
					AssignmentID:   "assignment-1",
					AgentSessionID: "session-1",
					Provider:       strings.Repeat("p", 65),
					LaunchID:       "launch-1",
					CreatedAt:      now,
				})
			},
		},
		{
			name: "invalid process id",
			do: func() error {
				return store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
					AssignmentID:   "assignment-1",
					AgentSessionID: "session-1",
					Provider:       "codex",
					LaunchID:       "launch-1",
					ProcessID:      "",
					ActivatedAt:    now,
				})
			},
		},
		{
			name: "exit timestamp required",
			do: func() error {
				return store.ExitRunnerProcess(ctx, agentdaemon.RunnerProcessExit{
					AssignmentID:    "assignment-1",
					LaunchID:        "launch-1",
					ProcessID:       "process-1",
					ExpectedLastSeq: 0,
					LastSeq:         1,
				})
			},
		},
		{
			name: "zero checkpoint sequence",
			do: func() error {
				return store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
					AssignmentID:    "assignment-1",
					LaunchID:        "launch-1",
					ProcessID:       "process-1",
					ExpectedLastSeq: 0,
					LastSeq:         0,
					UpdatedAt:       now,
				})
			},
		},
		{
			name: "checkpoint not increasing",
			do: func() error {
				return store.CheckpointRunnerProcess(ctx, agentdaemon.RunnerProcessCheckpoint{
					AssignmentID:    "assignment-1",
					LaunchID:        "launch-1",
					ProcessID:       "process-1",
					ExpectedLastSeq: 5,
					LastSeq:         4,
					UpdatedAt:       now,
				})
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.do(); err == nil {
				t.Fatal("expected error, got nil")
			}
		})
	}
}

func createAgentRunnerProcessTestWorkspace(t *testing.T, store *SQLiteStore, workspaceID string) {
	t.Helper()
	if err := store.Create(context.Background(), workspacebiz.Summary{
		ID:   workspaceID,
		Name: workspaceID,
	}); err != nil {
		t.Fatalf("Create() workspace error = %v", err)
	}
}

func reserveAndActivate(
	t *testing.T,
	store *SQLiteStore,
	ctx context.Context,
	assignmentID string,
	agentSessionID string,
	provider string,
	launchID string,
	processID string,
	now time.Time,
) {
	t.Helper()
	if err := store.ReserveRunnerProcess(ctx, agentdaemon.RunnerProcessReservation{
		AssignmentID:   assignmentID,
		AgentSessionID: agentSessionID,
		Provider:       provider,
		LaunchID:       launchID,
		CreatedAt:      now,
	}); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
		AssignmentID:   assignmentID,
		AgentSessionID: agentSessionID,
		Provider:       provider,
		LaunchID:       launchID,
		ProcessID:      processID,
		ActivatedAt:    now.Add(time.Second),
	}); err != nil {
		t.Fatalf("ActivateRunnerProcess() error = %v", err)
	}
}

func setAgentRunnerProcessIgnoreChecks(t *testing.T, store *SQLiteStore, enabled bool) {
	t.Helper()
	value := "OFF"
	if enabled {
		value = "ON"
	}
	if _, err := store.db.ExecContext(
		context.Background(),
		"PRAGMA ignore_check_constraints = "+value,
	); err != nil {
		t.Fatalf("set ignore_check_constraints=%s: %v", value, err)
	}
}

type agentRunnerProcessIntegrationClient struct {
	stream executionbackend.ProcessStream
}

func (client agentRunnerProcessIntegrationClient) StartProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessStartRequest,
) (executionbackend.ProcessStartResult, error) {
	return executionbackend.ProcessStartResult{
		ProcessID: " opaque/process:integration ",
		Stream:    client.stream,
	}, nil
}

func (agentRunnerProcessIntegrationClient) AttachProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	return nil, errors.New("unexpected process attach")
}

type agentRunnerProcessIntegrationStream struct {
	frames chan executionbackend.ProcessFrame
}

func (*agentRunnerProcessIntegrationStream) Send(context.Context, []byte) error { return nil }

func (stream *agentRunnerProcessIntegrationStream) Recv() (executionbackend.ProcessFrame, error) {
	frame, ok := <-stream.frames
	if !ok {
		return executionbackend.ProcessFrame{}, io.EOF
	}
	return frame, nil
}

func (*agentRunnerProcessIntegrationStream) CloseInput(context.Context) error { return nil }
func (*agentRunnerProcessIntegrationStream) Signal(context.Context, executionbackend.Signal) error {
	return nil
}
func (*agentRunnerProcessIntegrationStream) Terminate(context.Context) error { return nil }
func (*agentRunnerProcessIntegrationStream) Kill(context.Context) error      { return nil }
func (*agentRunnerProcessIntegrationStream) Close() error                    { return nil }
