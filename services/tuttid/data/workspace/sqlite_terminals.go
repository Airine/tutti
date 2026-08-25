package workspace

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

const (
	maxTerminalRuntimeIDBytes         = 128
	maxTerminalRunnerPTYIDBytes       = 256
	maxTerminalRuntimeCWDBytes        = 4096
	maxTerminalRuntimeTitleRunes      = 128
	maxTerminalRuntimeProfileIDBytes  = 128
	maxTerminalRuntimeErrorBytes      = 256
	maxTerminalRuntimeSignalBytes     = 32
	maxTerminalRuntimeDimension       = 65_535
	maxTerminalRuntimeSequence        = executionbackend.MaxSequence
	maxTerminalRuntimeExitCode        = 255
	maxTerminalRuntimeOutputBytes     = 1 << 20
	maxTerminalRuntimeRecoveryRecords = 1_024
	maxTerminalRuntimeRecoveryFrames  = 10_000
	maxTerminalRuntimeRecoveryBytes   = 16 << 20
	maxTerminalRuntimeUnixMillis      = int64(253_402_300_799_999)
)

func validTerminalRuntimeSequence(value int64) bool {
	return value > 0 && value <= maxTerminalRuntimeSequence
}

func validTerminalRuntimeSequenceCursor(value int64) bool {
	return value >= 0 && value <= maxTerminalRuntimeSequence
}

var (
	ErrTerminalRuntimeNotFound           = errors.New("workspace terminal runtime not found")
	ErrTerminalRuntimeCheckpointConflict = errors.New("workspace terminal runtime checkpoint conflict")
	ErrTerminalRuntimeStateConflict      = errors.New("workspace terminal runtime state conflict")
)

type TerminalRuntimeCheckpoint struct {
	WorkspaceID       string
	TerminalID        string
	ExpectedLastSeq   int64
	LastSeq           int64
	Output            *workspacebiz.TerminalRuntimeOutputChunk
	UpdatedAt         time.Time
	MaxRetainedFrames int
	MaxRetainedBytes  int
}

type TerminalRuntimeResize struct {
	WorkspaceID string
	TerminalID  string
	Cols        int
	Rows        int
	UpdatedAt   time.Time
}

type TerminalRuntimeEnd struct {
	WorkspaceID     string
	TerminalID      string
	ExpectedLastSeq int64
	State           workspacebiz.TerminalRuntimeState
	EndedAt         time.Time
	LastError       *string
	ExitCode        *int
	ExitSignal      *string
}

func (s *SQLiteStore) CreateTerminalRuntime(
	ctx context.Context,
	record workspacebiz.TerminalRuntimeRecord,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	record, err := normalizeTerminalRuntimeRecord(record)
	if err != nil {
		return err
	}
	if record.State != workspacebiz.TerminalRuntimeStateActive || record.LastSeq != 0 ||
		record.EndedAt != nil || record.LastError != nil || record.ExitCode != nil || record.ExitSignal != nil {
		return errors.New("new workspace terminal runtime must be active at sequence zero")
	}
	if err := s.ensureWorkspaceExists(ctx, record.WorkspaceID); err != nil {
		return err
	}

	_, err = s.db.ExecContext(ctx, `
INSERT INTO workspace_terminal_runtimes (
  terminal_id, workspace_id, runner_pty_id, cwd, title, profile_id,
  runtime_kind, state, cols, rows, last_seq, created_at_unix_ms,
  updated_at_unix_ms, ended_at_unix_ms, last_error, exit_code, exit_signal
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)
`, record.TerminalID, record.WorkspaceID, record.RunnerPTYID, record.CWD,
		record.Title, nullableString(record.ProfileID), record.RuntimeKind,
		string(record.State), record.Cols, record.Rows, record.LastSeq,
		unixMs(record.CreatedAt), unixMs(record.UpdatedAt))
	if err != nil {
		return fmt.Errorf("create workspace terminal runtime: %w", err)
	}
	return nil
}

func (s *SQLiteStore) ListTerminalRuntimes(
	ctx context.Context,
	workspaceID string,
) ([]workspacebiz.TerminalRuntimeRecord, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("workspace database is not initialized")
	}
	workspaceID, err := normalizeTerminalRuntimeIdentifier("workspace id", workspaceID)
	if err != nil {
		return nil, err
	}
	if err := s.ensureWorkspaceExists(ctx, workspaceID); err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
SELECT terminal_id, workspace_id, runner_pty_id, cwd, title, profile_id,
       runtime_kind, state, cols, rows, last_seq, created_at_unix_ms,
       updated_at_unix_ms, ended_at_unix_ms, last_error, exit_code, exit_signal
FROM workspace_terminal_runtimes
WHERE workspace_id = ?
ORDER BY created_at_unix_ms ASC, terminal_id ASC
LIMIT ?
`, workspaceID, maxTerminalRuntimeRecoveryRecords+1)
	if err != nil {
		return nil, fmt.Errorf("list workspace terminal runtimes: %w", err)
	}
	defer rows.Close()

	result := make([]workspacebiz.TerminalRuntimeRecord, 0)
	for rows.Next() {
		if len(result) >= maxTerminalRuntimeRecoveryRecords {
			return nil, errors.New("stored workspace terminal runtime count exceeds recovery limit")
		}
		record, err := scanTerminalRuntimeRecord(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, record)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workspace terminal runtimes: %w", err)
	}
	return result, nil
}

// ValidateTerminalRuntimeWorkspace prevents a fixed-assignment daemon from
// silently mounting terminal state that belongs to another assignment. The
// error deliberately omits the stored workspace identifier.
func (s *SQLiteStore) ValidateTerminalRuntimeWorkspace(
	ctx context.Context,
	workspaceID string,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, err := normalizeTerminalRuntimeIdentifier("workspace id", workspaceID)
	if err != nil {
		return err
	}
	if err := s.ensureWorkspaceExists(ctx, workspaceID); err != nil {
		return err
	}
	var present int
	err = s.db.QueryRowContext(ctx, `
SELECT 1
FROM workspace_terminal_runtimes
WHERE workspace_id <> ?
LIMIT 1
`, workspaceID).Scan(&present)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("validate workspace terminal runtime ownership: %w", err)
	}
	return ErrTerminalRuntimeWorkspaceConflict
}

func (s *SQLiteStore) ListTerminalRuntimeOutput(
	ctx context.Context,
	workspaceID string,
	terminalID string,
) ([]workspacebiz.TerminalRuntimeOutputChunk, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("workspace database is not initialized")
	}
	workspaceID, terminalID, err := normalizeTerminalRuntimeKey(workspaceID, terminalID)
	if err != nil {
		return nil, err
	}
	runtimeRecord, err := s.getTerminalRuntimeRecord(ctx, workspaceID, terminalID)
	if err != nil {
		return nil, err
	}

	rows, err := s.db.QueryContext(ctx, `
SELECT seq, data
FROM workspace_terminal_output_chunks
WHERE terminal_id = ?
ORDER BY seq ASC
LIMIT ?
`, terminalID, maxTerminalRuntimeRecoveryFrames+1)
	if err != nil {
		return nil, fmt.Errorf("list workspace terminal output: %w", err)
	}
	defer rows.Close()

	result := make([]workspacebiz.TerminalRuntimeOutputChunk, 0)
	var previousSeq int64
	totalBytes := 0
	for rows.Next() {
		var seq int64
		var data []byte
		if err := rows.Scan(&seq, &data); err != nil {
			return nil, fmt.Errorf("scan workspace terminal output: %w", err)
		}
		if !validTerminalRuntimeSequence(seq) || seq <= previousSeq ||
			seq > runtimeRecord.LastSeq || len(data) == 0 ||
			len(data) > maxTerminalRuntimeOutputBytes ||
			len(result) >= maxTerminalRuntimeRecoveryFrames ||
			totalBytes > maxTerminalRuntimeRecoveryBytes-len(data) {
			return nil, errors.New("stored workspace terminal output is invalid")
		}
		previousSeq = seq
		totalBytes += len(data)
		result = append(result, workspacebiz.TerminalRuntimeOutputChunk{
			WorkspaceID: workspaceID,
			TerminalID:  terminalID,
			Seq:         seq,
			Data:        string(data),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate workspace terminal output: %w", err)
	}
	return result, nil
}

func (s *SQLiteStore) CheckpointTerminalRuntime(
	ctx context.Context,
	checkpoint TerminalRuntimeCheckpoint,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, terminalID, err := normalizeTerminalRuntimeKey(
		checkpoint.WorkspaceID,
		checkpoint.TerminalID,
	)
	if err != nil {
		return err
	}
	if !validTerminalRuntimeSequenceCursor(checkpoint.ExpectedLastSeq) ||
		!validTerminalRuntimeSequence(checkpoint.LastSeq) ||
		checkpoint.LastSeq <= checkpoint.ExpectedLastSeq {
		return errors.New("workspace terminal checkpoint sequence is invalid")
	}
	if checkpoint.MaxRetainedFrames <= 0 ||
		checkpoint.MaxRetainedFrames > maxTerminalRuntimeRecoveryFrames ||
		checkpoint.MaxRetainedBytes <= 0 ||
		checkpoint.MaxRetainedBytes > maxTerminalRuntimeRecoveryBytes {
		return errors.New("workspace terminal checkpoint retention is invalid")
	}
	updatedAt, err := normalizeTerminalRuntimeTime("updated at", checkpoint.UpdatedAt)
	if err != nil {
		return err
	}
	if checkpoint.Output != nil {
		if checkpoint.Output.WorkspaceID != workspaceID ||
			checkpoint.Output.TerminalID != terminalID ||
			checkpoint.Output.Seq != checkpoint.LastSeq ||
			checkpoint.Output.Data == "" ||
			len(checkpoint.Output.Data) > maxTerminalRuntimeOutputBytes {
			return errors.New("workspace terminal checkpoint output is invalid")
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin workspace terminal checkpoint: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	result, err := tx.ExecContext(ctx, `
UPDATE workspace_terminal_runtimes
SET last_seq = ?, updated_at_unix_ms = MAX(updated_at_unix_ms, ?)
WHERE workspace_id = ? AND terminal_id = ? AND state = 'active' AND last_seq = ?
`, checkpoint.LastSeq, unixMs(updatedAt), workspaceID, terminalID,
		checkpoint.ExpectedLastSeq)
	if err != nil {
		return fmt.Errorf("checkpoint workspace terminal runtime: %w", err)
	}
	rowsAffected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("checkpoint workspace terminal runtime rows: %w", err)
	}
	if rowsAffected != 1 {
		return ErrTerminalRuntimeCheckpointConflict
	}

	if checkpoint.Output != nil {
		if _, err := tx.ExecContext(ctx, `
INSERT INTO workspace_terminal_output_chunks (terminal_id, seq, data)
VALUES (?, ?, ?)
`, terminalID, checkpoint.Output.Seq, []byte(checkpoint.Output.Data)); err != nil {
			return fmt.Errorf("append workspace terminal output: %w", err)
		}
	}
	if err := pruneTerminalRuntimeOutput(
		ctx,
		tx,
		terminalID,
		checkpoint.MaxRetainedFrames,
		checkpoint.MaxRetainedBytes,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit workspace terminal checkpoint: %w", err)
	}
	return nil
}

func (s *SQLiteStore) ResizeTerminalRuntime(
	ctx context.Context,
	resize TerminalRuntimeResize,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, terminalID, err := normalizeTerminalRuntimeKey(resize.WorkspaceID, resize.TerminalID)
	if err != nil {
		return err
	}
	if resize.Cols <= 0 || resize.Cols > maxTerminalRuntimeDimension ||
		resize.Rows <= 0 || resize.Rows > maxTerminalRuntimeDimension {
		return errors.New("workspace terminal runtime size is invalid")
	}
	updatedAt, err := normalizeTerminalRuntimeTime("updated at", resize.UpdatedAt)
	if err != nil {
		return err
	}
	result, err := s.db.ExecContext(ctx, `
UPDATE workspace_terminal_runtimes
SET cols = ?, rows = ?, updated_at_unix_ms = MAX(updated_at_unix_ms, ?)
WHERE workspace_id = ? AND terminal_id = ? AND state = 'active'
`, resize.Cols, resize.Rows, unixMs(updatedAt), workspaceID, terminalID)
	if err != nil {
		return fmt.Errorf("resize workspace terminal runtime: %w", err)
	}
	return requireTerminalRuntimeMutation(result)
}

func (s *SQLiteStore) EndTerminalRuntime(
	ctx context.Context,
	end TerminalRuntimeEnd,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, terminalID, err := normalizeTerminalRuntimeKey(end.WorkspaceID, end.TerminalID)
	if err != nil {
		return err
	}
	if !validTerminalRuntimeSequenceCursor(end.ExpectedLastSeq) ||
		(end.State != workspacebiz.TerminalRuntimeStateExited &&
			end.State != workspacebiz.TerminalRuntimeStateFailed) {
		return errors.New("workspace terminal runtime end state is invalid")
	}
	endedAt, err := normalizeTerminalRuntimeTime("ended at", end.EndedAt)
	if err != nil {
		return err
	}
	lastError, err := normalizeOptionalTerminalRuntimeText(
		"last error",
		end.LastError,
		maxTerminalRuntimeErrorBytes,
	)
	if err != nil {
		return err
	}
	exitSignal, err := normalizeOptionalTerminalRuntimeText(
		"exit signal",
		end.ExitSignal,
		maxTerminalRuntimeSignalBytes,
	)
	if err != nil {
		return err
	}
	if err := validateTerminalRuntimeCompletion(
		end.State,
		lastError,
		end.ExitCode,
		exitSignal,
	); err != nil {
		return err
	}
	result, err := s.db.ExecContext(ctx, `
UPDATE workspace_terminal_runtimes
SET state = ?,
    ended_at_unix_ms = MAX(created_at_unix_ms, updated_at_unix_ms, ?),
    updated_at_unix_ms = MAX(created_at_unix_ms, updated_at_unix_ms, ?),
    last_error = ?, exit_code = ?, exit_signal = ?
WHERE workspace_id = ? AND terminal_id = ? AND state = 'active' AND last_seq = ?
`, string(end.State), unixMs(endedAt), unixMs(endedAt), nullableString(lastError),
		nullableInt(end.ExitCode), nullableString(exitSignal), workspaceID, terminalID,
		end.ExpectedLastSeq)
	if err != nil {
		return fmt.Errorf("end workspace terminal runtime: %w", err)
	}
	return requireTerminalRuntimeMutation(result)
}

func (s *SQLiteStore) DeleteTerminalRuntime(
	ctx context.Context,
	workspaceID string,
	terminalID string,
) error {
	if s == nil || s.db == nil {
		return errors.New("workspace database is not initialized")
	}
	workspaceID, terminalID, err := normalizeTerminalRuntimeKey(workspaceID, terminalID)
	if err != nil {
		return err
	}
	result, err := s.db.ExecContext(ctx, `
DELETE FROM workspace_terminal_runtimes
WHERE workspace_id = ? AND terminal_id = ?
`, workspaceID, terminalID)
	if err != nil {
		return fmt.Errorf("delete workspace terminal runtime: %w", err)
	}
	rowsAffected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("delete workspace terminal runtime rows: %w", err)
	}
	if rowsAffected == 0 {
		return ErrTerminalRuntimeNotFound
	}
	return nil
}

func pruneTerminalRuntimeOutput(
	ctx context.Context,
	tx *sql.Tx,
	terminalID string,
	maxFrames int,
	maxBytes int,
) error {
	rows, err := tx.QueryContext(ctx, `
SELECT seq, length(data)
FROM workspace_terminal_output_chunks
WHERE terminal_id = ?
ORDER BY seq DESC
`, terminalID)
	if err != nil {
		return fmt.Errorf("query workspace terminal output retention: %w", err)
	}
	defer rows.Close()

	frames := 0
	bytes := 0
	var deleteThroughSeq *int64
	for rows.Next() {
		var seq int64
		var size int
		if err := rows.Scan(&seq, &size); err != nil {
			return fmt.Errorf("scan workspace terminal output retention: %w", err)
		}
		if !validTerminalRuntimeSequence(seq) || size <= 0 || size > maxTerminalRuntimeOutputBytes {
			return errors.New("stored workspace terminal output retention metadata is invalid")
		}
		frames++
		bytes += size
		if frames > maxFrames || bytes > maxBytes {
			deleteThroughSeq = &seq
			break
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate workspace terminal output retention: %w", err)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("close workspace terminal output retention: %w", err)
	}
	if deleteThroughSeq == nil {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM workspace_terminal_output_chunks
WHERE terminal_id = ? AND seq <= ?
`, terminalID, *deleteThroughSeq); err != nil {
		return fmt.Errorf("prune workspace terminal output: %w", err)
	}
	return nil
}

func (s *SQLiteStore) getTerminalRuntimeRecord(
	ctx context.Context,
	workspaceID string,
	terminalID string,
) (workspacebiz.TerminalRuntimeRecord, error) {
	row := s.db.QueryRowContext(ctx, `
SELECT terminal_id, workspace_id, runner_pty_id, cwd, title, profile_id,
       runtime_kind, state, cols, rows, last_seq, created_at_unix_ms,
       updated_at_unix_ms, ended_at_unix_ms, last_error, exit_code, exit_signal
FROM workspace_terminal_runtimes
WHERE workspace_id = ? AND terminal_id = ?
`, workspaceID, terminalID)
	record, err := scanTerminalRuntimeRecord(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return workspacebiz.TerminalRuntimeRecord{}, ErrTerminalRuntimeNotFound
		}
		return workspacebiz.TerminalRuntimeRecord{}, err
	}
	return record, nil
}

func requireTerminalRuntimeMutation(result sql.Result) error {
	rowsAffected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("workspace terminal runtime mutation rows: %w", err)
	}
	if rowsAffected != 1 {
		return ErrTerminalRuntimeStateConflict
	}
	return nil
}

func nullableString(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func nullableInt(value *int) any {
	if value == nil {
		return nil
	}
	return *value
}

func nullableStringPointer(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	result := value.String
	return &result
}

func nullableIntPointer(value sql.NullInt64) *int {
	if !value.Valid {
		return nil
	}
	result := int(value.Int64)
	return &result
}

func nullableTimePointer(value sql.NullInt64) *time.Time {
	if !value.Valid {
		return nil
	}
	result := time.UnixMilli(value.Int64).UTC()
	return &result
}
