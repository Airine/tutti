package agentruntime

import (
	"context"
	"errors"
	"sort"
	"time"
)

const (
	runnerProcessSettlementTimeout     = 5 * time.Second
	runnerProcessReconciliationTimeout = 30 * time.Second
)

var (
	ErrRunnerProcessReconciliationRegistryRequired  = errors.New("runner process reconciliation registry is required")
	ErrRunnerProcessReconciliationTransportRequired = errors.New("runner process reconciliation transport is required")
	ErrRunnerProcessReconciliationRegistryFailed    = errors.New("runner process reconciliation registry is unavailable")
	ErrRunnerProcessReconciliationUnresolved        = errors.New("runner process reconciliation remains unresolved")
)

// RunnerProcessReconciliationRegistry is the recovery-only projection of the
// durable process registry. Implementations must list immutable snapshots and
// delete only the exact snapshot passed to DeleteSettledRunnerProcess.
type RunnerProcessReconciliationRegistry interface {
	ValidateAgentRunnerProcessWorkspace(context.Context, string) error
	ListAgentRunnerProcesses(context.Context, string) ([]RunnerProcessRegistryRecord, error)
	DeleteSettledRunnerProcess(context.Context, RunnerProcessRegistryRecord) error
}

// RunnerProcessReconciliationConflictClassifier lets a persistence adapter
// distinguish an exact-CAS conflict from an infrastructure failure without
// making this package depend on the adapter's sentinel errors.
type RunnerProcessReconciliationConflictClassifier interface {
	RunnerProcessReconciliationConflict(error) bool
}

// ReconcileRunnerProcesses seals and removes every unresolved runner launch
// generation before a replacement Agent runtime is exposed. Settlement is
// deliberately serial and ordered by launch ID so partial progress is stable
// and retryable. Raw runner and persistence errors never cross this boundary.
func ReconcileRunnerProcesses(
	ctx context.Context,
	registry RunnerProcessReconciliationRegistry,
	transport RunnerBackedProcessTransport,
	assignmentID string,
) error {
	if isNilRunnerProcessDependency(registry) {
		return ErrRunnerProcessReconciliationRegistryRequired
	}
	if isNilRunnerProcessDependency(transport) {
		return ErrRunnerProcessReconciliationTransportRequired
	}

	reconcileCtx, cancelReconcile := context.WithTimeout(
		ctx,
		runnerProcessReconciliationTimeout,
	)
	defer cancelReconcile()

	if err := registry.ValidateAgentRunnerProcessWorkspace(reconcileCtx, assignmentID); err != nil {
		return ErrRunnerProcessReconciliationRegistryFailed
	}
	records, err := registry.ListAgentRunnerProcesses(reconcileCtx, assignmentID)
	if err != nil {
		return ErrRunnerProcessReconciliationRegistryFailed
	}

	records = append([]RunnerProcessRegistryRecord(nil), records...)
	sort.Slice(records, func(left, right int) bool {
		return records[left].LaunchID < records[right].LaunchID
	})
	for _, record := range records {
		settleCtx, cancelSettle := context.WithTimeout(
			reconcileCtx,
			runnerProcessSettlementTimeout,
		)
		err := SettleRunnerProcess(settleCtx, transport, record)
		cancelSettle()
		if err != nil {
			return ErrRunnerProcessReconciliationUnresolved
		}
		if err := registry.DeleteSettledRunnerProcess(reconcileCtx, record); err != nil {
			if runnerProcessReconciliationConflict(registry, err) {
				return ErrRunnerProcessReconciliationUnresolved
			}
			return ErrRunnerProcessReconciliationRegistryFailed
		}
	}

	// Re-read ownership and contents after settlement. Another actor may have
	// changed the durable registry while runner settlement or CAS deletion was
	// in flight; any remaining generation keeps startup quarantined.
	if err := registry.ValidateAgentRunnerProcessWorkspace(reconcileCtx, assignmentID); err != nil {
		return ErrRunnerProcessReconciliationRegistryFailed
	}
	records, err = registry.ListAgentRunnerProcesses(reconcileCtx, assignmentID)
	if err != nil {
		return ErrRunnerProcessReconciliationRegistryFailed
	}
	if len(records) != 0 {
		return ErrRunnerProcessReconciliationUnresolved
	}
	return nil
}

func runnerProcessReconciliationConflict(
	registry RunnerProcessReconciliationRegistry,
	err error,
) bool {
	classifier, ok := registry.(RunnerProcessReconciliationConflictClassifier)
	return ok && !isNilRunnerProcessDependency(classifier) &&
		classifier.RunnerProcessReconciliationConflict(err)
}
