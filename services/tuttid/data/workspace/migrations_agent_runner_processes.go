package workspace

import (
	"context"
	"fmt"
	"time"
)

func (s *SQLiteStore) applyWorkspaceAgentRunnerProcessesV1(ctx context.Context) error {
	applied, err := s.hasMigration(ctx, schemaMigrationWorkspaceAgentRunnerProcessesV1)
	if err != nil {
		return err
	}
	if applied {
		return nil
	}

	now := unixMs(time.Now().UTC())
	_, err = s.db.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS workspace_agent_runner_processes (
  workspace_id TEXT NOT NULL
    CHECK (length(CAST(workspace_id AS BLOB)) BETWEEN 1 AND 128),
  launch_id TEXT NOT NULL
    CHECK (length(CAST(launch_id AS BLOB)) BETWEEN 1 AND 128),
  agent_session_id TEXT NOT NULL
    CHECK (length(CAST(agent_session_id AS BLOB)) BETWEEN 1 AND 128),
  provider TEXT NOT NULL
    CHECK (length(CAST(provider AS BLOB)) BETWEEN 1 AND 64),
  process_id TEXT NOT NULL
    CHECK (length(CAST(process_id AS BLOB)) BETWEEN 0 AND 256),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'active')),
  last_seq INTEGER NOT NULL
    CHECK (last_seq BETWEEN 0 AND 9007199254740991),
  created_at_unix_ms INTEGER NOT NULL
    CHECK (created_at_unix_ms BETWEEN 0 AND 253402300799999),
  updated_at_unix_ms INTEGER NOT NULL
    CHECK (
      updated_at_unix_ms BETWEEN created_at_unix_ms AND 253402300799999
    ),
  CHECK (
    (state = 'reserved' AND process_id = '' AND last_seq = 0) OR
    (state = 'active' AND process_id <> '')
  ),
  PRIMARY KEY (workspace_id, launch_id),
  UNIQUE (workspace_id, agent_session_id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_agent_runner_processes_workspace_updated
  ON workspace_agent_runner_processes(workspace_id, updated_at_unix_ms DESC, launch_id ASC);

INSERT OR IGNORE INTO tuttid_schema_migrations (id, applied_at_unix_ms)
  VALUES (?, ?);
`, schemaMigrationWorkspaceAgentRunnerProcessesV1, now)
	if err != nil {
		return fmt.Errorf("migrate workspace database for agent runner processes v1: %w", err)
	}
	return nil
}
