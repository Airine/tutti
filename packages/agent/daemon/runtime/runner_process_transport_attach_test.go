package agentruntime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestRunnerProcessTransportAttachMapsExactRecoveryTupleAndCursor(t *testing.T) {
	t.Parallel()

	exitCode := 0
	stream := &recordingRunnerProcessStream{frames: []RunnerProcessFrame{
		{Seq: int64Pointer(42), Stdout: []byte("protocol")},
		{Seq: int64Pointer(43), ExitCode: &exitCode},
	}}
	client := &recordingRunnerProcessClient{
		attachStream: stream,
		onAttach: func(request RunnerProcessAttachRequest) {
			*request.AfterSeq = 100
		},
	}
	transport := mustRunnerProcessTransport(t, client)
	afterSeq := int64(41)
	connection, err := transport.Attach(context.Background(), ProcessAttachSpec{
		RoomID:    " assignment-1 ",
		LaunchID:  "launch-1",
		ProcessID: " opaque/process:1 ",
		AfterSeq:  &afterSeq,
	})
	if err != nil {
		t.Fatalf("Attach() error = %v", err)
	}
	afterSeq = 99
	want := RunnerProcessAttachRequest{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "launch-1",
		ProcessID:        " opaque/process:1 ",
		AfterSeq:         int64Pointer(41),
		Metadata:         executionbackend.RequestMetadata{IdempotencyKey: "launch-1"},
	}
	if got := client.attachRequest; got.ScopeID != want.ScopeID ||
		got.RuntimeSessionID != want.RuntimeSessionID || got.ProcessID != want.ProcessID ||
		got.AfterSeq == nil || *got.AfterSeq != *want.AfterSeq || got.Metadata != want.Metadata {
		t.Fatalf("attach request = %#v, want %#v", got, want)
	}
	if identity := connection.DurableProcessIdentity(); identity != (DurableProcessIdentity{
		LaunchID: "launch-1", ProcessID: " opaque/process:1 ",
	}) {
		t.Fatalf("durable identity = %#v", identity)
	}
	encodedIdentity, err := json.Marshal(connection.DurableProcessIdentity())
	if err != nil || string(encodedIdentity) != "{}" {
		t.Fatalf("durable identity JSON = %q, %v; want {}", encodedIdentity, err)
	}
	frame, err := connection.Recv()
	if err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	if frame.Seq == nil || *frame.Seq != 42 || string(frame.Stdout) != "protocol" {
		t.Fatalf("Recv() frame = %#v", frame)
	}
	if err := connection.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
}

func TestRunnerProcessTransportAttachRejectsInvalidRecoveryTupleBeforeRunnerCall(t *testing.T) {
	t.Parallel()

	negativeSeq := int64(-1)
	aboveSafeSeq := executionbackend.MaxSequence + 1
	tests := []struct {
		name string
		spec ProcessAttachSpec
		want error
	}{
		{name: "assignment missing", spec: ProcessAttachSpec{LaunchID: "launch-1", ProcessID: "process-1"}, want: ErrRunnerAssignmentIDRequired},
		{name: "assignment mismatch", spec: ProcessAttachSpec{RoomID: "assignment-2", LaunchID: "launch-1", ProcessID: "process-1"}, want: ErrRunnerAssignmentIDMismatch},
		{name: "launch missing", spec: ProcessAttachSpec{RoomID: "assignment-1", ProcessID: "process-1"}, want: ErrRunnerProcessLaunchIDRequired},
		{name: "launch invalid", spec: ProcessAttachSpec{RoomID: "assignment-1", LaunchID: "launch id", ProcessID: "process-1"}, want: ErrRunnerProcessLaunchIDInvalid},
		{name: "process missing", spec: ProcessAttachSpec{RoomID: "assignment-1", LaunchID: "launch-1"}, want: executionbackend.ErrProcessIDRequired},
		{name: "process control", spec: ProcessAttachSpec{RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process\nCANARY"}, want: executionbackend.ErrProcessIDInvalid},
		{name: "after negative", spec: ProcessAttachSpec{RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1", AfterSeq: &negativeSeq}, want: executionbackend.ErrProcessAfterSeqInvalid},
		{name: "after unsafe", spec: ProcessAttachSpec{RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1", AfterSeq: &aboveSafeSeq}, want: executionbackend.ErrProcessAfterSeqInvalid},
	}
	client := &recordingRunnerProcessClient{attachStream: &recordingRunnerProcessStream{}}
	transport := mustRunnerProcessTransport(t, client)
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			connection, err := transport.Attach(context.Background(), test.spec)
			if connection != nil || !errors.Is(err, test.want) {
				t.Fatalf("Attach() = (%T, %v), want nil, %v", connection, err, test.want)
			}
		})
	}
	if client.attachCallCount != 0 {
		t.Fatalf("runner attach calls = %d, want 0", client.attachCallCount)
	}
}

func TestRunnerProcessTransportAttachSanitizesErrorAndClosesReturnedStream(t *testing.T) {
	t.Parallel()

	attachErr := errors.New("runner attach failed: CANARY_TOKEN=/srv/private/runner.env")
	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{attachStream: stream, attachErr: attachErr}
	connection, err := mustRunnerProcessTransport(t, client).Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if connection != nil || !errors.Is(err, attachErr) {
		t.Fatalf("Attach() = (%T, %v), want nil wrapping cause", connection, err)
	}
	if got := err.Error(); got != "runner execution operation failed: process_attach" ||
		strings.Contains(got, "CANARY") || strings.Contains(got, "/srv/private") {
		t.Fatalf("Attach() leaked runner error: %q", got)
	}
	if calls := stream.snapshot().close; calls != 1 {
		t.Fatalf("stream close calls = %d, want 1", calls)
	}
	if !errors.Is(client.attachCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", client.attachCtx.Err())
	}
}

func TestRunnerProcessTransportAttachRejectsTypedNilStream(t *testing.T) {
	t.Parallel()

	var typedNil *recordingRunnerProcessStream
	client := &recordingRunnerProcessClient{attachStream: typedNil}
	connection, err := mustRunnerProcessTransport(t, client).Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if connection != nil || !errors.Is(err, ErrRunnerProcessStreamRequired) {
		t.Fatalf("Attach() = (%T, %v), want nil, %v", connection, err, ErrRunnerProcessStreamRequired)
	}
	if !errors.Is(client.attachCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", client.attachCtx.Err())
	}
}

func TestNilRunnerProcessTransportAttachRequiresClient(t *testing.T) {
	t.Parallel()

	var transport *runnerProcessTransport
	connection, err := transport.Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if connection != nil || !errors.Is(err, ErrRunnerProcessClientRequired) {
		t.Fatalf("Attach() = (%T, %v), want nil, %v", connection, err, ErrRunnerProcessClientRequired)
	}
}

func TestRunnerAttachedProcessTransportFailureOnlyReleasesAttachment(t *testing.T) {
	t.Parallel()

	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{attachStream: stream}
	connection, err := mustRunnerProcessTransport(t, client).Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if err != nil {
		t.Fatalf("Attach() error = %v", err)
	}
	if _, err := connection.Recv(); !errors.Is(err, io.EOF) {
		t.Fatalf("Recv() error = %v, want wrapped EOF", err)
	}
	if !errors.Is(client.attachCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", client.attachCtx.Err())
	}
	if calls := stream.snapshot(); calls.terminate != 0 || calls.kill != 0 {
		t.Fatalf("transport failure policy signals = terminate:%d kill:%d, want zero", calls.terminate, calls.kill)
	}
	if err := connection.Close(); !errors.Is(err, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want %v", err, ErrRunnerProcessStreamLost)
	}
	if calls := stream.snapshot(); calls.terminate != 0 || calls.kill != 0 || calls.close != 1 {
		t.Fatalf(
			"closed transport failure calls = terminate:%d kill:%d close:%d, want 0, 0, 1",
			calls.terminate,
			calls.kill,
			calls.close,
		)
	}
}

func TestRunnerProcessTransportAttachHandoffCancellationRaceDoesNotOrphan(t *testing.T) {
	t.Parallel()

	type attachResult struct {
		connection DurableProcessConnection
		err        error
	}
	for iteration := range 64 {
		ctx, cancel := context.WithCancel(context.Background())
		stream := newBlockingExitRunnerProcessStream()
		attachEntered := make(chan struct{})
		returnStream := make(chan struct{})
		var attachmentCtx context.Context
		client := runnerProcessAttachClientFunc(func(
			_ context.Context,
			lifetimeCtx context.Context,
			_ RunnerProcessAttachRequest,
		) (RunnerProcessStream, error) {
			attachmentCtx = lifetimeCtx
			close(attachEntered)
			<-returnStream
			return stream, nil
		})
		transport := mustRunnerProcessTransport(t, client)
		result := make(chan attachResult, 1)
		go func() {
			connection, err := transport.Attach(ctx, ProcessAttachSpec{
				RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
			})
			result <- attachResult{connection: connection, err: err}
		}()
		<-attachEntered

		race := make(chan struct{})
		var racers sync.WaitGroup
		racers.Add(2)
		go func() {
			defer racers.Done()
			<-race
			cancel()
		}()
		go func() {
			defer racers.Done()
			<-race
			close(returnStream)
		}()
		close(race)
		racers.Wait()

		attached := <-result
		switch {
		case attached.err == nil:
			if attached.connection == nil {
				t.Fatalf("iteration %d: successful Attach() connection = nil", iteration)
			}
			if err := attached.connection.Close(); err != nil {
				t.Fatalf("iteration %d: Close() error = %v", iteration, err)
			}
		case errors.Is(attached.err, context.Canceled):
			if attached.connection != nil {
				t.Fatalf("iteration %d: canceled Attach() connection = %T", iteration, attached.connection)
			}
		default:
			t.Fatalf("iteration %d: Attach() error = %v", iteration, attached.err)
		}
		if !errors.Is(attachmentCtx.Err(), context.Canceled) {
			t.Fatalf("iteration %d: attachment context error = %v, want canceled", iteration, attachmentCtx.Err())
		}
		_, _, _, closeCalls := stream.snapshot()
		if closeCalls != 1 {
			t.Fatalf("iteration %d: stream close calls = %d, want 1", iteration, closeCalls)
		}
	}
}

func TestRunnerProcessTransportAttachHonorsStartDeadlineWithoutLifetimeDeadline(t *testing.T) {
	t.Parallel()

	deadline := time.Now().Add(50 * time.Millisecond)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()

	var observedDeadline time.Time
	var attachmentCtx context.Context
	client := runnerProcessAttachClientFunc(func(
		startCtx context.Context,
		lifetimeCtx context.Context,
		_ RunnerProcessAttachRequest,
	) (RunnerProcessStream, error) {
		var ok bool
		observedDeadline, ok = startCtx.Deadline()
		if !ok {
			t.Fatal("AttachProcess start context has no deadline")
		}
		if _, ok := lifetimeCtx.Deadline(); ok {
			t.Fatal("attachment lifetime context inherited start deadline")
		}
		attachmentCtx = lifetimeCtx
		<-lifetimeCtx.Done()
		return nil, startCtx.Err()
	})

	connection, err := mustRunnerProcessTransport(t, client).Attach(ctx, ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if connection != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Attach() = (%T, %v), want nil, deadline exceeded", connection, err)
	}
	if !observedDeadline.Equal(deadline) {
		t.Fatalf("AttachProcess start deadline = %v, want %v", observedDeadline, deadline)
	}
	if !errors.Is(attachmentCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", attachmentCtx.Err())
	}
}

func TestRunnerAttachedProcessRejectsSequenceDuplicateAfterCursor(t *testing.T) {
	t.Parallel()

	afterSeq := int64(10)
	stream := &recordingRunnerProcessStream{frames: []RunnerProcessFrame{
		{Seq: int64Pointer(11), Stdout: []byte("first")},
		{Seq: int64Pointer(11), Stdout: []byte("duplicate")},
	}}
	client := &recordingRunnerProcessClient{attachStream: stream}
	connection, err := mustRunnerProcessTransport(t, client).Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1", AfterSeq: &afterSeq,
	})
	if err != nil {
		t.Fatalf("Attach() error = %v", err)
	}
	frame, err := connection.Recv()
	if err != nil || frame.Seq == nil || *frame.Seq != 11 || string(frame.Stdout) != "first" {
		t.Fatalf("first Recv() = (%#v, %v), want sequence 11", frame, err)
	}
	if _, err := connection.Recv(); !errors.Is(err, ErrRunnerProcessSequenceRegression) {
		t.Fatalf("duplicate Recv() error = %v, want %v", err, ErrRunnerProcessSequenceRegression)
	}
	if !errors.Is(client.attachCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", client.attachCtx.Err())
	}
	if calls := stream.snapshot(); calls.terminate != 1 || calls.kill != 0 {
		t.Fatalf("sequence policy signals = terminate:%d kill:%d, want 1, 0", calls.terminate, calls.kill)
	}
	_ = connection.Close()
}

func TestRunnerProcessConnectionRejectsMissingAndRegressedSequence(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		frames []RunnerProcessFrame
		want   error
		read   int
	}{
		{name: "missing", frames: []RunnerProcessFrame{{Stdout: []byte("one")}}, want: ErrRunnerProcessSequenceRequired},
		{name: "invalid", frames: []RunnerProcessFrame{{Seq: int64Pointer(executionbackend.MaxSequence + 1)}}, want: ErrRunnerProcessSequenceInvalid},
		{name: "regressed", frames: []RunnerProcessFrame{{Seq: int64Pointer(2)}, {Seq: int64Pointer(2)}}, want: ErrRunnerProcessSequenceRegression, read: 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			stream := &recordingRunnerProcessStream{frames: test.frames}
			client := &recordingRunnerProcessClient{stream: stream}
			connection, err := mustRunnerProcessTransport(t, client).Start(context.Background(), ProcessSpec{
				Provider:       ProviderCodex,
				AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"},
			})
			if err != nil {
				t.Fatalf("Start() error = %v", err)
			}
			for range test.read {
				if _, err := connection.Recv(); err != nil {
					t.Fatalf("Recv() queued frame error = %v", err)
				}
			}
			if _, err := connection.Recv(); !errors.Is(err, test.want) {
				t.Fatalf("Recv() error = %v, want %v", err, test.want)
			}
			if !errors.Is(client.ctx.Err(), context.Canceled) {
				t.Fatalf("process lifetime error = %v, want canceled", client.ctx.Err())
			}
			if calls := stream.snapshot(); calls.terminate != 0 || calls.kill != 0 {
				t.Fatalf("started stream policy signals = terminate:%d kill:%d", calls.terminate, calls.kill)
			}
			_ = connection.Close()
		})
	}
}

func TestRunnerAttachedProcessSequenceFailureUsesCancellableStop(t *testing.T) {
	t.Parallel()

	stream := newContextBlockingProcessStream()
	client := &recordingRunnerProcessClient{attachStream: stream}
	connection, err := mustRunnerProcessTransport(t, client).Attach(context.Background(), ProcessAttachSpec{
		RoomID: "assignment-1", LaunchID: "launch-1", ProcessID: "process-1",
	})
	if err != nil {
		t.Fatalf("Attach() error = %v", err)
	}
	startedAt := time.Now()
	if _, err := connection.Recv(); !errors.Is(err, ErrRunnerProcessSequenceRequired) {
		t.Fatalf("Recv() error = %v, want %v", err, ErrRunnerProcessSequenceRequired)
	}
	if elapsed := time.Since(startedAt); elapsed < runnerProcessPolicyStopTimeout || elapsed > time.Second {
		t.Fatalf("bounded terminate elapsed = %v", elapsed)
	}
	terminateCalls, killCalls, terminateErr := stream.snapshot()
	if terminateCalls != 1 || killCalls != 1 || !errors.Is(terminateErr, context.DeadlineExceeded) {
		t.Fatalf("policy stop = terminate:%d kill:%d err:%v", terminateCalls, killCalls, terminateErr)
	}
	if !errors.Is(client.attachCtx.Err(), context.Canceled) {
		t.Fatalf("attachment context error = %v, want canceled", client.attachCtx.Err())
	}
	_ = connection.Close()
}

type contextBlockingProcessStream struct {
	mu             sync.Mutex
	recvOnce       sync.Once
	terminateCalls int
	killCalls      int
	terminateErr   error
}

func newContextBlockingProcessStream() *contextBlockingProcessStream {
	return &contextBlockingProcessStream{}
}

func (*contextBlockingProcessStream) Send(context.Context, []byte) error { return nil }
func (*contextBlockingProcessStream) CloseInput(context.Context) error   { return nil }
func (*contextBlockingProcessStream) Signal(context.Context, executionbackend.Signal) error {
	return nil
}
func (*contextBlockingProcessStream) Close() error { return nil }

func (s *contextBlockingProcessStream) Recv() (RunnerProcessFrame, error) {
	delivered := false
	s.recvOnce.Do(func() { delivered = true })
	if delivered {
		return RunnerProcessFrame{Stdout: []byte("missing sequence")}, nil
	}
	return RunnerProcessFrame{}, io.EOF
}

func (s *contextBlockingProcessStream) Terminate(ctx context.Context) error {
	<-ctx.Done()
	s.mu.Lock()
	s.terminateCalls++
	s.terminateErr = ctx.Err()
	s.mu.Unlock()
	return ctx.Err()
}

func (s *contextBlockingProcessStream) Kill(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	default:
	}
	s.mu.Lock()
	s.killCalls++
	s.mu.Unlock()
	return nil
}

func (s *contextBlockingProcessStream) snapshot() (int, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.terminateCalls, s.killCalls, s.terminateErr
}

type runnerProcessAttachClientFunc func(
	context.Context,
	context.Context,
	RunnerProcessAttachRequest,
) (RunnerProcessStream, error)

func (runnerProcessAttachClientFunc) StartProcess(
	context.Context,
	context.Context,
	RunnerProcessStartRequest,
) (RunnerProcessStartResult, error) {
	return RunnerProcessStartResult{}, errors.New("unexpected process start")
}

func (f runnerProcessAttachClientFunc) AttachProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerProcessAttachRequest,
) (RunnerProcessStream, error) {
	return f(startCtx, lifetimeCtx, request)
}
