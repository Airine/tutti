package agentruntime

import "testing"

func TestCodexAppServerTraceDisabledForRestrictedRuntime(t *testing.T) {
	session := Session{
		Provider:       ProviderCodex,
		RoomID:         "assignment-1",
		AgentSessionID: "agent-session-1",
	}

	startup := newCodexAppServerStartupTrace(session, false)
	if startup.path != "" {
		t.Fatalf("restricted startup trace path = %q, want empty", startup.path)
	}
	startup.LogStderr([]byte("must not be written to the daemon host"))

	turn := newCodexAppServerTurnTrace(session, "turn-1", nil, false)
	if turn.path != "" {
		t.Fatalf("restricted turn trace path = %q, want empty", turn.path)
	}
}

func TestCodexAppServerTracePreservesLocalPath(t *testing.T) {
	trace := newCodexAppServerStartupTrace(Session{Provider: ProviderCodex}, true)
	if trace.path != codexAppServerStartupTracePath() {
		t.Fatalf("Local startup trace path = %q, want %q", trace.path, codexAppServerStartupTracePath())
	}
}
