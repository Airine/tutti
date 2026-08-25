package agent

import (
	"context"
	"strings"
)

func (s *Service) ListGitBranches(ctx context.Context, workspaceID string, agentSessionID string) (GitBranches, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	agentSessionID = strings.TrimSpace(agentSessionID)
	if workspaceID == "" || agentSessionID == "" {
		return GitBranches{}, ErrInvalidArgument
	}
	session, err := s.get(ctx, workspaceID, agentSessionID, false)
	if err != nil {
		return GitBranches{}, err
	}
	backend, err := s.gitBackend()
	if err != nil {
		return GitBranches{}, err
	}
	return backend.ListBranches(ctx, GitExecutionScope{
		WorkspaceID: workspaceID,
		CWD:         session.Cwd,
	})
}

// ListGitBranchesForPath lists git branches for a workspace working
// directory before any agent session exists (e.g. the empty-hero composer's
// selected project path). Local execution mirrors the graceful degradation of
// the session-scoped path: a non-git or missing directory yields an empty result.
func (s *Service) ListGitBranchesForPath(ctx context.Context, workspaceID string, workingDirectory string) (GitBranches, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	workingDirectory, err := normalizeGitExecutionCWD(workingDirectory)
	if workspaceID == "" || err != nil {
		return GitBranches{}, ErrInvalidArgument
	}
	if err := s.validateWorkspaceAccess(workspaceID); err != nil {
		return GitBranches{}, err
	}
	backend, err := s.gitBackend()
	if err != nil {
		return GitBranches{}, err
	}
	return backend.ListBranches(ctx, GitExecutionScope{
		WorkspaceID: workspaceID,
		CWD:         workingDirectory,
	})
}
