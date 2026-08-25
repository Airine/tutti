package agentruntime

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestSettleRunnerProcessUsesConcreteTransportClientAndExactIdentity(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessSettlementClient{
		recordingRunnerProcessClient: &recordingRunnerProcessClient{},
	}
	transport := mustRunnerProcessTransport(t, client)
	bound, err := BindRunnerProcessRegistry(transport, &recordingRunnerProcessRegistry{})
	if err != nil {
		t.Fatalf("BindRunnerProcessRegistry() error = %v", err)
	}

	reserved := settlementRecord(RunnerProcessRegistryStateReserved)
	if err := SettleRunnerProcess(context.Background(), bound, reserved); err != nil {
		t.Fatalf("SettleRunnerProcess(reserved) error = %v", err)
	}
	active := settlementRecord(RunnerProcessRegistryStateActive)
	if err := SettleRunnerProcess(context.Background(), bound, active); err != nil {
		t.Fatalf("SettleRunnerProcess(active) error = %v", err)
	}
	if len(client.requests) != 2 {
		t.Fatalf("settle requests = %#v", client.requests)
	}
	if client.requests[0].ExpectedProcessID != nil {
		t.Fatalf("reserved expected process id = %#v, want nil", client.requests[0].ExpectedProcessID)
	}
	if client.requests[1].ExpectedProcessID == nil ||
		*client.requests[1].ExpectedProcessID != active.ProcessID {
		t.Fatalf("active expected process id = %#v, want exact %q", client.requests[1].ExpectedProcessID, active.ProcessID)
	}
	for _, request := range client.requests {
		if request.ScopeID != "assignment-1" || request.RuntimeSessionID != "launch-1" ||
			request.Metadata.IdempotencyKey != "launch-1" {
			t.Fatalf("settle request identity = %#v", request)
		}
	}
	if client.callCount != 0 || client.attachCallCount != 0 {
		t.Fatalf("settlement invoked start/attach: start=%d attach=%d", client.callCount, client.attachCallCount)
	}
}

func TestSettleRunnerProcessFailsClosedWithoutTrustedCapability(t *testing.T) {
	t.Parallel()

	transport := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{})
	if err := SettleRunnerProcess(
		context.Background(),
		transport,
		settlementRecord(RunnerProcessRegistryStateReserved),
	); !errors.Is(err, ErrRunnerProcessSettlementUnsupported) {
		t.Fatalf("SettleRunnerProcess(no capability) error = %v", err)
	}

	forged := forgedRunnerProcessSettlementTransport{}
	if err := SettleRunnerProcess(
		context.Background(),
		forged,
		settlementRecord(RunnerProcessRegistryStateReserved),
	); !errors.Is(err, ErrRunnerProcessClientRequired) {
		t.Fatalf("SettleRunnerProcess(forged transport) error = %v", err)
	}
}

func TestSettleRunnerProcessRejectsInvalidRecordBeforeRunnerCall(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		mutate func(*RunnerProcessRegistryRecord)
		want   error
	}{
		{name: "assignment", mutate: func(record *RunnerProcessRegistryRecord) {
			record.AssignmentID = "assignment-2"
		}, want: ErrRunnerAssignmentIDMismatch},
		{name: "state", mutate: func(record *RunnerProcessRegistryRecord) {
			record.State = RunnerProcessRegistryState("unknown")
		}, want: ErrRunnerProcessSettlementRecordInvalid},
		{name: "reserved process id", mutate: func(record *RunnerProcessRegistryRecord) {
			record.ProcessID = "process-1"
		}, want: ErrRunnerProcessSettlementRecordInvalid},
		{name: "reserved sequence", mutate: func(record *RunnerProcessRegistryRecord) {
			record.LastSeq = 1
		}, want: ErrRunnerProcessSettlementRecordInvalid},
		{name: "active process id", mutate: func(record *RunnerProcessRegistryRecord) {
			record.State = RunnerProcessRegistryStateActive
			record.ProcessID = "process\nCANARY"
		}, want: ErrRunnerProcessSettlementRecordInvalid},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client := &recordingRunnerProcessSettlementClient{
				recordingRunnerProcessClient: &recordingRunnerProcessClient{},
			}
			transport := mustRunnerProcessTransport(t, client)
			record := settlementRecord(RunnerProcessRegistryStateReserved)
			test.mutate(&record)
			if err := SettleRunnerProcess(context.Background(), transport, record); !errors.Is(err, test.want) {
				t.Fatalf("SettleRunnerProcess() error = %v, want %v", err, test.want)
			}
			if len(client.requests) != 0 {
				t.Fatalf("invalid record reached runner: %#v", client.requests)
			}
		})
	}
}

func TestSettleRunnerProcessRejectsUnsealedOrMismatchedResult(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		mutate func(*executionbackend.ProcessSettleResult)
		want   error
	}{
		{name: "unsealed", mutate: func(result *executionbackend.ProcessSettleResult) {
			result.Sealed = false
		}, want: executionbackend.ErrProcessSettleNotSealed},
		{name: "scope", mutate: func(result *executionbackend.ProcessSettleResult) {
			result.ScopeID = "assignment-2"
		}, want: ErrRunnerProcessSettlementResultMismatch},
		{name: "generation", mutate: func(result *executionbackend.ProcessSettleResult) {
			result.RuntimeSessionID = "launch-2"
		}, want: ErrRunnerProcessSettlementResultMismatch},
		{name: "process id", mutate: func(result *executionbackend.ProcessSettleResult) {
			other := "process-2"
			result.ExpectedProcessID = &other
		}, want: ErrRunnerProcessSettlementResultMismatch},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client := &recordingRunnerProcessSettlementClient{
				recordingRunnerProcessClient: &recordingRunnerProcessClient{},
				resultMutator:                test.mutate,
			}
			err := SettleRunnerProcess(
				context.Background(),
				mustRunnerProcessTransport(t, client),
				settlementRecord(RunnerProcessRegistryStateActive),
			)
			if !errors.Is(err, executionbackend.ErrRunnerOperationFailed) || !errors.Is(err, test.want) {
				t.Fatalf("SettleRunnerProcess() error = %v, want safe boundary and %v", err, test.want)
			}
			if strings.Contains(err.Error(), "assignment-2") || strings.Contains(err.Error(), "process-2") {
				t.Fatalf("settlement error exposed mismatched result: %v", err)
			}
		})
	}
}

func TestSettleRunnerProcessSanitizesRunnerFailure(t *testing.T) {
	t.Parallel()

	canary := errors.New("runner.internal CANARY_LONG_TERM_TOKEN=/srv/private")
	client := &recordingRunnerProcessSettlementClient{
		recordingRunnerProcessClient: &recordingRunnerProcessClient{},
		settleErr:                    canary,
	}
	err := SettleRunnerProcess(
		context.Background(),
		mustRunnerProcessTransport(t, client),
		settlementRecord(RunnerProcessRegistryStateReserved),
	)
	if !errors.Is(err, executionbackend.ErrRunnerOperationFailed) || !errors.Is(err, canary) {
		t.Fatalf("SettleRunnerProcess() error = %v", err)
	}
	if got := err.Error(); got != "runner execution operation failed: process_settle" {
		t.Fatalf("safe error = %q", got)
	}
}

func settlementRecord(state RunnerProcessRegistryState) RunnerProcessRegistryRecord {
	now := time.Date(2026, 7, 12, 4, 0, 0, 0, time.UTC)
	record := RunnerProcessRegistryRecord{
		AssignmentID:   "assignment-1",
		AgentSessionID: "agent-session-1",
		Provider:       ProviderCodex,
		LaunchID:       "launch-1",
		State:          state,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if state == RunnerProcessRegistryStateActive {
		record.ProcessID = " opaque/process:42 "
		record.LastSeq = 9
	}
	return record
}

type recordingRunnerProcessSettlementClient struct {
	*recordingRunnerProcessClient
	requests      []executionbackend.ProcessSettleRequest
	resultMutator func(*executionbackend.ProcessSettleResult)
	settleErr     error
}

func (c *recordingRunnerProcessSettlementClient) SettleProcess(
	_ context.Context,
	request executionbackend.ProcessSettleRequest,
) (executionbackend.ProcessSettleResult, error) {
	c.requests = append(c.requests, request.Clone())
	result := executionbackend.ProcessSettleResult{
		ScopeID:           request.ScopeID,
		RuntimeSessionID:  request.RuntimeSessionID,
		ExpectedProcessID: request.ExpectedProcessID,
		Sealed:            true,
	}.Clone()
	if c.resultMutator != nil {
		c.resultMutator(&result)
	}
	return result, c.settleErr
}

type forgedRunnerProcessSettlementTransport struct{}

func (forgedRunnerProcessSettlementTransport) runnerBackedProcessTransport() {}

func (forgedRunnerProcessSettlementTransport) Start(context.Context, ProcessSpec) (ProcessConnection, error) {
	return nil, errors.New("unexpected start")
}

func (forgedRunnerProcessSettlementTransport) Attach(context.Context, ProcessAttachSpec) (DurableProcessConnection, error) {
	return nil, errors.New("unexpected attach")
}

var _ RunnerBackedProcessTransport = forgedRunnerProcessSettlementTransport{}
