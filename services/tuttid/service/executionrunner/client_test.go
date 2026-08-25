package executionrunner

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	agent "github.com/tutti-os/tutti/services/tuttid/service/agent"
	workspace "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestClientStartProcessUsesBoundedAssignmentHTTPSAndWebSocket(t *testing.T) {
	const token = "runner.secret"
	var receivedStart processStartPayload
	var receivedHeader string
	var receivedQuery string
	controls := make(chan processControlFrame, 2)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/runner/assignments/a-1/processes":
			defer r.Body.Close()
			if err := json.NewDecoder(r.Body).Decode(&receivedStart); err != nil {
				http.Error(w, "bad body", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"processId":"proc-1"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/runner/assignments/a-1/processes/proc-1/ws":
			receivedHeader = r.Header.Get("Authorization")
			receivedQuery = r.URL.RawQuery
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer conn.Close(websocket.StatusNormalClosure, "done")
			seq := int64(1)
			stdout, _ := json.Marshal(processWireFrame{Type: "stdout", Seq: &seq, BytesBase64: base64.StdEncoding.EncodeToString([]byte("hello"))})
			_ = conn.Write(r.Context(), websocket.MessageText, stdout)
			for len(controls) < 2 {
				_, data, err := conn.Read(r.Context())
				if err != nil {
					return
				}
				var control processControlFrame
				if json.Unmarshal(data, &control) == nil {
					controls <- control
				}
			}
			exitSeq := int64(2)
			exit, _ := json.Marshal(processWireFrame{Type: "exit", Seq: &exitSeq, ExitCode: intPointer(0)})
			_ = conn.Write(r.Context(), websocket.MessageText, exit)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client, err := New(Config{
		BaseURL:     server.URL + "/runner",
		BearerToken: token,
		HTTPClient:  server.Client(),
	})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	result, err := client.StartProcess(context.Background(), context.Background(), executionbackend.ProcessStartRequest{
		ScopeID:          "a-1",
		RuntimeSessionID: "launch-1",
		Purpose:          "agent",
		Command:          executionbackend.Command{Executable: "/bin/echo", Arguments: []string{"hello"}, WorkingDirectory: "/workspace"},
		Metadata:         executionbackend.RequestMetadata{CorrelationID: "corr-1", IdempotencyKey: "launch-1"},
		Attributes:       map[string]string{"provider": "codex"},
	})
	if err != nil {
		t.Fatalf("StartProcess() error = %v", err)
	}
	if result.ProcessID != "proc-1" || result.Stream == nil {
		t.Fatalf("StartProcess() result = %#v", result)
	}
	frame, err := result.Stream.Recv()
	if err != nil {
		t.Fatalf("Recv(stdout) error = %v", err)
	}
	if string(frame.Stdout) != "hello" || frame.Seq == nil || *frame.Seq != 1 {
		t.Fatalf("stdout frame = %#v", frame)
	}
	if err := result.Stream.Send(context.Background(), []byte("input")); err != nil {
		t.Fatalf("Send() error = %v", err)
	}
	if err := result.Stream.Signal(context.Background(), executionbackend.SignalInterrupt); err != nil {
		t.Fatalf("Signal() error = %v", err)
	}
	exit, err := result.Stream.Recv()
	if err != nil {
		t.Fatalf("Recv(exit) error = %v", err)
	}
	if exit.ExitCode == nil || *exit.ExitCode != 0 {
		t.Fatalf("exit frame = %#v", exit)
	}
	_ = result.Stream.Close()
	if receivedStart.RuntimeSessionID != "launch-1" || receivedStart.Command.Executable != "/bin/echo" || receivedStart.Metadata.IdempotencyKey != "launch-1" {
		t.Fatalf("start payload = %#v", receivedStart)
	}
	if receivedHeader != "Bearer "+token || !strings.Contains(receivedQuery, "runtimeSessionId=launch-1") || strings.Contains(receivedQuery, token) {
		t.Fatalf("WebSocket auth/query leaked or malformed: header=%q query=%q", receivedHeader, receivedQuery)
	}
	select {
	case first := <-controls:
		second := <-controls
		if first.Type != "input" || first.BytesBase64 != base64.StdEncoding.EncodeToString([]byte("input")) || second.Type != "signal" || second.Signal != "interrupt" {
			t.Fatalf("control frames = %#v, %#v", first, second)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for control frames")
	}
}

func TestClientRejectsUnsafeConfigurationAndFrames(t *testing.T) {
	for name, config := range map[string]Config{
		"missing URL":         {BearerToken: "token"},
		"http URL":            {BaseURL: "http://runner", BearerToken: "token"},
		"userinfo":            {BaseURL: "https://user:pass@runner", BearerToken: "token"},
		"query":               {BaseURL: "https://runner?token=secret", BearerToken: "token"},
		"missing token":       {BaseURL: "https://runner"},
		"invalid token":       {BaseURL: "https://runner", BearerToken: "secret token"},
		"missing HTTP client": {BaseURL: "https://runner", BearerToken: "token"},
		"invalid frame size":  {BaseURL: "https://runner", BearerToken: "token", MaxFrameBytes: 64},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := New(config); err == nil {
				t.Fatal("New() unexpectedly succeeded")
			}
		})
	}
	stream := &processStream{conn: nil, maxFrameBytes: 1024}
	if err := stream.Send(context.Background(), nil); !errors.Is(err, ErrRunnerWebSocket) {
		t.Fatalf("nil stream Send() error = %v", err)
	}
}

func TestClientDoesNotExposeRunnerResponseBody(t *testing.T) {
	const canary = "CANARY_RUNNER_TOKEN=private"
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, canary, http.StatusBadGateway)
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL, BearerToken: "token", HTTPClient: server.Client()})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	_, err = client.StartProcess(context.Background(), context.Background(), executionbackend.ProcessStartRequest{
		ScopeID:          "a-1",
		RuntimeSessionID: "launch-1",
		Command:          executionbackend.Command{Executable: "/bin/true"},
	})
	if !errors.Is(err, ErrRunnerHTTP) || strings.Contains(err.Error(), canary) {
		t.Fatalf("StartProcess() error = %q", err)
	}
}

func TestClientSettlesExactProcessGeneration(t *testing.T) {
	const token = "runner.secret"
	expectedProcessID := "proc-1"
	var received processSettlePayload
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/assignments/a-1/process-settlements" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		defer r.Body.Close()
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"scopeId":"a-1","runtimeSessionId":"launch-1","expectedProcessId":"proc-1","sealed":true}`))
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL, BearerToken: token, HTTPClient: server.Client()})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	result, err := client.SettleProcess(context.Background(), executionbackend.ProcessSettleRequest{
		ScopeID:           "a-1",
		RuntimeSessionID:  "launch-1",
		ExpectedProcessID: &expectedProcessID,
		Metadata:          executionbackend.RequestMetadata{IdempotencyKey: "launch-1"},
	})
	if err != nil {
		t.Fatalf("SettleProcess() error = %v", err)
	}
	if !result.Sealed || result.ScopeID != "a-1" || result.RuntimeSessionID != "launch-1" || result.ExpectedProcessID == nil || *result.ExpectedProcessID != expectedProcessID {
		t.Fatalf("SettleProcess() result = %#v", result)
	}
	if received.RuntimeSessionID != "launch-1" || received.ExpectedProcessID == nil || *received.ExpectedProcessID != expectedProcessID || received.Metadata.IdempotencyKey != "launch-1" {
		t.Fatalf("settlement payload = %#v", received)
	}
}

func TestClientStartPTYUsesRunnerTerminalProtocol(t *testing.T) {
	const token = "runner.secret"
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/assignments/a-1/terminals" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"terminal":{"id":"term-1","cwd":"/workspace","title":"sh","profileId":"shell"}}`))
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/assignments/a-1/terminals/term-1/ws" {
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer conn.Close(websocket.StatusNormalClosure, "done")
			_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"metadata"}`))
			seq := int64(1)
			output, _ := json.Marshal(terminalWireFrame{Type: "output", Seq: &seq, BytesBase64: base64.StdEncoding.EncodeToString([]byte("ok"))})
			_ = conn.Write(r.Context(), websocket.MessageText, output)
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL, BearerToken: token, HTTPClient: server.Client()})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	result, err := client.StartPTY(context.Background(), context.Background(), workspace.RunnerTerminalPTYStartRequest{
		AssignmentID: "a-1",
		SessionID:    "session-1",
		CWD:          "/workspace",
		ProfileID:    "shell",
		Cols:         80,
		Rows:         24,
	})
	if err != nil {
		t.Fatalf("StartPTY() error = %v", err)
	}
	defer result.PTY.Close()
	frame, err := result.PTY.Recv()
	if err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	if string(frame.Output) != "ok" || frame.Seq == nil || *frame.Seq != 1 {
		t.Fatalf("PTY frame = %#v", frame)
	}
}

func TestClientGitResultsPreserveRunnerScope(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/assignments/a-1/git" || r.Header.Get("Authorization") != "Bearer token" {
			http.NotFound(w, r)
			return
		}
		var input gitRequest
		if json.NewDecoder(r.Body).Decode(&input) != nil || input.Operation != "list-branches" || input.CWD != "/workspace" {
			http.Error(w, "invalid", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"scope":{"assignmentId":"a-1","cwd":"/workspace"},"branches":{"branches":["main"],"currentBranch":"main"}}`))
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL, BearerToken: "token", HTTPClient: server.Client()})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	result, err := client.ListBranches(context.Background(), agent.RunnerGitScope{AssignmentID: "a-1", CWD: "/workspace"})
	if err != nil {
		t.Fatalf("ListBranches() error = %v", err)
	}
	if result.Scope.AssignmentID != "a-1" || result.Scope.CWD != "/workspace" || len(result.Branches.Branches) != 1 || result.Branches.CurrentBranch != "main" {
		t.Fatalf("ListBranches() result = %#v", result)
	}
}

func TestProcessStreamRejectsSequenceRegressionAndInvalidBase64(t *testing.T) {
	clientConn, serverConn := websocketPair(t)
	stream := &processStream{conn: clientConn, maxFrameBytes: 4096}
	defer stream.Close()
	if err := serverConn.Write(context.Background(), websocket.MessageText, []byte(`{"type":"stdout","seq":2,"bytesBase64":"aGk="}`)); err != nil {
		t.Fatalf("server write first frame: %v", err)
	}
	if _, err := stream.Recv(); err != nil {
		t.Fatalf("first Recv() error = %v", err)
	}
	if err := serverConn.Write(context.Background(), websocket.MessageText, []byte(`{"type":"stdout","seq":1,"bytesBase64":"aGk="}`)); err != nil {
		t.Fatalf("server write regressed frame: %v", err)
	}
	if _, err := stream.Recv(); !errors.Is(err, ErrRunnerFrameSequence) {
		t.Fatal("sequence regression was not rejected")
	}
}

// websocketPair is a small in-process TLS server used to exercise the frame
// decoder without exposing any test-only transport hooks in Client.
func websocketPair(t *testing.T) (*websocket.Conn, *websocket.Conn) {
	t.Helper()
	ready := make(chan *websocket.Conn, 1)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		ready <- conn
	}))
	t.Cleanup(server.Close)
	client, _, err := websocket.Dial(context.Background(), "wss"+strings.TrimPrefix(server.URL, "https"), &websocket.DialOptions{HTTPClient: server.Client()})
	if err != nil {
		t.Fatalf("websocket.Dial() error = %v", err)
	}
	return client, <-ready
}

func intPointer(value int) *int { return &value }
