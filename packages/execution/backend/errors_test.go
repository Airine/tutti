package executionbackend

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

type typedRunnerError struct{ secret string }

func TestRunnerBoundaryErrorHidesCauseAndPreservesTypedInspection(t *testing.T) {
	t.Parallel()

	funcError := &typedRunnerError{secret: "CANARY_TOKEN=/srv/private/assignment.env"}
	err := WrapRunnerError(RunnerOperationProcessStart, funcError)
	if err == nil {
		t.Fatal("WrapRunnerError() error = nil")
	}
	if got := err.Error(); got != "runner execution operation failed: process_start" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(err.Error(), funcError.secret) {
		t.Fatalf("safe error leaked cause: %q", err)
	}
	if !errors.Is(err, ErrRunnerOperationFailed) || !errors.Is(err, funcError) {
		t.Fatalf("errors.Is() lost sentinel or cause: %v", err)
	}
	var typed *typedRunnerError
	if !errors.As(err, &typed) || typed != funcError {
		t.Fatalf("errors.As() = %#v, want original cause", typed)
	}
	var boundary *RunnerBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != RunnerOperationProcessStart {
		t.Fatalf("boundary = %#v", boundary)
	}
}

func TestWrapRunnerErrorNormalizesUnknownOperationAndIsIdempotent(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_UNKNOWN_OPERATION")
	err := WrapRunnerError(RunnerOperation("/srv/private/CANARY"), cause)
	if got := err.Error(); got != "runner execution operation failed: unknown" {
		t.Fatalf("Error() = %q", got)
	}
	if wrapped := WrapRunnerError(RunnerOperationPTYStart, err); wrapped != err {
		t.Fatalf("WrapRunnerError() rewrapped safe error: %T", wrapped)
	}
	if WrapRunnerError(RunnerOperationProcessStart, nil) != nil {
		t.Fatal("WrapRunnerError(nil) returned non-nil")
	}
}

func TestWrapRunnerErrorReenvelopesUnsafeOuterWrapper(t *testing.T) {
	t.Parallel()

	cause := errors.New("typed transport cause")
	safe := WrapRunnerError(RunnerOperationProcessStart, cause)
	outer := fmt.Errorf("CANARY_OUTER=/srv/private: %w", safe)
	wrapped := WrapRunnerError(RunnerOperationPTYStart, outer)
	if got := wrapped.Error(); got != "runner execution operation failed: pty_start" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(wrapped.Error(), "CANARY_OUTER") || strings.Contains(wrapped.Error(), "/srv/private") {
		t.Fatalf("re-enveloped error leaked outer wrapper: %q", wrapped)
	}
	if !errors.Is(wrapped, cause) || !errors.Is(wrapped, ErrRunnerOperationFailed) {
		t.Fatalf("re-enveloped error lost typed chain: %v", wrapped)
	}
}

func TestRunnerBoundaryErrorSupportsPTYAttachOperation(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_RUNNER_ADDRESS=runner.internal")
	err := WrapRunnerError(RunnerOperationPTYAttach, cause)
	if got := err.Error(); got != "runner execution operation failed: pty_attach" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "runner.internal") {
		t.Fatalf("safe error leaked attach cause: %q", err)
	}
	var boundary *RunnerBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != RunnerOperationPTYAttach {
		t.Fatalf("boundary = %#v", boundary)
	}
}

func TestRunnerBoundaryErrorSupportsProcessAttachOperation(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_RUNNER_ADDRESS=runner.internal")
	err := WrapRunnerError(RunnerOperationProcessAttach, cause)
	if got := err.Error(); got != "runner execution operation failed: process_attach" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "runner.internal") {
		t.Fatalf("safe error leaked attach cause: %q", err)
	}
	var boundary *RunnerBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != RunnerOperationProcessAttach {
		t.Fatalf("boundary = %#v", boundary)
	}
}

func TestRunnerBoundaryErrorSupportsProcessSettleOperation(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_RUNNER_ADDRESS=runner.internal")
	err := WrapRunnerError(RunnerOperationProcessSettle, cause)
	if got := err.Error(); got != "runner execution operation failed: process_settle" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "runner.internal") {
		t.Fatalf("safe error leaked settle cause: %q", err)
	}
	var boundary *RunnerBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != RunnerOperationProcessSettle {
		t.Fatalf("boundary = %#v", boundary)
	}
}

func (e *typedRunnerError) Error() string {
	return e.secret
}
