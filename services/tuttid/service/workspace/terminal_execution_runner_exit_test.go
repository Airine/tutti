package workspace

import (
	"strings"
	"testing"
)

func TestSanitizeRunnerTerminalExitPreservesOnlyGenericFailureEvidence(t *testing.T) {
	t.Parallel()
	unknownSignal := "SIGSEGV_CANARY_PRIVATE"
	tests := []struct {
		name string
		exit TerminalPTYExit
	}{
		{
			name: "diagnostic message only",
			exit: TerminalPTYExit{Message: "CANARY_PRIVATE=/srv/runner.env"},
		},
		{
			name: "unknown signal only",
			exit: TerminalPTYExit{Signal: &unknownSignal},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			got := sanitizeRunnerTerminalExit(&test.exit)
			if got == nil || got.Message != ErrTerminalProcessFailed.Error() || got.Signal != nil {
				t.Fatalf("sanitizeRunnerTerminalExit() = %#v", got)
			}
			if strings.Contains(got.Message, "CANARY") || strings.Contains(got.Message, "/srv/") {
				t.Fatalf("sanitized exit leaked runner detail: %#v", got)
			}
		})
	}
}
