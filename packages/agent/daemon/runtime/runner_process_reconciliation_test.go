package agentruntime

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"
)

func TestReconcileRunnerProcessesSettlesInStableOrderAndDeletesExactRecords(t *testing.T) {
	t.Parallel()

	first := settlementRecord(RunnerProcessRegistryStateReserved)
	first.LaunchID = "launch-1"
	second := settlementRecord(RunnerProcessRegistryStateActive)
	second.AgentSessionID = "agent-session-2"
	second.LaunchID = "launch-2"
	registry := &runnerProcessReconciliationTestRegistry{
		records: []RunnerProcessRegistryRecord{second, first},
	}
	client := &recordingRunnerProcessSettlementClient{
		recordingRunnerProcessClient: &recordingRunnerProcessClient{},
	}

	if err := ReconcileRunnerProcesses(
		context.Background(),
		registry,
		mustRunnerProcessTransport(t, client),
		"assignment-1",
	); err != nil {
		t.Fatalf("ReconcileRunnerProcesses() error = %v", err)
	}

	if len(client.requests) != 2 ||
		client.requests[0].RuntimeSessionID != first.LaunchID ||
		client.requests[1].RuntimeSessionID != second.LaunchID {
		t.Fatalf("settlement order = %#v", client.requests)
	}
	if !reflect.DeepEqual(registry.deleted, []RunnerProcessRegistryRecord{first, second}) {
		t.Fatalf("deleted records = %#v, want exact sorted snapshots", registry.deleted)
	}
	if registry.validateCalls != 2 || registry.listCalls != 2 || len(registry.records) != 0 {
		t.Fatalf(
			"registry calls/state = validate:%d list:%d records:%#v",
			registry.validateCalls,
			registry.listCalls,
			registry.records,
		)
	}
}

func TestReconcileRunnerProcessesClassifiesConflictAndRegistryFailure(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		deleteErr error
		want      error
	}{
		{
			name:      "exact CAS conflict stays quarantined",
			deleteErr: errRunnerProcessReconciliationTestConflict,
			want:      ErrRunnerProcessReconciliationUnresolved,
		},
		{
			name:      "other persistence failure is unavailable",
			deleteErr: errors.New("CANARY_LONG_TERM_TOKEN=/srv/private"),
			want:      ErrRunnerProcessReconciliationRegistryFailed,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			record := settlementRecord(RunnerProcessRegistryStateReserved)
			registry := &runnerProcessReconciliationTestRegistry{
				records:   []RunnerProcessRegistryRecord{record},
				deleteErr: test.deleteErr,
			}
			client := &recordingRunnerProcessSettlementClient{
				recordingRunnerProcessClient: &recordingRunnerProcessClient{},
			}
			err := ReconcileRunnerProcesses(
				context.Background(),
				registry,
				mustRunnerProcessTransport(t, client),
				"assignment-1",
			)
			if err != test.want {
				t.Fatalf("ReconcileRunnerProcesses() error = %v, want %v", err, test.want)
			}
			if len(registry.records) != 1 {
				t.Fatalf("failed reconciliation removed record: %#v", registry.records)
			}
		})
	}
}

func TestReconcileRunnerProcessesFinalReadKeepsNewGenerationQuarantined(t *testing.T) {
	t.Parallel()

	record := settlementRecord(RunnerProcessRegistryStateReserved)
	injected := settlementRecord(RunnerProcessRegistryStateReserved)
	injected.AgentSessionID = "agent-session-injected"
	injected.LaunchID = "launch-injected"
	registry := &runnerProcessReconciliationTestRegistry{
		records:           []RunnerProcessRegistryRecord{record},
		injectAfterDelete: &injected,
	}
	client := &recordingRunnerProcessSettlementClient{
		recordingRunnerProcessClient: &recordingRunnerProcessClient{},
	}

	err := ReconcileRunnerProcesses(
		context.Background(),
		registry,
		mustRunnerProcessTransport(t, client),
		"assignment-1",
	)
	if err != ErrRunnerProcessReconciliationUnresolved {
		t.Fatalf("ReconcileRunnerProcesses() error = %v", err)
	}
	if len(registry.records) != 1 || registry.records[0].LaunchID != injected.LaunchID {
		t.Fatalf("final quarantined records = %#v", registry.records)
	}
}

func TestRunnerProcessReconciliationTimeoutPolicy(t *testing.T) {
	t.Parallel()

	if runnerProcessReconciliationTimeout != 30*time.Second {
		t.Fatalf("parent timeout = %v", runnerProcessReconciliationTimeout)
	}
	if runnerProcessSettlementTimeout != 5*time.Second {
		t.Fatalf("settlement timeout = %v", runnerProcessSettlementTimeout)
	}
}

var errRunnerProcessReconciliationTestConflict = errors.New("test exact CAS conflict")

type runnerProcessReconciliationTestRegistry struct {
	records           []RunnerProcessRegistryRecord
	deleted           []RunnerProcessRegistryRecord
	deleteErr         error
	injectAfterDelete *RunnerProcessRegistryRecord
	validateCalls     int
	listCalls         int
}

func (r *runnerProcessReconciliationTestRegistry) ValidateAgentRunnerProcessWorkspace(
	ctx context.Context,
	_ string,
) error {
	r.validateCalls++
	return ctx.Err()
}

func (r *runnerProcessReconciliationTestRegistry) ListAgentRunnerProcesses(
	ctx context.Context,
	_ string,
) ([]RunnerProcessRegistryRecord, error) {
	r.listCalls++
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return append([]RunnerProcessRegistryRecord(nil), r.records...), nil
}

func (r *runnerProcessReconciliationTestRegistry) DeleteSettledRunnerProcess(
	ctx context.Context,
	record RunnerProcessRegistryRecord,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.deleteErr != nil {
		return r.deleteErr
	}
	index := -1
	for candidateIndex, candidate := range r.records {
		if reflect.DeepEqual(candidate, record) {
			index = candidateIndex
			break
		}
	}
	if index < 0 {
		return errRunnerProcessReconciliationTestConflict
	}
	r.deleted = append(r.deleted, record)
	r.records = append(r.records[:index], r.records[index+1:]...)
	if r.injectAfterDelete != nil {
		r.records = append(r.records, *r.injectAfterDelete)
		r.injectAfterDelete = nil
	}
	return nil
}

func (*runnerProcessReconciliationTestRegistry) RunnerProcessReconciliationConflict(err error) bool {
	return errors.Is(err, errRunnerProcessReconciliationTestConflict)
}

var _ RunnerProcessReconciliationRegistry = (*runnerProcessReconciliationTestRegistry)(nil)
var _ RunnerProcessReconciliationConflictClassifier = (*runnerProcessReconciliationTestRegistry)(nil)
