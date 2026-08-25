package main

import (
	"context"
	"errors"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

type daemonAgentRunnerReconciliationRegistry struct {
	workspacedata.AgentRunnerProcessStore
}

func (daemonAgentRunnerReconciliationRegistry) RunnerProcessReconciliationConflict(err error) bool {
	return errors.Is(err, workspacedata.ErrAgentRunnerProcessConflict)
}

// reconcileFixedAssignmentAgentRunnerProcesses is the composition adapter for
// the package-owned Agent runner reconciliation workflow. It maps persistence
// sentinels into that package's narrow contract and maps its sanitized outcome
// back to the fixed-daemon startup errors.
func reconcileFixedAssignmentAgentRunnerProcesses(
	ctx context.Context,
	store workspacedata.AgentRunnerProcessStore,
	transport agentdaemon.RunnerBackedProcessTransport,
	assignmentID string,
) error {
	if isNilDaemonDependency(store) {
		return errDaemonAgentProcessStoreRequired
	}
	if isNilDaemonDependency(transport) {
		return errDaemonRunnerProcessRequired
	}

	err := agentdaemon.ReconcileRunnerProcesses(
		ctx,
		daemonAgentRunnerReconciliationRegistry{AgentRunnerProcessStore: store},
		transport,
		assignmentID,
	)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, agentdaemon.ErrRunnerProcessReconciliationRegistryRequired):
		return errDaemonAgentProcessStoreRequired
	case errors.Is(err, agentdaemon.ErrRunnerProcessReconciliationTransportRequired):
		return errDaemonRunnerProcessRequired
	case errors.Is(err, agentdaemon.ErrRunnerProcessReconciliationRegistryFailed):
		return errDaemonAgentProcessStoreFailed
	default:
		return errDaemonAgentProcessReconciliation
	}
}
