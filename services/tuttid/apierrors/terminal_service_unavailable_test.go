package apierrors

import (
	"fmt"
	"testing"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestClassifyTerminalPersistenceAndClosingFailuresAsServiceUnavailable(t *testing.T) {
	t.Parallel()

	for _, err := range []error{
		workspaceservice.ErrTerminalRuntimePersistenceFailed,
		fmt.Errorf("terminal subsystem unavailable: %w", workspaceservice.ErrTerminalRuntimePersistenceFailed),
		workspaceservice.ErrTerminalServiceClosing,
		fmt.Errorf("terminal subsystem unavailable: %w", workspaceservice.ErrTerminalServiceClosing),
		workspaceservice.ErrTerminalSubscriberCapacityExhausted,
		fmt.Errorf("terminal subsystem unavailable: %w", workspaceservice.ErrTerminalSubscriberCapacityExhausted),
	} {
		classified := Classify(err)
		if classified == nil ||
			classified.StatusCode != StatusServiceUnavailable ||
			classified.Code != tuttigenerated.ServiceUnavailable ||
			classified.Reason != ReasonWorkspaceTerminalUnavailable {
			t.Fatalf("Classify(%v) = %#v", err, classified)
		}
	}
}
