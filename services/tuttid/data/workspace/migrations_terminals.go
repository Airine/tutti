package workspace

import (
	"context"
	"fmt"
	"time"
)

func (s *SQLiteStore) applyWorkspaceTerminalsV1(ctx context.Context) error {
	applied, err := s.hasMigration(ctx, schemaMigrationWorkspaceTerminalsV1)
	if err != nil {
		return err
	}
	if applied {
		return nil
	}

	now := unixMs(time.Now().UTC())
	_, err = s.db.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS workspace_terminal_runtimes (
  terminal_id TEXT PRIMARY KEY
    CHECK (length(CAST(terminal_id AS BLOB)) BETWEEN 1 AND 128),
  workspace_id TEXT NOT NULL
    CHECK (length(CAST(workspace_id AS BLOB)) BETWEEN 1 AND 128),
  runner_pty_id TEXT NOT NULL
    CHECK (length(CAST(runner_pty_id AS BLOB)) BETWEEN 1 AND 256),
  cwd TEXT NOT NULL
    CHECK (length(CAST(cwd AS BLOB)) BETWEEN 1 AND 4096),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 128),
  profile_id TEXT CHECK (
    profile_id IS NULL OR length(CAST(profile_id AS BLOB)) BETWEEN 1 AND 128
  ),
  runtime_kind TEXT NOT NULL CHECK (runtime_kind = 'vm'),
  state TEXT NOT NULL CHECK (state IN ('active', 'exited', 'failed')),
  cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 65535),
  rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 65535),
  last_seq INTEGER NOT NULL DEFAULT 0
    CHECK (last_seq BETWEEN 0 AND 9007199254740991),
  created_at_unix_ms INTEGER NOT NULL
    CHECK (created_at_unix_ms BETWEEN 0 AND 253402300799999),
  updated_at_unix_ms INTEGER NOT NULL
    CHECK (
      updated_at_unix_ms BETWEEN created_at_unix_ms AND 253402300799999
    ),
  ended_at_unix_ms INTEGER CHECK (
    ended_at_unix_ms IS NULL OR
    ended_at_unix_ms BETWEEN created_at_unix_ms AND 253402300799999
  ),
  last_error TEXT CHECK (
    last_error IS NULL OR last_error IN (
      'terminal process exited unsuccessfully',
      'terminal execution stream closed before an exit frame'
    )
  ),
  exit_code INTEGER CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  exit_signal TEXT CHECK (
    exit_signal IS NULL OR exit_signal IN (
      'SIGABRT', 'SIGALRM', 'SIGHUP', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGTERM'
    )
  ),
  CHECK (
    (
      state = 'active' AND ended_at_unix_ms IS NULL AND
      last_error IS NULL AND exit_code IS NULL AND exit_signal IS NULL
    ) OR (
      state = 'exited' AND ended_at_unix_ms IS NOT NULL AND
      updated_at_unix_ms = ended_at_unix_ms AND last_error IS NULL AND
      exit_signal IS NULL AND (exit_code IS NULL OR exit_code = 0)
    ) OR (
      state = 'failed' AND ended_at_unix_ms IS NOT NULL AND
      updated_at_unix_ms = ended_at_unix_ms AND last_error IS NOT NULL AND (
        (
          last_error = 'terminal execution stream closed before an exit frame' AND
          exit_code IS NULL AND exit_signal IS NULL
        ) OR (
          last_error = 'terminal process exited unsuccessfully'
        )
      )
    )
  ),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_terminal_runtimes_workspace_updated
  ON workspace_terminal_runtimes(workspace_id, updated_at_unix_ms DESC, terminal_id ASC);

CREATE TABLE IF NOT EXISTS workspace_terminal_output_chunks (
  terminal_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 1048576),
  PRIMARY KEY (terminal_id, seq),
  FOREIGN KEY (terminal_id) REFERENCES workspace_terminal_runtimes(terminal_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_terminal_output_chunks_terminal_seq
  ON workspace_terminal_output_chunks(terminal_id, seq ASC);

INSERT OR IGNORE INTO tuttid_schema_migrations (id, applied_at_unix_ms)
  VALUES (?, ?);
`, schemaMigrationWorkspaceTerminalsV1, now)
	if err != nil {
		return fmt.Errorf("migrate workspace database terminals v1: %w", err)
	}
	return nil
}
