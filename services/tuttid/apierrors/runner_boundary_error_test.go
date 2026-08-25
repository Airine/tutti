package apierrors

import (
	"errors"
	"strings"
	"testing"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
)

func TestClassifyRunnerBoundaryErrorKeepsHTTPDeveloperMessageSafe(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_TOKEN=/srv/private/assignment.env")
	err := agentservice.WrapRunnerGitError(agentservice.RunnerGitOperationApplyPatch, cause)
	classified := Classify(err)
	if classified.DeveloperMessage != "runner execution operation failed: git_apply_patch" {
		t.Fatalf("DeveloperMessage = %q", classified.DeveloperMessage)
	}
	if strings.Contains(classified.DeveloperMessage, "CANARY_TOKEN") || strings.Contains(classified.DeveloperMessage, "/srv/private") {
		t.Fatalf("DeveloperMessage leaked runner cause: %q", classified.DeveloperMessage)
	}
	if !errors.Is(classified, cause) || !errors.Is(classified, executionbackend.ErrRunnerOperationFailed) {
		t.Fatalf("classified error lost typed cause: %v", classified)
	}
}

func TestClassifyWrappedRunnerBoundaryErrorKeepsHTTPDeveloperMessageSafe(t *testing.T) {
	t.Parallel()

	cause := errors.New("typed transport cause")
	safe := executionbackend.WrapRunnerError(executionbackend.RunnerOperationPTYReceive, cause)
	err := errors.Join(errors.New("CANARY_TOKEN=/srv/private/assignment.env"), safe)
	classified := Classify(err)
	if classified.DeveloperMessage != "runner execution operation failed: pty_receive" {
		t.Fatalf("DeveloperMessage = %q", classified.DeveloperMessage)
	}
	if strings.Contains(classified.DeveloperMessage, "CANARY_TOKEN") || strings.Contains(classified.DeveloperMessage, "/srv/private") {
		t.Fatalf("DeveloperMessage leaked outer runner wrapper: %q", classified.DeveloperMessage)
	}
	if !errors.Is(classified, cause) || !errors.Is(classified, executionbackend.ErrRunnerOperationFailed) {
		t.Fatalf("classified error lost typed cause: %v", classified)
	}
}

func TestClassifyLocalErrorPreservesExistingDeveloperMessage(t *testing.T) {
	t.Parallel()

	localErr := errors.New("local operation detail")
	classified := Classify(localErr)
	if classified.DeveloperMessage != localErr.Error() {
		t.Fatalf("Local DeveloperMessage = %q, want %q", classified.DeveloperMessage, localErr)
	}
}
