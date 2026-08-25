package apierrors

import (
	"testing"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestClassifyTerminalCapacityAsServiceUnavailable(t *testing.T) {
	t.Parallel()

	for _, err := range []error{
		workspaceservice.ErrTerminalActiveCapacityExhausted,
		workspaceservice.ErrTerminalServiceClosing,
	} {
		classified := Classify(err)
		if classified.StatusCode != StatusServiceUnavailable ||
			classified.Code != tuttigenerated.ServiceUnavailable ||
			classified.Reason != ReasonWorkspaceTerminalUnavailable {
			t.Fatalf("Classify(%v) = %#v", err, classified)
		}
	}
}
