package agentruntime

import (
	"context"
	"errors"
	"strings"
	"unicode"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

var (
	ErrRunnerProcessSettlementUnsupported    = errors.New("runner process settlement is unsupported")
	ErrRunnerProcessSettlementRecordInvalid  = errors.New("runner process settlement record is invalid")
	ErrRunnerProcessSettlementResultMismatch = errors.New("runner process settlement result does not match request")
)

// SettleRunnerProcess asks the same trusted runner client used by the concrete
// assignment transport to seal one unresolved process generation. It never
// attaches to the provider stream. A successful return is only settlement
// evidence; the caller must still delete the exact durable record with a CAS
// before exposing a replacement runtime.
func SettleRunnerProcess(
	ctx context.Context,
	transport RunnerBackedProcessTransport,
	record RunnerProcessRegistryRecord,
) error {
	bound, ok := transport.(*runnerProcessTransport)
	if !ok || bound == nil || isNilRunnerProcessClient(bound.client) {
		return ErrRunnerProcessClientRequired
	}
	settler, ok := bound.client.(executionbackend.ProcessSettler)
	if !ok || isNilRunnerProcessDependency(settler) {
		return ErrRunnerProcessSettlementUnsupported
	}
	if err := validateRunnerProcessSettlementRecord(bound, record); err != nil {
		return err
	}

	request := executionbackend.ProcessSettleRequest{
		ScopeID:          executionbackend.ScopeID(bound.assignmentID),
		RuntimeSessionID: record.LaunchID,
		Metadata: executionbackend.RequestMetadata{
			IdempotencyKey: record.LaunchID,
		},
	}
	if record.State == RunnerProcessRegistryStateActive {
		processID := record.ProcessID
		request.ExpectedProcessID = &processID
	}
	if err := request.Validate(); err != nil {
		return ErrRunnerProcessSettlementRecordInvalid
	}

	result, err := settler.SettleProcess(ctx, request.Clone())
	if err != nil {
		return executionbackend.WrapRunnerError(executionbackend.RunnerOperationProcessSettle, err)
	}
	if err := result.Validate(); err != nil {
		return executionbackend.WrapRunnerError(executionbackend.RunnerOperationProcessSettle, err)
	}
	if result.ScopeID != request.ScopeID ||
		result.RuntimeSessionID != request.RuntimeSessionID ||
		!equalRunnerProcessSettlementID(result.ExpectedProcessID, request.ExpectedProcessID) {
		return executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationProcessSettle,
			ErrRunnerProcessSettlementResultMismatch,
		)
	}
	return nil
}

func validateRunnerProcessSettlementRecord(
	transport *runnerProcessTransport,
	record RunnerProcessRegistryRecord,
) error {
	if transport == nil || record.AssignmentID != transport.assignmentID {
		return ErrRunnerAssignmentIDMismatch
	}
	if !validRunnerProcessSettlementText(record.AgentSessionID) ||
		!validRunnerProcessSettlementText(record.Provider) ||
		validateRunnerProcessLaunchID(record.LaunchID) != nil ||
		record.CreatedAt.IsZero() || record.UpdatedAt.IsZero() ||
		record.UpdatedAt.Before(record.CreatedAt) ||
		!executionbackend.ValidSequenceCursor(record.LastSeq) {
		return ErrRunnerProcessSettlementRecordInvalid
	}
	switch record.State {
	case RunnerProcessRegistryStateReserved:
		if record.ProcessID != "" || record.LastSeq != 0 {
			return ErrRunnerProcessSettlementRecordInvalid
		}
	case RunnerProcessRegistryStateActive:
		if err := executionbackend.ValidateProcessID(record.ProcessID); err != nil {
			return ErrRunnerProcessSettlementRecordInvalid
		}
	default:
		return ErrRunnerProcessSettlementRecordInvalid
	}
	return nil
}

func validRunnerProcessSettlementText(value string) bool {
	if value == "" || strings.TrimSpace(value) != value {
		return false
	}
	for _, char := range value {
		if unicode.IsControl(char) {
			return false
		}
	}
	return true
}

func equalRunnerProcessSettlementID(left *string, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}
