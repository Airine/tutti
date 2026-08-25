package workspace

import (
	"context"
	"errors"
	"io"
	"reflect"
	"testing"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestExecutionBackendRunnerTerminalClientMapsCanonicalPTYContract(t *testing.T) {
	t.Parallel()

	stream := &recordingExecutionPTYStream{}
	starter := &recordingExecutionPTYStarter{result: executionbackend.PTYStartResult{
		PTYID:            "opaque/pty:1 ",
		WorkingDirectory: "/workspace/repo",
		ProfileID:        "profile-1",
		Title:            "runner-shell",
		Stream:           stream,
	}}
	client, err := NewExecutionBackendRunnerTerminalClient(starter, &recordingExecutionPTYAttacher{})
	if err != nil {
		t.Fatalf("NewExecutionBackendRunnerTerminalClient() error = %v", err)
	}
	initialInput := []byte("echo ready\r")
	result, err := client.StartPTY(context.Background(), context.Background(), RunnerTerminalPTYStartRequest{
		AssignmentID: "assignment-1",
		SessionID:    "terminal-1",
		CWD:          "/workspace/repo",
		ProfileID:    "profile-1",
		Cols:         120,
		Rows:         40,
		InitialInput: initialInput,
	})
	if err != nil {
		t.Fatalf("StartPTY() error = %v", err)
	}
	want := executionbackend.PTYStartRequest{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "terminal-1",
		Purpose:          terminalExecutionPurpose,
		WorkingDirectory: "/workspace/repo",
		ProfileID:        "profile-1",
		Size:             executionbackend.PTYSize{Cols: 120, Rows: 40},
		InitialInput:     []byte("echo ready\r"),
		Metadata: executionbackend.RequestMetadata{
			IdempotencyKey: "terminal-1",
		},
	}
	if !reflect.DeepEqual(starter.request, want) {
		t.Fatalf("canonical request = %#v, want %#v", starter.request, want)
	}
	starter.request.InitialInput[0] = 'X'
	if string(initialInput) != "echo ready\r" {
		t.Fatalf("StartPTY() shared caller input: %q", initialInput)
	}
	if result.PTY == nil || result.PTYID != "opaque/pty:1 " ||
		result.CWD != "/workspace/repo" || result.Title != "runner-shell" ||
		result.ProfileID == nil || *result.ProfileID != "profile-1" {
		t.Fatalf("runner result = %#v", result)
	}

	if err := result.PTY.Write(context.Background(), []byte("input")); err != nil {
		t.Fatalf("Write() error = %v", err)
	}
	if err := result.PTY.Resize(context.Background(), TerminalPTYSize{Cols: 90, Rows: 25}); err != nil {
		t.Fatalf("Resize() error = %v", err)
	}
	type terminateContextKey struct{}
	terminateCtx := context.WithValue(context.Background(), terminateContextKey{}, "sentinel")
	if err := result.PTY.Terminate(terminateCtx); err != nil {
		t.Fatalf("Terminate() error = %v", err)
	}
	if string(stream.sent) != "input" || stream.size != (executionbackend.PTYSize{Cols: 90, Rows: 25}) || stream.terminateCalls != 1 {
		t.Fatalf("canonical stream calls = sent:%q size:%#v terminate:%d", stream.sent, stream.size, stream.terminateCalls)
	}
	if stream.terminateCtx != terminateCtx {
		t.Fatal("Terminate() did not propagate the caller context")
	}
	seq := int64(7)
	gapEnd := int64(6)
	rawOutput := []byte("remote-output")
	stream.recv = executionbackend.PTYFrame{
		Seq:    &seq,
		Data:   rawOutput,
		GapEnd: &gapEnd,
	}
	frame, err := result.PTY.Recv()
	if err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	if string(frame.Output) != "remote-output" || frame.Seq == nil || *frame.Seq != 7 ||
		frame.GapEnd == nil || *frame.GapEnd != 6 {
		t.Fatalf("terminal frame = %#v", frame)
	}
	rawOutput[0] = 'X'
	if string(frame.Output) != "remote-output" {
		t.Fatalf("Recv() shared canonical frame output: %q", frame.Output)
	}
}

func TestExecutionBackendRunnerTerminalClientMapsCanonicalPTYAttachContract(t *testing.T) {
	t.Parallel()

	stream := &recordingExecutionPTYStream{}
	attacher := &recordingExecutionPTYAttacher{stream: stream}
	client, err := NewExecutionBackendRunnerTerminalClient(&recordingExecutionPTYStarter{}, attacher)
	if err != nil {
		t.Fatalf("NewExecutionBackendRunnerTerminalClient() error = %v", err)
	}
	afterSeq := int64(17)
	pty, err := client.AttachPTY(context.Background(), context.Background(), RunnerTerminalPTYAttachRequest{
		AssignmentID: "assignment-1",
		SessionID:    "terminal-1",
		PTYID:        "opaque/pty:1 ",
		AfterSeq:     &afterSeq,
	})
	if err != nil {
		t.Fatalf("AttachPTY() error = %v", err)
	}
	want := executionbackend.PTYAttachRequest{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "terminal-1",
		PTYID:            "opaque/pty:1 ",
		AfterSeq:         func() *int64 { value := int64(17); return &value }(),
	}
	if !reflect.DeepEqual(attacher.request, want) {
		t.Fatalf("canonical attach request = %#v, want %#v", attacher.request, want)
	}
	*attacher.request.AfterSeq = 99
	if afterSeq != 17 {
		t.Fatalf("AttachPTY() shared caller AfterSeq: %d", afterSeq)
	}
	if pty == nil {
		t.Fatal("AttachPTY() PTY = nil")
	}
	if err := pty.Write(context.Background(), []byte("attached")); err != nil {
		t.Fatalf("attached Write() error = %v", err)
	}
	if string(stream.sent) != "attached" {
		t.Fatalf("attached stream input = %q", stream.sent)
	}
}

func TestExecutionBackendRunnerTerminalClientRejectsUnsafeAttachCursorBeforeTransport(t *testing.T) {
	t.Parallel()

	attacher := &recordingExecutionPTYAttacher{}
	client, err := NewExecutionBackendRunnerTerminalClient(&recordingExecutionPTYStarter{}, attacher)
	if err != nil {
		t.Fatalf("NewExecutionBackendRunnerTerminalClient() error = %v", err)
	}
	afterSeq := executionbackend.MaxSequence + 1
	pty, err := client.AttachPTY(context.Background(), context.Background(), RunnerTerminalPTYAttachRequest{
		AssignmentID: "assignment-1",
		SessionID:    "terminal-1",
		PTYID:        "pty-1",
		AfterSeq:     &afterSeq,
	})
	if pty != nil || !errors.Is(err, executionbackend.ErrPTYAfterSeqInvalid) {
		t.Fatalf("AttachPTY() = (%T, %v), want nil, %v", pty, err, executionbackend.ErrPTYAfterSeqInvalid)
	}
	if attacher.request.RuntimeSessionID != "" {
		t.Fatalf("transport received invalid attach request: %#v", attacher.request)
	}
}

func TestNewExecutionBackendRunnerTerminalClientRejectsTypedNil(t *testing.T) {
	t.Parallel()

	var typedNilStarter *recordingExecutionPTYStarter
	var typedNilAttacher *recordingExecutionPTYAttacher
	tests := []struct {
		name     string
		starter  executionbackend.PTYStarter
		attacher executionbackend.PTYAttacher
	}{
		{name: "starter", starter: typedNilStarter, attacher: &recordingExecutionPTYAttacher{}},
		{name: "attacher", starter: &recordingExecutionPTYStarter{}, attacher: typedNilAttacher},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			client, err := NewExecutionBackendRunnerTerminalClient(test.starter, test.attacher)
			if client != nil || !errors.Is(err, ErrRunnerTerminalClientRequired) {
				t.Fatalf("constructor = (%#v, %v), want nil, %v", client, err, ErrRunnerTerminalClientRequired)
			}
		})
	}
}

type recordingExecutionPTYStarter struct {
	request executionbackend.PTYStartRequest
	result  executionbackend.PTYStartResult
	err     error
}

func (s *recordingExecutionPTYStarter) StartPTY(
	_ context.Context,
	_ context.Context,
	request executionbackend.PTYStartRequest,
) (executionbackend.PTYStartResult, error) {
	s.request = request.Clone()
	return s.result, s.err
}

type recordingExecutionPTYAttacher struct {
	request executionbackend.PTYAttachRequest
	stream  executionbackend.PTYStream
	err     error
}

func (a *recordingExecutionPTYAttacher) AttachPTY(
	_ context.Context,
	_ context.Context,
	request executionbackend.PTYAttachRequest,
) (executionbackend.PTYStream, error) {
	a.request = request.Clone()
	return a.stream, a.err
}

type recordingExecutionPTYStream struct {
	sent           []byte
	size           executionbackend.PTYSize
	terminateCalls int
	terminateCtx   context.Context
	recv           executionbackend.PTYFrame
}

func (s *recordingExecutionPTYStream) Recv() (executionbackend.PTYFrame, error) {
	if s.recv.Data != nil || s.recv.Seq != nil || s.recv.GapEnd != nil || s.recv.Exit != nil {
		frame := s.recv
		s.recv = executionbackend.PTYFrame{}
		return frame, nil
	}
	return executionbackend.PTYFrame{}, io.EOF
}

func (s *recordingExecutionPTYStream) Send(data []byte) error {
	s.sent = append([]byte(nil), data...)
	return nil
}

func (s *recordingExecutionPTYStream) Resize(size executionbackend.PTYSize) error {
	s.size = size
	return nil
}

func (*recordingExecutionPTYStream) Signal(executionbackend.Signal) error {
	return nil
}

func (s *recordingExecutionPTYStream) Terminate(ctx context.Context) error {
	s.terminateCalls++
	s.terminateCtx = ctx
	return nil
}

func (*recordingExecutionPTYStream) Kill() error {
	return nil
}

func (*recordingExecutionPTYStream) Close() error {
	return nil
}
