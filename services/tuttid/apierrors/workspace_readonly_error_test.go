package apierrors

import (
	"errors"
	"testing"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

func TestClassifyReadOnlyWorkspacePathUsesExistingInvalidPathProtocol(t *testing.T) {
	t.Parallel()

	classified := Classify(workspacefiles.ErrReadOnlyPath)
	if classified.StatusCode != StatusInvalidRequest || classified.Reason != ReasonInvalidPath {
		t.Fatalf("classified read-only error = %#v", classified)
	}
	if !errors.Is(classified, workspacefiles.ErrReadOnlyPath) {
		t.Fatalf("classified read-only error lost typed cause: %v", classified)
	}
}
