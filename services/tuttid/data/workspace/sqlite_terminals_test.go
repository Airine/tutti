package workspace

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

func TestSQLiteTerminalRuntimeLifecycleAndOutputCheckpoint(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 1, 2, 3, 0, time.UTC)
	record := terminalRuntimeTestRecord("assignment-1", "terminal-1", now)
	if err := store.CreateTerminalRuntime(ctx, record); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	checkpointTerminalOutput(t, store, "assignment-1", "terminal-1", 0, 1, "one", now.Add(time.Second), 10, 1024)
	checkpointTerminalGap(t, store, "assignment-1", "terminal-1", 1, 5, now.Add(2*time.Second), 10, 1024)
	checkpointTerminalOutput(t, store, "assignment-1", "terminal-1", 5, 6, "six", now.Add(3*time.Second), 10, 1024)

	output, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err != nil {
		t.Fatalf("ListTerminalRuntimeOutput() error = %v", err)
	}
	if got := terminalOutputSeqs(output); !reflect.DeepEqual(got, []int64{1, 6}) {
		t.Fatalf("output seqs = %v, want [1 6]", got)
	}

	if err := store.ResizeTerminalRuntime(ctx, TerminalRuntimeResize{
		WorkspaceID: "assignment-1",
		TerminalID:  "terminal-1",
		Cols:        120,
		Rows:        42,
		UpdatedAt:   now.Add(4 * time.Second),
	}); err != nil {
		t.Fatalf("ResizeTerminalRuntime() error = %v", err)
	}
	lastError := workspacebiz.TerminalRuntimeFailureProcessExited
	exitSignal := "SIGTERM"
	exitCode := 143
	if err := store.EndTerminalRuntime(ctx, TerminalRuntimeEnd{
		WorkspaceID:     "assignment-1",
		TerminalID:      "terminal-1",
		ExpectedLastSeq: 6,
		State:           workspacebiz.TerminalRuntimeStateFailed,
		EndedAt:         now.Add(5 * time.Second),
		LastError:       &lastError,
		ExitCode:        &exitCode,
		ExitSignal:      &exitSignal,
	}); err != nil {
		t.Fatalf("EndTerminalRuntime() error = %v", err)
	}

	records, err := store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListTerminalRuntimes() error = %v", err)
	}
	if len(records) != 1 {
		t.Fatalf("runtimes len = %d, want 1", len(records))
	}
	got := records[0]
	if got.RunnerPTYID != "runner-pty-1" || got.LastSeq != 6 || got.Cols != 120 || got.Rows != 42 ||
		got.State != workspacebiz.TerminalRuntimeStateFailed || got.EndedAt == nil ||
		got.LastError == nil || *got.LastError != lastError || got.ExitCode == nil || *got.ExitCode != exitCode ||
		got.ExitSignal == nil || *got.ExitSignal != exitSignal {
		t.Fatalf("runtime = %#v", got)
	}

	if err := store.DeleteTerminalRuntime(ctx, "assignment-1", "terminal-1"); err != nil {
		t.Fatalf("DeleteTerminalRuntime() error = %v", err)
	}
	if _, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1"); !errors.Is(err, ErrTerminalRuntimeNotFound) {
		t.Fatalf("ListTerminalRuntimeOutput() after delete error = %v", err)
	}
}

func TestSQLiteTerminalRuntimeCheckpointCASAndAssignmentBinding(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	createTerminalTestWorkspace(t, store, "assignment-2")
	now := time.Date(2026, 7, 11, 2, 0, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	err := store.CheckpointTerminalRuntime(ctx, TerminalRuntimeCheckpoint{
		WorkspaceID:       "assignment-1",
		TerminalID:        "terminal-1",
		ExpectedLastSeq:   1,
		LastSeq:           2,
		UpdatedAt:         now.Add(time.Second),
		MaxRetainedFrames: 10,
		MaxRetainedBytes:  1024,
	})
	if !errors.Is(err, ErrTerminalRuntimeCheckpointConflict) {
		t.Fatalf("CheckpointTerminalRuntime() error = %v", err)
	}

	if _, err := store.ListTerminalRuntimeOutput(ctx, "assignment-2", "terminal-1"); !errors.Is(err, ErrTerminalRuntimeNotFound) {
		t.Fatalf("foreign ListTerminalRuntimeOutput() error = %v", err)
	}
	records, err := store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil || len(records) != 1 || records[0].LastSeq != 0 {
		t.Fatalf("runtimes after conflict = %#v, err = %v", records, err)
	}
}

func TestSQLiteTerminalRuntimeSequenceSafeIntegerBounds(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 2, 30, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	checkpointTerminalOutput(
		t,
		store,
		"assignment-1",
		"terminal-1",
		0,
		executionbackend.MaxSequence,
		"maximum",
		now.Add(time.Second),
		10,
		1024,
	)
	records, err := store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil || len(records) != 1 || records[0].LastSeq != executionbackend.MaxSequence {
		t.Fatalf("maximum sequence record = %#v, error = %v", records, err)
	}
	output, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err != nil || len(output) != 1 || output[0].Seq != executionbackend.MaxSequence {
		t.Fatalf("maximum sequence output = %#v, error = %v", output, err)
	}
	if _, err := store.db.ExecContext(ctx, `
UPDATE workspace_terminal_runtimes SET last_seq = ?
WHERE workspace_id = 'assignment-1' AND terminal_id = 'terminal-1'
`, executionbackend.MaxSequence+1); err == nil {
		t.Fatal("runtime DDL accepted sequence above JavaScript safe integer maximum")
	}

	checkpointErr := store.CheckpointTerminalRuntime(ctx, TerminalRuntimeCheckpoint{
		WorkspaceID:       "assignment-1",
		TerminalID:        "terminal-1",
		ExpectedLastSeq:   executionbackend.MaxSequence,
		LastSeq:           executionbackend.MaxSequence + 1,
		UpdatedAt:         now.Add(2 * time.Second),
		MaxRetainedFrames: 10,
		MaxRetainedBytes:  1024,
	})
	if checkpointErr == nil {
		t.Fatal("CheckpointTerminalRuntime(max+1) error = nil")
	}
	records, err = store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil || len(records) != 1 || records[0].LastSeq != executionbackend.MaxSequence {
		t.Fatalf("record after max+1 rejection = %#v, error = %v", records, err)
	}
	output, err = store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err != nil || len(output) != 1 || output[0].Seq != executionbackend.MaxSequence {
		t.Fatalf("output after max+1 rejection = %#v, error = %v", output, err)
	}
}

func TestSQLiteTerminalRuntimeRejectsNonPositiveCheckpointSequenceWithoutMutation(t *testing.T) {
	t.Parallel()

	for _, sequence := range []int64{-1, 0} {
		t.Run(fmt.Sprintf("sequence_%d", sequence), func(t *testing.T) {
			store := openTestSQLiteStore(t)
			ctx := context.Background()
			createTerminalTestWorkspace(t, store, "assignment-1")
			now := time.Date(2026, 7, 11, 2, 45, 0, 0, time.UTC)
			if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
				t.Fatalf("CreateTerminalRuntime() error = %v", err)
			}
			err := store.CheckpointTerminalRuntime(ctx, TerminalRuntimeCheckpoint{
				WorkspaceID:       "assignment-1",
				TerminalID:        "terminal-1",
				ExpectedLastSeq:   0,
				LastSeq:           sequence,
				UpdatedAt:         now.Add(time.Second),
				MaxRetainedFrames: 10,
				MaxRetainedBytes:  1024,
			})
			if err == nil {
				t.Fatal("CheckpointTerminalRuntime() error = nil")
			}
			records, listErr := store.ListTerminalRuntimes(ctx, "assignment-1")
			if listErr != nil || len(records) != 1 || records[0].LastSeq != 0 {
				t.Fatalf("record after invalid sequence = %#v, error = %v", records, listErr)
			}
			output, outputErr := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
			if outputErr != nil || len(output) != 0 {
				t.Fatalf("output after invalid sequence = %#v, error = %v", output, outputErr)
			}
		})
	}
}

func TestSQLiteTerminalRuntimeOutputRetentionIsBounded(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 3, 0, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	checkpointTerminalOutput(t, store, "assignment-1", "terminal-1", 0, 1, "aaa", now.Add(time.Second), 2, 5)
	checkpointTerminalOutput(t, store, "assignment-1", "terminal-1", 1, 2, "bbb", now.Add(2*time.Second), 2, 5)
	checkpointTerminalOutput(t, store, "assignment-1", "terminal-1", 2, 3, "c", now.Add(3*time.Second), 2, 5)

	output, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err != nil {
		t.Fatalf("ListTerminalRuntimeOutput() error = %v", err)
	}
	if got := terminalOutputSeqs(output); !reflect.DeepEqual(got, []int64{2, 3}) {
		t.Fatalf("output seqs = %v, want [2 3]", got)
	}
	if output[0].Data != "bbb" || output[1].Data != "c" {
		t.Fatalf("output = %#v", output)
	}
}

func TestSQLiteTerminalRuntimeRejectsUnsafeOrOrphanedRecords(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	now := time.Date(2026, 7, 11, 4, 0, 0, 0, time.UTC)
	record := terminalRuntimeTestRecord("missing-assignment", "terminal-1", now)
	if err := store.CreateTerminalRuntime(context.Background(), record); !errors.Is(err, ErrWorkspaceNotFound) {
		t.Fatalf("orphan CreateTerminalRuntime() error = %v", err)
	}

	createTerminalTestWorkspace(t, store, "assignment-1")
	record = terminalRuntimeTestRecord("assignment-1", "terminal-1", now)
	record.RunnerPTYID = "runner\nCANARY_TOKEN=secret"
	if err := store.CreateTerminalRuntime(context.Background(), record); err == nil {
		t.Fatal("unsafe CreateTerminalRuntime() error = nil")
	}

	if err := store.Migrate(context.Background()); err != nil {
		t.Fatalf("second Migrate() error = %v", err)
	}
}

func TestSQLiteTerminalRuntimePreservesOpaqueRunnerPTYIDExactly(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 4, 30, 0, 0, time.UTC)
	record := terminalRuntimeTestRecord("assignment-1", "terminal-1", now)
	record.RunnerPTYID = " opaque/pty:1 "
	if err := store.CreateTerminalRuntime(ctx, record); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	records, err := store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil {
		t.Fatalf("ListTerminalRuntimes() error = %v", err)
	}
	if len(records) != 1 || records[0].RunnerPTYID != record.RunnerPTYID {
		t.Fatalf("runner pty id = %q, want exact %q", records[0].RunnerPTYID, record.RunnerPTYID)
	}
	boundaryRecord := terminalRuntimeTestRecord("assignment-1", "terminal-2", now)
	boundaryRecord.RunnerPTYID = strings.Repeat("x", maxTerminalRunnerPTYIDBytes-2) + "  "
	if err := store.CreateTerminalRuntime(ctx, boundaryRecord); err != nil {
		t.Fatalf("CreateTerminalRuntime() max runner pty id error = %v", err)
	}
	records, err = store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil || len(records) != 2 || records[1].RunnerPTYID != boundaryRecord.RunnerPTYID {
		t.Fatalf("max runner pty id round trip = %#v, error = %v", records, err)
	}

	for _, invalid := range []string{
		"",
		strings.Repeat("x", maxTerminalRunnerPTYIDBytes+1),
		string([]byte{0xff}),
		"pty\nCANARY_TOKEN=secret",
	} {
		invalidRecord := terminalRuntimeTestRecord("assignment-1", "terminal-invalid", now)
		invalidRecord.RunnerPTYID = invalid
		if err := store.CreateTerminalRuntime(ctx, invalidRecord); err == nil {
			t.Fatalf("CreateTerminalRuntime() runner pty id %q error = nil", invalid)
		}
	}
}

func TestSQLiteTerminalRuntimeEndRejectsUnsafeStateCombinations(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		state      workspacebiz.TerminalRuntimeState
		lastError  *string
		exitCode   *int
		exitSignal *string
		wantError  bool
	}{
		{name: "clean exit", state: workspacebiz.TerminalRuntimeStateExited},
		{name: "zero exit", state: workspacebiz.TerminalRuntimeStateExited, exitCode: terminalIntPointer(0)},
		{name: "nonzero successful exit", state: workspacebiz.TerminalRuntimeStateExited, exitCode: terminalIntPointer(1), wantError: true},
		{name: "successful exit with error", state: workspacebiz.TerminalRuntimeStateExited, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited), wantError: true},
		{name: "failed without reason", state: workspacebiz.TerminalRuntimeStateFailed, wantError: true},
		{name: "unknown failure reason", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer("CANARY_PRIVATE_RUNNER_ERROR"), wantError: true},
		{name: "stream lost", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureStreamLost)},
		{name: "stream lost with exit", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureStreamLost), exitCode: terminalIntPointer(1), wantError: true},
		{name: "process failed with sanitized marker only", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited)},
		{name: "process failed by code", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited), exitCode: terminalIntPointer(1)},
		{name: "process failed by signal", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited), exitSignal: terminalStringPointer("SIGTERM")},
		{name: "invalid exit code", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited), exitCode: terminalIntPointer(256), wantError: true},
		{name: "untrusted signal", state: workspacebiz.TerminalRuntimeStateFailed, lastError: terminalStringPointer(workspacebiz.TerminalRuntimeFailureProcessExited), exitSignal: terminalStringPointer("SIGPRIVATE"), wantError: true},
	}

	for index, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store := openTestSQLiteStore(t)
			ctx := context.Background()
			workspaceID := "assignment-1"
			terminalID := "terminal-" + string(rune('a'+index))
			createTerminalTestWorkspace(t, store, workspaceID)
			now := time.Date(2026, 7, 11, 5, 0, 0, 0, time.UTC)
			if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord(workspaceID, terminalID, now)); err != nil {
				t.Fatalf("CreateTerminalRuntime() error = %v", err)
			}
			err := store.EndTerminalRuntime(ctx, TerminalRuntimeEnd{
				WorkspaceID:     workspaceID,
				TerminalID:      terminalID,
				ExpectedLastSeq: 0,
				State:           test.state,
				EndedAt:         now.Add(time.Second),
				LastError:       test.lastError,
				ExitCode:        test.exitCode,
				ExitSignal:      test.exitSignal,
			})
			if test.wantError {
				if err == nil {
					t.Fatal("EndTerminalRuntime() error = nil")
				}
				records, listErr := store.ListTerminalRuntimes(ctx, workspaceID)
				if listErr != nil || len(records) != 1 || records[0].State != workspacebiz.TerminalRuntimeStateActive {
					t.Fatalf("runtime after rejected end = %#v, error = %v", records, listErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("EndTerminalRuntime() error = %v", err)
			}
		})
	}
}

func TestSQLiteTerminalRuntimeKeepsLogicalTimeAcrossWallClockRollback(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 6, 0, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}

	if err := store.CheckpointTerminalRuntime(ctx, TerminalRuntimeCheckpoint{
		WorkspaceID:       "assignment-1",
		TerminalID:        "terminal-1",
		ExpectedLastSeq:   0,
		LastSeq:           1,
		UpdatedAt:         now.Add(-time.Millisecond),
		MaxRetainedFrames: 10,
		MaxRetainedBytes:  1024,
	}); err != nil {
		t.Fatalf("CheckpointTerminalRuntime() rollback error = %v", err)
	}
	if err := store.ResizeTerminalRuntime(ctx, TerminalRuntimeResize{
		WorkspaceID: "assignment-1",
		TerminalID:  "terminal-1",
		Cols:        100,
		Rows:        30,
		UpdatedAt:   now.Add(-time.Millisecond),
	}); err != nil {
		t.Fatalf("ResizeTerminalRuntime() rollback error = %v", err)
	}
	if err := store.EndTerminalRuntime(ctx, TerminalRuntimeEnd{
		WorkspaceID:     "assignment-1",
		TerminalID:      "terminal-1",
		ExpectedLastSeq: 1,
		State:           workspacebiz.TerminalRuntimeStateExited,
		EndedAt:         now.Add(-time.Millisecond),
	}); err != nil {
		t.Fatalf("EndTerminalRuntime() rollback error = %v", err)
	}
	records, err := store.ListTerminalRuntimes(ctx, "assignment-1")
	if err != nil || len(records) != 1 {
		t.Fatalf("ListTerminalRuntimes() = %#v, %v", records, err)
	}
	record := records[0]
	if record.State != workspacebiz.TerminalRuntimeStateExited || record.LastSeq != 1 ||
		record.Cols != 100 || record.Rows != 30 || record.EndedAt == nil ||
		record.UpdatedAt.Before(record.CreatedAt) || !record.UpdatedAt.Equal(*record.EndedAt) {
		t.Fatalf("logical rollback record = %#v", record)
	}
}

func TestSQLiteTerminalRuntimeValidatesExclusiveWorkspaceOwnership(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	createTerminalTestWorkspace(t, store, "assignment-2")
	now := time.Date(2026, 7, 11, 6, 0, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(
		ctx,
		terminalRuntimeTestRecord("assignment-2", "terminal-foreign", now),
	); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}
	if err := store.ValidateTerminalRuntimeWorkspace(ctx, "assignment-2"); err != nil {
		t.Fatalf("ValidateTerminalRuntimeWorkspace(owner) error = %v", err)
	}
	err := store.ValidateTerminalRuntimeWorkspace(ctx, "assignment-1")
	if !errors.Is(err, ErrTerminalRuntimeWorkspaceConflict) {
		t.Fatalf("ValidateTerminalRuntimeWorkspace(foreign) error = %v", err)
	}
	if strings.Contains(err.Error(), "assignment-2") || strings.Contains(err.Error(), "terminal-foreign") {
		t.Fatalf("workspace validation leaked stored identity: %v", err)
	}
}

func TestSQLiteTerminalRuntimeRecoveryRejectsCorruptStoredRowsWithoutLeakingValues(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		query string
		args  []any
	}{
		{name: "runner pty control", query: "UPDATE workspace_terminal_runtimes SET runner_pty_id = ?", args: []any{"pty\nCANARY_LONG_TERM_TOKEN"}},
		{name: "noncanonical cwd", query: "UPDATE workspace_terminal_runtimes SET cwd = ?", args: []any{" /workspace "}},
		{name: "invalid runtime kind", query: "UPDATE workspace_terminal_runtimes SET runtime_kind = 'local'"},
		{name: "oversized dimensions", query: "UPDATE workspace_terminal_runtimes SET cols = 65536"},
		{name: "unsafe last sequence", query: "UPDATE workspace_terminal_runtimes SET last_seq = ?", args: []any{executionbackend.MaxSequence + 1}},
		{name: "regressed timestamp", query: "UPDATE workspace_terminal_runtimes SET updated_at_unix_ms = created_at_unix_ms - 1"},
		{name: "untrusted failure", query: "UPDATE workspace_terminal_runtimes SET state = 'failed', updated_at_unix_ms = created_at_unix_ms + 1, ended_at_unix_ms = created_at_unix_ms + 1, last_error = ?", args: []any{"CANARY_LONG_TERM_TOKEN"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store := openTestSQLiteStore(t)
			createTerminalTestWorkspace(t, store, "assignment-1")
			now := time.Date(2026, 7, 11, 7, 0, 0, 0, time.UTC)
			if err := store.CreateTerminalRuntime(context.Background(), terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
				t.Fatalf("CreateTerminalRuntime() error = %v", err)
			}
			setTerminalRuntimeIgnoreChecks(t, store, true)
			if _, err := store.db.ExecContext(context.Background(), test.query, test.args...); err != nil {
				t.Fatalf("corrupt terminal runtime row: %v", err)
			}
			setTerminalRuntimeIgnoreChecks(t, store, false)

			_, err := store.ListTerminalRuntimes(context.Background(), "assignment-1")
			if err == nil {
				t.Fatal("ListTerminalRuntimes() error = nil")
			}
			if strings.Contains(err.Error(), "CANARY_LONG_TERM_TOKEN") {
				t.Fatalf("ListTerminalRuntimes() leaked stored value: %v", err)
			}
		})
	}
}

func TestSQLiteTerminalRuntimeRecoveryRejectsUnsafeOutputSequence(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 7, 30, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}
	checkpointTerminalGap(
		t,
		store,
		"assignment-1",
		"terminal-1",
		0,
		executionbackend.MaxSequence,
		now.Add(time.Second),
		10,
		1024,
	)

	if _, err := store.db.ExecContext(ctx, `
INSERT INTO workspace_terminal_output_chunks (terminal_id, seq, data)
VALUES ('terminal-1', ?, 'unsafe')
`, executionbackend.MaxSequence+1); err == nil {
		t.Fatal("output DDL accepted sequence above JavaScript safe integer maximum")
	}
	setTerminalRuntimeIgnoreChecks(t, store, true)
	if _, err := store.db.ExecContext(ctx, `
INSERT INTO workspace_terminal_output_chunks (terminal_id, seq, data)
VALUES ('terminal-1', ?, 'CANARY_LONG_TERM_TOKEN')
`, executionbackend.MaxSequence+1); err != nil {
		t.Fatalf("inject corrupt terminal output: %v", err)
	}
	setTerminalRuntimeIgnoreChecks(t, store, false)

	_, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err == nil {
		t.Fatal("ListTerminalRuntimeOutput() error = nil")
	}
	if strings.Contains(err.Error(), "CANARY_LONG_TERM_TOKEN") {
		t.Fatalf("ListTerminalRuntimeOutput() leaked output: %v", err)
	}
}

func TestSQLiteTerminalRuntimeRecoveryRejectsOutputAheadOfCheckpoint(t *testing.T) {
	t.Parallel()

	store := openTestSQLiteStore(t)
	ctx := context.Background()
	createTerminalTestWorkspace(t, store, "assignment-1")
	now := time.Date(2026, 7, 11, 8, 0, 0, 0, time.UTC)
	if err := store.CreateTerminalRuntime(ctx, terminalRuntimeTestRecord("assignment-1", "terminal-1", now)); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}
	if _, err := store.db.ExecContext(ctx, `
INSERT INTO workspace_terminal_output_chunks (terminal_id, seq, data)
VALUES ('terminal-1', 1, 'CANARY_LONG_TERM_TOKEN')
`); err != nil {
		t.Fatalf("insert corrupt terminal output: %v", err)
	}

	_, err := store.ListTerminalRuntimeOutput(ctx, "assignment-1", "terminal-1")
	if err == nil {
		t.Fatal("ListTerminalRuntimeOutput() error = nil")
	}
	if strings.Contains(err.Error(), "CANARY_LONG_TERM_TOKEN") {
		t.Fatalf("ListTerminalRuntimeOutput() leaked output: %v", err)
	}
}

func TestSQLiteTerminalRuntimeMigrationIsIdempotentUnderConcurrentRepair(t *testing.T) {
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
`, schemaMigrationWorkspaceTerminalsV1); err != nil {
		t.Fatalf("delete terminal migration marker: %v", err)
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
			errorsByStore <- store.applyWorkspaceTerminalsV1(context.Background())
		}(store)
	}
	close(start)
	wait.Wait()
	close(errorsByStore)
	for err := range errorsByStore {
		if err != nil {
			t.Fatalf("applyWorkspaceTerminalsV1() error = %v", err)
		}
	}

	var markers int
	if err := first.db.QueryRowContext(context.Background(), `
SELECT COUNT(*) FROM tuttid_schema_migrations WHERE id = ?
`, schemaMigrationWorkspaceTerminalsV1).Scan(&markers); err != nil {
		t.Fatalf("count terminal migration markers: %v", err)
	}
	if markers != 1 {
		t.Fatalf("terminal migration markers = %d, want 1", markers)
	}
	for _, table := range []string{"workspace_terminal_runtimes", "workspace_terminal_output_chunks"} {
		var ddl string
		if err := first.db.QueryRowContext(context.Background(), `
SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?
`, table).Scan(&ddl); err != nil {
			t.Fatalf("read %s DDL: %v", table, err)
		}
		if !strings.Contains(ddl, "9007199254740991") {
			t.Fatalf("%s DDL does not enforce JavaScript safe integer sequence maximum: %s", table, ddl)
		}
	}
}

func terminalRuntimeTestRecord(
	workspaceID string,
	terminalID string,
	now time.Time,
) workspacebiz.TerminalRuntimeRecord {
	profileID := "default"
	return workspacebiz.TerminalRuntimeRecord{
		WorkspaceID: workspaceID,
		TerminalID:  terminalID,
		RunnerPTYID: "runner-pty-1",
		CWD:         "/workspace",
		Title:       "workspace",
		ProfileID:   &profileID,
		RuntimeKind: "vm",
		State:       workspacebiz.TerminalRuntimeStateActive,
		Cols:        80,
		Rows:        24,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
}

func terminalStringPointer(value string) *string {
	return &value
}

func terminalIntPointer(value int) *int {
	return &value
}

func setTerminalRuntimeIgnoreChecks(t *testing.T, store *SQLiteStore, enabled bool) {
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

func createTerminalTestWorkspace(t *testing.T, store *SQLiteStore, workspaceID string) {
	t.Helper()
	if err := store.Create(context.Background(), workspacebiz.Summary{
		ID:   workspaceID,
		Name: workspaceID,
	}); err != nil {
		t.Fatalf("Create() workspace error = %v", err)
	}
}

func checkpointTerminalOutput(
	t *testing.T,
	store *SQLiteStore,
	workspaceID string,
	terminalID string,
	expectedSeq int64,
	seq int64,
	data string,
	updatedAt time.Time,
	maxFrames int,
	maxBytes int,
) {
	t.Helper()
	if err := store.CheckpointTerminalRuntime(context.Background(), TerminalRuntimeCheckpoint{
		WorkspaceID:     workspaceID,
		TerminalID:      terminalID,
		ExpectedLastSeq: expectedSeq,
		LastSeq:         seq,
		Output: &workspacebiz.TerminalRuntimeOutputChunk{
			WorkspaceID: workspaceID,
			TerminalID:  terminalID,
			Seq:         seq,
			Data:        data,
		},
		UpdatedAt:         updatedAt,
		MaxRetainedFrames: maxFrames,
		MaxRetainedBytes:  maxBytes,
	}); err != nil {
		t.Fatalf("CheckpointTerminalRuntime() output error = %v", err)
	}
}

func checkpointTerminalGap(
	t *testing.T,
	store *SQLiteStore,
	workspaceID string,
	terminalID string,
	expectedSeq int64,
	seq int64,
	updatedAt time.Time,
	maxFrames int,
	maxBytes int,
) {
	t.Helper()
	if err := store.CheckpointTerminalRuntime(context.Background(), TerminalRuntimeCheckpoint{
		WorkspaceID:       workspaceID,
		TerminalID:        terminalID,
		ExpectedLastSeq:   expectedSeq,
		LastSeq:           seq,
		UpdatedAt:         updatedAt,
		MaxRetainedFrames: maxFrames,
		MaxRetainedBytes:  maxBytes,
	}); err != nil {
		t.Fatalf("CheckpointTerminalRuntime() gap error = %v", err)
	}
}

func terminalOutputSeqs(output []workspacebiz.TerminalRuntimeOutputChunk) []int64 {
	result := make([]int64, 0, len(output))
	for _, chunk := range output {
		result = append(result, chunk.Seq)
	}
	return result
}
