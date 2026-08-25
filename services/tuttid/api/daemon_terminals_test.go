package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	workspaceapi "github.com/tutti-os/tutti/services/tuttid/api/workspace"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
	tuttitypes "github.com/tutti-os/tutti/services/tuttid/types"
)

func TestGeneratedTerminalSessionPreservesRuntimeKind(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name string
		kind workspaceservice.TerminalRuntimeKind
		want tuttigenerated.WorkspaceTerminalRuntimeKind
	}{
		{name: "local", kind: workspaceservice.TerminalRuntimeKindLocal, want: tuttigenerated.Local},
		{name: "vm", kind: workspaceservice.TerminalRuntimeKindVM, want: tuttigenerated.Vm},
		{name: "remote", kind: workspaceservice.TerminalRuntimeKindRemote, want: tuttigenerated.Remote},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := generatedTerminalSession(workspaceservice.TerminalSession{
				RuntimeKind: test.kind,
			})
			if got.RuntimeKind != test.want {
				t.Fatalf("RuntimeKind = %q, want %q", got.RuntimeKind, test.want)
			}
		})
	}
}

func TestTerminalAttachAfterSeqRejectsNegativeBeforeService(t *testing.T) {
	attachCalls := 0
	service := &terminalAttachServiceStub{
		attach: func(
			context.Context,
			string,
			string,
			workspaceservice.AttachTerminalInput,
		) (workspaceservice.TerminalStream, error) {
			attachCalls++
			return workspaceservice.TerminalStream{}, nil
		},
	}

	recorder := runTerminalAttachRequest(t, service, "-1")
	assertMalformedTerminalAfterSeqResponse(t, recorder, "")
	if attachCalls != 0 {
		t.Fatalf("AttachStream() calls = %d, want API rejection before service", attachCalls)
	}
}

func TestTerminalAttachAfterSeqRejectsAboveJavaScriptSafeIntegerBeforeService(t *testing.T) {
	attachCalls := 0
	service := &terminalAttachServiceStub{
		attach: func(
			context.Context,
			string,
			string,
			workspaceservice.AttachTerminalInput,
		) (workspaceservice.TerminalStream, error) {
			attachCalls++
			return workspaceservice.TerminalStream{}, nil
		},
	}

	recorder := runTerminalAttachRequest(t, service, "9007199254740992")
	assertMalformedTerminalAfterSeqResponse(t, recorder, "")
	if attachCalls != 0 {
		t.Fatalf("AttachStream() calls = %d, want API rejection before service", attachCalls)
	}
}

func TestTerminalAttachAfterSeqRejectsAheadWithoutLeakingDetails(t *testing.T) {
	const privateDetail = "private-current-sequence=2"
	service := &terminalAttachServiceStub{
		attach: func(
			_ context.Context,
			_ string,
			_ string,
			input workspaceservice.AttachTerminalInput,
		) (workspaceservice.TerminalStream, error) {
			if input.AfterSeq == nil || *input.AfterSeq != 9 {
				t.Fatalf("AttachStream() afterSeq = %v, want 9", input.AfterSeq)
			}
			return workspaceservice.TerminalStream{}, fmt.Errorf(
				"%s: %w",
				privateDetail,
				workspaceservice.ErrTerminalAfterSeqAhead,
			)
		},
	}

	recorder := runTerminalAttachRequest(t, service, "9")
	assertMalformedTerminalAfterSeqResponse(t, recorder, privateDetail)
}

func TestTerminalEndedReplayClosesWebSocketWithoutWaitingForClientInput(t *testing.T) {
	events := make(chan workspaceservice.TerminalStreamEvent, 1)
	events <- workspaceservice.TerminalStreamEvent{
		Type:      workspaceservice.TerminalStreamEventState,
		SessionID: "terminal-1",
		Status:    workspaceservice.TerminalStatusExited,
	}
	close(events)
	service := &terminalAttachServiceStub{
		attach: func(
			context.Context,
			string,
			string,
			workspaceservice.AttachTerminalInput,
		) (workspaceservice.TerminalStream, error) {
			return workspaceservice.TerminalStream{
				Events: events,
				Session: workspaceservice.TerminalSession{
					ID:     "terminal-1",
					Status: workspaceservice.TerminalStatusExited,
				},
			}, nil
		},
	}
	api := DaemonAPI{TerminalService: service}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		request.SetPathValue("workspaceID", "assignment-1")
		request.SetPathValue("terminalID", "terminal-1")
		api.attachWorkspaceTerminalWebSocket(w, request)
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	connection, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("websocket.Dial() error = %v", err)
	}
	defer func() { _ = connection.CloseNow() }()
	_, payload, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("first replay Read() error = %v", err)
	}
	var event tuttigenerated.WorkspaceTerminalStreamEvent
	if err := json.Unmarshal(payload, &event); err != nil {
		t.Fatalf("decode replay event: %v", err)
	}
	if event.Type != tuttigenerated.WorkspaceTerminalStreamEventTypeState ||
		event.Status == nil || *event.Status != tuttigenerated.WorkspaceTerminalStatusExited {
		t.Fatalf("replay event = %#v", event)
	}
	if _, _, err := connection.Read(ctx); err == nil {
		t.Fatal("ended replay WebSocket remained open without client input")
	}
}

type terminalAttachServiceStub struct {
	workspaceapi.TerminalService
	attach func(
		context.Context,
		string,
		string,
		workspaceservice.AttachTerminalInput,
	) (workspaceservice.TerminalStream, error)
}

func (s *terminalAttachServiceStub) AttachStream(
	ctx context.Context,
	workspaceID string,
	terminalID string,
	input workspaceservice.AttachTerminalInput,
) (workspaceservice.TerminalStream, error) {
	return s.attach(ctx, workspaceID, terminalID, input)
}

func runTerminalAttachRequest(
	t *testing.T,
	service workspaceapi.TerminalService,
	afterSeq string,
) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(
		http.MethodGet,
		"/v1/workspaces/assignment-1/terminals/terminal-1/ws?afterSeq="+afterSeq,
		nil,
	)
	request.SetPathValue("workspaceID", "assignment-1")
	request.SetPathValue("terminalID", "terminal-1")
	recorder := httptest.NewRecorder()
	DaemonAPI{TerminalService: service}.attachWorkspaceTerminalWebSocket(recorder, request)
	return recorder
}

func assertMalformedTerminalAfterSeqResponse(
	t *testing.T,
	recorder *httptest.ResponseRecorder,
	forbiddenDetail string,
) {
	t.Helper()
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d; body=%s", recorder.Code, http.StatusBadRequest, recorder.Body.String())
	}
	var response tuttitypes.APIErrorResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode error response: %v; body=%s", err, recorder.Body.String())
	}
	if response.Error.Code != string(tuttigenerated.InvalidRequest) ||
		response.Error.Reason != "malformed_request" {
		t.Fatalf("error response = %#v", response.Error)
	}
	if response.Error.DeveloperMessage != "" {
		t.Fatalf("developer message leaked cursor details: %q", response.Error.DeveloperMessage)
	}
	if forbiddenDetail != "" && strings.Contains(recorder.Body.String(), forbiddenDetail) {
		t.Fatalf("response leaked service error detail: %s", recorder.Body.String())
	}
}
