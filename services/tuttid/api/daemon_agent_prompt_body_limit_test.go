package api

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	"github.com/tutti-os/tutti/services/tuttid/apierrors"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
)

func TestAgentPromptRoutesRejectOversizedBodyBeforeService(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name   string
		path   string
		prefix string
		suffix string
	}{
		{
			name:   "create",
			path:   "/v1/workspaces/ws-1/agent-sessions",
			prefix: `{"agentSessionId":"11111111-1111-4111-8111-111111111111","agentTargetId":"local:codex","initialContent":[{"type":"text","text":"`,
			suffix: `"}]}`,
		},
		{
			name:   "send",
			path:   "/v1/workspaces/ws-1/agent-sessions/session-1/input",
			prefix: `{"content":[{"type":"text","text":"`,
			suffix: `"}]}`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			called := false
			service := stubAgentSessionService{
				createFn: func(context.Context, string, agentservice.CreateSessionInput) (agentservice.Session, error) {
					called = true
					return agentservice.Session{}, nil
				},
				sendInputFn: func(context.Context, string, string, agentservice.SendInput) (agentservice.SendInputResult, error) {
					called = true
					return agentservice.SendInputResult{}, nil
				},
			}
			mux := http.NewServeMux()
			RegisterRoutes(mux, NewRoutes(DaemonAPI{AgentSessionService: service}))
			body := io.MultiReader(
				strings.NewReader(test.prefix),
				io.LimitReader(repeatingByteReader('A'), maxAgentPromptRequestBodyBytes),
				strings.NewReader(test.suffix),
			)
			request := httptest.NewRequest(http.MethodPost, test.path, body)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()

			mux.ServeHTTP(response, request)

			if response.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body: %s", response.Code, response.Body.String())
			}
			if called {
				t.Fatal("oversized request reached AgentSessionService")
			}
			var protocolResponse tuttigenerated.ApiErrorResponse
			decodeGeneratedRouteResponse(t, response, &protocolResponse)
			if protocolResponse.Error.Code != tuttigenerated.InvalidRequest ||
				protocolResponse.Error.Reason == nil ||
				*protocolResponse.Error.Reason != apierrors.ReasonMalformedRequest {
				t.Fatalf("protocol error = %#v", protocolResponse.Error)
			}
		})
	}
}

type repeatingByteReader byte

func (r repeatingByteReader) Read(target []byte) (int, error) {
	for index := range target {
		target[index] = byte(r)
	}
	return len(target), nil
}
