package workspace

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/tutti-os/tutti/packages/agent/daemon"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

const (
	maxAgentRunnerProcessAssignmentBytes = 128
	maxAgentRunnerProcessProviderBytes   = 64
	maxAgentRunnerProcessLaunchIDBytes   = 128
	maxAgentRunnerProcessSessionIDBytes  = 128
	maxAgentRunnerProcessSeq             = executionbackend.MaxSequence
	maxAgentRunnerProcessUnixMillis      = int64(253_402_300_799_999)
	maxAgentRunnerProcessListRecords     = 1_024
)

var (
	ErrAgentRunnerProcessConflict           = errors.New("workspace agent runner process conflict")
	ErrAgentRunnerProcessWorkspaceConflict  = errors.New("workspace agent runner process workspace conflict")
	ErrAgentRunnerProcessStoredValueInvalid = errors.New("stored workspace agent runner process is invalid")
)

func (s *SQLiteStore) ReserveRunnerProcess(
	ctx context.Context,
	reservation agentdaemon.RunnerProcessReservation,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	assignmentID, agentSessionID, provider, launchID, err := normalizeAgentRunnerProcessReservation(reservation)
	if err != nil {
		return err
	}
	if err := s.ensureWorkspaceExists(ctx, assignmentID); err != nil {
		return err
	}

	createdAt, err := normalizeAgentRunnerProcessTime(reservation.CreatedAt)
	if err != nil {
		return err
	}

	result, err := s.db.ExecContext(ctx, `
INSERT INTO workspace_agent_runner_processes (
  workspace_id, launch_id, agent_session_id, provider, process_id,
  state, last_seq, created_at_unix_ms, updated_at_unix_ms
) VALUES (?, ?, ?, ?, '', 'reserved', 0, ?, ?)
ON CONFLICT DO NOTHING
`, assignmentID, launchID, agentSessionID, provider, unixMs(createdAt), unixMs(createdAt))
	if err != nil {
		return fmt.Errorf("reserve workspace agent runner process: %w", err)
	}
	rowsAffected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("reserve workspace agent runner process rows: %w", err)
	}
	if rowsAffected == 1 {
		return nil
	}

	row := s.db.QueryRowContext(ctx, `
SELECT agent_session_id, provider, state, last_seq
FROM workspace_agent_runner_processes
WHERE workspace_id = ? AND launch_id = ?
`, assignmentID, launchID)
	var storedSessionID, storedProvider, storedState string
	var storedLastSeq int64
	if err := row.Scan(&storedSessionID, &storedProvider, &storedState, &storedLastSeq); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAgentRunnerProcessConflict
		}
		return fmt.Errorf("verify reserved workspace agent runner process: %w", err)
	}
	if storedSessionID != agentSessionID || storedProvider != provider ||
		storedState != string(agentdaemon.RunnerProcessRegistryStateReserved) ||
		storedLastSeq != 0 {
		return ErrAgentRunnerProcessConflict
	}
	return nil
}

func (s *SQLiteStore) ActivateRunnerProcess(
	ctx context.Context,
	activation agentdaemon.RunnerProcessActivation,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	assignmentID, launchID, agentSessionID, provider, err := normalizeAgentRunnerProcessActivation(activation)
	if err != nil {
		return err
	}
	processID := activation.ProcessID
	if err := executionbackend.ValidateProcessID(processID); err != nil {
		return fmt.Errorf("workspace agent runner process id is invalid: %w", err)
	}
	activatedAt, err := normalizeAgentRunnerProcessTime(activation.ActivatedAt)
	if err != nil {
		return err
	}

	result, err := s.db.ExecContext(ctx, `
UPDATE workspace_agent_runner_processes
SET state = 'active', process_id = ?,
    updated_at_unix_ms = MAX(updated_at_unix_ms, ?)
WHERE workspace_id = ? AND launch_id = ? AND agent_session_id = ? AND provider = ?
  AND state = 'reserved' AND process_id = ''
`, processID, unixMs(activatedAt), assignmentID, launchID, agentSessionID, provider)
	if err != nil {
		return fmt.Errorf("activate workspace agent runner process: %w", err)
	}
	return requireAgentRunnerProcessMutation(result)
}

func (s *SQLiteStore) CheckpointRunnerProcess(
	ctx context.Context,
	checkpoint agentdaemon.RunnerProcessCheckpoint,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	assignmentID, launchID, processID, err := normalizeAgentRunnerProcessCheckpoint(checkpoint)
	if err != nil {
		return err
	}
	if !validAgentRunnerProcessSequenceCursor(checkpoint.ExpectedLastSeq) ||
		!validAgentRunnerProcessSequence(checkpoint.LastSeq) ||
		checkpoint.LastSeq <= checkpoint.ExpectedLastSeq {
		return errors.New("workspace agent runner process checkpoint sequence is invalid")
	}
	updatedAt, err := normalizeAgentRunnerProcessTime(checkpoint.UpdatedAt)
	if err != nil {
		return err
	}

	result, err := s.db.ExecContext(ctx, `
UPDATE workspace_agent_runner_processes
SET last_seq = ?, updated_at_unix_ms = MAX(updated_at_unix_ms, ?)
WHERE workspace_id = ? AND launch_id = ? AND process_id = ?
  AND state = 'active' AND last_seq = ?
`, checkpoint.LastSeq, unixMs(updatedAt), assignmentID, launchID, processID, checkpoint.ExpectedLastSeq)
	if err != nil {
		return fmt.Errorf("checkpoint workspace agent runner process: %w", err)
	}
	return requireAgentRunnerProcessMutation(result)
}

func (s *SQLiteStore) ExitRunnerProcess(
	ctx context.Context,
	exit agentdaemon.RunnerProcessExit,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	assignmentID, launchID, processID, err := normalizeAgentRunnerProcessExit(exit)
	if err != nil {
		return err
	}
	if !validAgentRunnerProcessSequenceCursor(exit.ExpectedLastSeq) ||
		!validAgentRunnerProcessSequence(exit.LastSeq) ||
		exit.LastSeq <= exit.ExpectedLastSeq {
		return errors.New("workspace agent runner process exit sequence is invalid")
	}
	if _, err := normalizeAgentRunnerProcessTime(exit.ExitedAt); err != nil {
		return fmt.Errorf("workspace agent runner process exit timestamp is invalid: %w", err)
	}

	result, err := s.db.ExecContext(ctx, `
DELETE FROM workspace_agent_runner_processes
WHERE workspace_id = ? AND launch_id = ? AND process_id = ?
  AND state = 'active' AND last_seq = ?
`, assignmentID, launchID, processID, exit.ExpectedLastSeq)
	if err != nil {
		return fmt.Errorf("exit workspace agent runner process: %w", err)
	}
	return requireAgentRunnerProcessMutation(result)
}

func (s *SQLiteStore) ListAgentRunnerProcesses(
	ctx context.Context,
	workspaceID string,
) ([]agentdaemon.RunnerProcessRegistryRecord, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("workspace database is not initialized")
	}
	workspaceID, err := normalizeAgentRunnerProcessIdentifier(
		"workspace id",
		workspaceID,
		maxAgentRunnerProcessAssignmentBytes,
	)
	if err != nil {
		return nil, err
	}
	if err := s.ensureWorkspaceExists(ctx, workspaceID); err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
SELECT workspace_id, launch_id, agent_session_id, provider, process_id,
       state, last_seq, created_at_unix_ms, updated_at_unix_ms
FROM workspace_agent_runner_processes
WHERE workspace_id = ?
ORDER BY updated_at_unix_ms DESC, launch_id ASC
LIMIT ?
`, workspaceID, maxAgentRunnerProcessListRecords+1)
	if err != nil {
		return nil, fmt.Errorf("list workspace agent runner processes: %w", err)
	}
	defer rows.Close()

	result := make([]agentdaemon.RunnerProcessRegistryRecord, 0)
	for rows.Next() {
		if len(result) >= maxAgentRunnerProcessListRecords {
			return nil, errors.New("stored workspace agent runner process count exceeds list limit")
		}
		record, err := scanAgentRunnerProcessRecord(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, record)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workspace agent runner processes: %w", err)
	}
	return result, nil
}

// DeleteSettledRunnerProcess removes only the exact durable snapshot whose
// generation runnerd has already sealed. Every stored field participates in
// the CAS so a concurrent activation, checkpoint, replacement, or otherwise
// changed record cannot be deleted using stale settlement evidence.
func (s *SQLiteStore) DeleteSettledRunnerProcess(
	ctx context.Context,
	record agentdaemon.RunnerProcessRegistryRecord,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	if err := validateStoredAgentRunnerProcessRecord(record); err != nil {
		return err
	}
	createdAt, err := normalizeAgentRunnerProcessTime(record.CreatedAt)
	if err != nil || !createdAt.Equal(record.CreatedAt) {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	updatedAt, err := normalizeAgentRunnerProcessTime(record.UpdatedAt)
	if err != nil || !updatedAt.Equal(record.UpdatedAt) {
		return ErrAgentRunnerProcessStoredValueInvalid
	}

	result, err := s.db.ExecContext(ctx, `
DELETE FROM workspace_agent_runner_processes
WHERE workspace_id = ? AND launch_id = ? AND agent_session_id = ?
  AND provider = ? AND process_id = ? AND state = ? AND last_seq = ?
  AND created_at_unix_ms = ? AND updated_at_unix_ms = ?
`,
		record.AssignmentID,
		record.LaunchID,
		record.AgentSessionID,
		record.Provider,
		record.ProcessID,
		string(record.State),
		record.LastSeq,
		unixMs(createdAt),
		unixMs(updatedAt),
	)
	if err != nil {
		return fmt.Errorf("delete settled workspace agent runner process: %w", err)
	}
	return requireAgentRunnerProcessMutation(result)
}

func (s *SQLiteStore) ValidateAgentRunnerProcessWorkspace(
	ctx context.Context,
	workspaceID string,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, err := normalizeAgentRunnerProcessIdentifier(
		"workspace id",
		workspaceID,
		maxAgentRunnerProcessAssignmentBytes,
	)
	if err != nil {
		return err
	}
	if err := s.ensureWorkspaceExists(ctx, workspaceID); err != nil {
		return err
	}
	var present int
	err = s.db.QueryRowContext(ctx, `
SELECT 1
FROM workspace_agent_runner_processes
WHERE workspace_id <> ?
LIMIT 1
`, workspaceID).Scan(&present)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("validate workspace agent runner process ownership: %w", err)
	}
	return ErrAgentRunnerProcessWorkspaceConflict
}

func normalizeAgentRunnerProcessReservation(
	reservation agentdaemon.RunnerProcessReservation,
) (assignmentID, agentSessionID, provider, launchID string, err error) {
	assignmentID, err = normalizeAgentRunnerProcessIdentifier(
		"assignment id",
		reservation.AssignmentID,
		maxAgentRunnerProcessAssignmentBytes,
	)
	if err != nil {
		return "", "", "", "", err
	}
	agentSessionID, err = normalizeAgentRunnerProcessIdentifier(
		"agent session id",
		reservation.AgentSessionID,
		maxAgentRunnerProcessSessionIDBytes,
	)
	if err != nil {
		return "", "", "", "", err
	}
	provider, err = normalizeAgentRunnerProcessIdentifier(
		"provider",
		reservation.Provider,
		maxAgentRunnerProcessProviderBytes,
	)
	if err != nil {
		return "", "", "", "", err
	}
	launchID, err = normalizeAgentRunnerProcessIdentifier(
		"launch id",
		reservation.LaunchID,
		maxAgentRunnerProcessLaunchIDBytes,
	)
	if err != nil {
		return "", "", "", "", err
	}
	return assignmentID, agentSessionID, provider, launchID, nil
}

func normalizeAgentRunnerProcessActivation(
	activation agentdaemon.RunnerProcessActivation,
) (assignmentID, launchID, agentSessionID, provider string, err error) {
	assignmentID, agentSessionID, provider, launchID, err = normalizeAgentRunnerProcessReservation(agentdaemon.RunnerProcessReservation{
		AssignmentID:   activation.AssignmentID,
		AgentSessionID: activation.AgentSessionID,
		Provider:       activation.Provider,
		LaunchID:       activation.LaunchID,
	})
	if err != nil {
		return "", "", "", "", err
	}
	return assignmentID, launchID, agentSessionID, provider, nil
}

func normalizeAgentRunnerProcessCheckpoint(
	checkpoint agentdaemon.RunnerProcessCheckpoint,
) (assignmentID, launchID, processID string, err error) {
	assignmentID, err = normalizeAgentRunnerProcessIdentifier(
		"assignment id",
		checkpoint.AssignmentID,
		maxAgentRunnerProcessAssignmentBytes,
	)
	if err != nil {
		return "", "", "", err
	}
	launchID, err = normalizeAgentRunnerProcessIdentifier(
		"launch id",
		checkpoint.LaunchID,
		maxAgentRunnerProcessLaunchIDBytes,
	)
	if err != nil {
		return "", "", "", err
	}
	processID = checkpoint.ProcessID
	if err := executionbackend.ValidateProcessID(processID); err != nil {
		return "", "", "", fmt.Errorf("workspace agent runner process id is invalid: %w", err)
	}
	return assignmentID, launchID, processID, nil
}

func normalizeAgentRunnerProcessExit(
	exit agentdaemon.RunnerProcessExit,
) (assignmentID, launchID, processID string, err error) {
	return normalizeAgentRunnerProcessCheckpoint(agentdaemon.RunnerProcessCheckpoint{
		AssignmentID: exit.AssignmentID,
		LaunchID:     exit.LaunchID,
		ProcessID:    exit.ProcessID,
	})
}

func normalizeAgentRunnerProcessIdentifier(
	field string,
	value string,
	maxBytes int,
) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > maxBytes ||
		!utf8.ValidString(value) || agentRunnerProcessContainsControl(value) {
		return "", fmt.Errorf("workspace agent runner process %s is invalid", field)
	}
	return value, nil
}

func normalizeAgentRunnerProcessTime(value time.Time) (time.Time, error) {
	if value.IsZero() {
		return time.Time{}, errors.New("workspace agent runner process timestamp is required")
	}
	millis := value.UTC().UnixMilli()
	if millis < 0 || millis > maxAgentRunnerProcessUnixMillis {
		return time.Time{}, errors.New("workspace agent runner process timestamp is invalid")
	}
	return time.UnixMilli(millis).UTC(), nil
}

func validAgentRunnerProcessSequence(value int64) bool {
	return value > 0 && value <= maxAgentRunnerProcessSeq
}

func validAgentRunnerProcessSequenceCursor(value int64) bool {
	return value >= 0 && value <= maxAgentRunnerProcessSeq
}

func agentRunnerProcessContainsControl(value string) bool {
	for _, char := range value {
		if unicode.IsControl(char) {
			return true
		}
	}
	return false
}

func scanAgentRunnerProcessRecord(scanner interface{ Scan(...any) error }) (agentdaemon.RunnerProcessRegistryRecord, error) {
	var record agentdaemon.RunnerProcessRegistryRecord
	var state string
	var createdAt, updatedAt int64
	if err := scanner.Scan(
		&record.AssignmentID,
		&record.LaunchID,
		&record.AgentSessionID,
		&record.Provider,
		&record.ProcessID,
		&state,
		&record.LastSeq,
		&createdAt,
		&updatedAt,
	); err != nil {
		return agentdaemon.RunnerProcessRegistryRecord{}, fmt.Errorf("scan workspace agent runner process: %w", err)
	}
	record.State = agentdaemon.RunnerProcessRegistryState(state)
	record.CreatedAt = time.UnixMilli(createdAt).UTC()
	record.UpdatedAt = time.UnixMilli(updatedAt).UTC()

	if err := validateStoredAgentRunnerProcessRecord(record); err != nil {
		return agentdaemon.RunnerProcessRegistryRecord{}, err
	}
	return record, nil
}

func validateStoredAgentRunnerProcessRecord(record agentdaemon.RunnerProcessRegistryRecord) error {
	if _, err := normalizeAgentRunnerProcessIdentifier("assignment id", record.AssignmentID, maxAgentRunnerProcessAssignmentBytes); err != nil {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if _, err := normalizeAgentRunnerProcessIdentifier("agent session id", record.AgentSessionID, maxAgentRunnerProcessSessionIDBytes); err != nil {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if _, err := normalizeAgentRunnerProcessIdentifier("provider", record.Provider, maxAgentRunnerProcessProviderBytes); err != nil {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if _, err := normalizeAgentRunnerProcessIdentifier("launch id", record.LaunchID, maxAgentRunnerProcessLaunchIDBytes); err != nil {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if record.State != agentdaemon.RunnerProcessRegistryStateReserved &&
		record.State != agentdaemon.RunnerProcessRegistryStateActive {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if record.State == agentdaemon.RunnerProcessRegistryStateReserved && record.ProcessID != "" {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if record.State == agentdaemon.RunnerProcessRegistryStateReserved && record.LastSeq != 0 {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if record.State == agentdaemon.RunnerProcessRegistryStateActive {
		if record.ProcessID == "" {
			return ErrAgentRunnerProcessStoredValueInvalid
		}
		if err := executionbackend.ValidateProcessID(record.ProcessID); err != nil {
			return ErrAgentRunnerProcessStoredValueInvalid
		}
	}
	if !validAgentRunnerProcessSequenceCursor(record.LastSeq) {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	if record.UpdatedAt.Before(record.CreatedAt) {
		return ErrAgentRunnerProcessStoredValueInvalid
	}
	return nil
}

func requireAgentRunnerProcessMutation(result sql.Result) error {
	rowsAffected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("workspace agent runner process mutation rows: %w", err)
	}
	if rowsAffected != 1 {
		return ErrAgentRunnerProcessConflict
	}
	return nil
}
