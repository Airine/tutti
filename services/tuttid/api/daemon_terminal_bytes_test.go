package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	workspaceapi "github.com/tutti-os/tutti/services/tuttid/api/workspace"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestTerminalOutputWebSocketPreservesSplitAndInvalidUTF8Bytes(t *testing.T) {
	const terminalID = "terminal-bytes"
	first := []byte{0xe4, 0xbd}
	second := []byte{0xa0}
	invalid := []byte{0xff, 0x00, 0xfe, 0x80}
	events := make(chan workspaceservice.TerminalStreamEvent, 3)
	for index, raw := range [][]byte{first, second, invalid} {
		seq := int64(index + 1)
		events <- workspaceservice.TerminalStreamEvent{
			Type:      workspaceservice.TerminalStreamEventOutput,
			SessionID: terminalID,
			Data:      string(raw),
			Seq:       &seq,
		}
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
					ID:     terminalID,
					Status: workspaceservice.TerminalStatusRunning,
				},
			}, nil
		},
	}
	api := DaemonAPI{TerminalService: service}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		request.SetPathValue("workspaceID", "assignment-1")
		request.SetPathValue("terminalID", terminalID)
		api.attachWorkspaceTerminalWebSocket(w, request)
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	connection, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("websocket.Dial() error = %v", err)
	}
	defer func() {
		_ = connection.CloseNow()
	}()

	decoded := make([][]byte, 0, 3)
	for wantSeq := int64(1); wantSeq <= 3; wantSeq++ {
		_, payload, err := connection.Read(ctx)
		if err != nil {
			t.Fatalf("Read() seq %d error = %v", wantSeq, err)
		}
		var event tuttigenerated.WorkspaceTerminalStreamEvent
		if err := json.Unmarshal(payload, &event); err != nil {
			t.Fatalf("decode output JSON seq %d: %v; payload=%q", wantSeq, err, payload)
		}
		if event.Type != tuttigenerated.WorkspaceTerminalStreamEventTypeOutput ||
			event.Seq == nil || *event.Seq != wantSeq || event.BytesBase64 == nil {
			t.Fatalf("output event seq %d = %#v", wantSeq, event)
		}
		raw, err := base64.StdEncoding.DecodeString(*event.BytesBase64)
		if err != nil {
			t.Fatalf("decode bytesBase64 seq %d: %v", wantSeq, err)
		}
		decoded = append(decoded, raw)
	}

	joined := append(append([]byte(nil), decoded[0]...), decoded[1]...)
	if string(joined) != "你" {
		t.Fatalf("split output bytes = %x (%q), want UTF-8 for 你", joined, joined)
	}
	if !bytes.Equal(decoded[2], invalid) {
		t.Fatalf("invalid output bytes = %x, want %x", decoded[2], invalid)
	}
}

func TestTerminalSnapshotJSONPreservesInvalidUTF8Bytes(t *testing.T) {
	invalid := []byte{0xff, 0x00, 0xfe, 0x80}
	service := &terminalBytesServiceStub{
		snapshot: func(context.Context, string, string) (workspaceservice.TerminalSnapshot, error) {
			return workspaceservice.TerminalSnapshot{Data: string(invalid)}, nil
		},
	}

	response, err := (DaemonAPI{TerminalService: service}).GetWorkspaceTerminalSnapshot(
		context.Background(),
		tuttigenerated.GetWorkspaceTerminalSnapshotRequestObject{
			WorkspaceID: "assignment-1",
			TerminalID:  "terminal-bytes",
		},
	)
	if err != nil {
		t.Fatalf("GetWorkspaceTerminalSnapshot() error = %v", err)
	}
	got, ok := response.(tuttigenerated.GetWorkspaceTerminalSnapshot200JSONResponse)
	if !ok {
		t.Fatalf("GetWorkspaceTerminalSnapshot() response = %T", response)
	}
	payload, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal snapshot JSON: %v", err)
	}
	var decoded tuttigenerated.WorkspaceTerminalSnapshotResponse
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("decode snapshot JSON: %v; payload=%q", err, payload)
	}
	if decoded.Snapshot.BytesBase64 == nil {
		t.Fatalf("snapshot JSON has no bytesBase64: %s", payload)
	}
	raw, err := base64.StdEncoding.DecodeString(*decoded.Snapshot.BytesBase64)
	if err != nil {
		t.Fatalf("decode snapshot bytesBase64: %v", err)
	}
	if !bytes.Equal(raw, invalid) {
		t.Fatalf("snapshot bytes = %x, want %x", raw, invalid)
	}
}

func TestTerminalBytesBase64IsOmittedFromNonOutputEvents(t *testing.T) {
	for _, eventType := range []workspaceservice.TerminalStreamEventType{
		workspaceservice.TerminalStreamEventGap,
		workspaceservice.TerminalStreamEventMeta,
		workspaceservice.TerminalStreamEventState,
		workspaceservice.TerminalStreamEventExit,
		workspaceservice.TerminalStreamEventError,
	} {
		eventType := eventType
		t.Run(string(eventType), func(t *testing.T) {
			generated := generatedTerminalStreamEvent(workspaceservice.TerminalStreamEvent{
				Type:      eventType,
				SessionID: "terminal-1",
				Data:      string([]byte{0xff}),
			})
			if generated.BytesBase64 != nil {
				t.Fatalf("bytesBase64 = %q for %s event", *generated.BytesBase64, eventType)
			}
			payload, err := json.Marshal(generated)
			if err != nil {
				t.Fatalf("marshal %s event: %v", eventType, err)
			}
			if bytes.Contains(payload, []byte(`"bytesBase64"`)) {
				t.Fatalf("%s event unexpectedly contains bytesBase64: %s", eventType, payload)
			}
		})
	}
}

func TestTerminalBytesBase64IsPresentForEmptyOutputAndSnapshot(t *testing.T) {
	output := generatedTerminalStreamEvent(workspaceservice.TerminalStreamEvent{
		Type:      workspaceservice.TerminalStreamEventOutput,
		SessionID: "terminal-1",
	})
	if output.BytesBase64 == nil || *output.BytesBase64 != "" {
		t.Fatalf("empty output bytesBase64 = %v, want pointer to empty base64 payload", output.BytesBase64)
	}
	snapshot := generatedTerminalSnapshot(workspaceservice.TerminalSnapshot{})
	if snapshot.BytesBase64 == nil || *snapshot.BytesBase64 != "" {
		t.Fatalf("empty snapshot bytesBase64 = %v, want pointer to empty base64 payload", snapshot.BytesBase64)
	}
}

type terminalBytesServiceStub struct {
	workspaceapi.TerminalService
	snapshot func(context.Context, string, string) (workspaceservice.TerminalSnapshot, error)
}

func (s *terminalBytesServiceStub) Snapshot(
	ctx context.Context,
	workspaceID string,
	terminalID string,
) (workspaceservice.TerminalSnapshot, error) {
	return s.snapshot(ctx, workspaceID, terminalID)
}
