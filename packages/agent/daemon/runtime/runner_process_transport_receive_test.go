package agentruntime

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestRunnerProcessConnectionBoundsReceiveQueue(t *testing.T) {
	t.Parallel()

	chunk := make([]byte, 1<<20)
	tests := []struct {
		name       string
		frames     []RunnerProcessFrame
		queuedWant int
	}{
		{
			name: "single oversized frame",
			frames: withRunnerProcessSequences([]RunnerProcessFrame{{
				Stdout: make([]byte, runnerProcessReceiveQueueMaxBytes+1),
			}}),
		},
		{
			name: "accumulated byte budget",
			frames: withRunnerProcessSequences([]RunnerProcessFrame{
				{Stdout: chunk}, {Stdout: chunk}, {Stdout: chunk},
				{Stdout: chunk}, {Stdout: chunk}, {Stdout: chunk},
				{Stdout: chunk}, {Stdout: chunk}, {Stdout: []byte{1}},
			}),
			queuedWant: 8,
		},
		{
			name:       "frame budget",
			frames:     withRunnerProcessSequences(make([]RunnerProcessFrame, runnerProcessReceiveQueueMaxFrames+1)),
			queuedWant: runnerProcessReceiveQueueMaxFrames,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			stream := &recordingRunnerProcessStream{frames: tt.frames}
			client := &recordingRunnerProcessClient{stream: stream}
			connection, err := mustRunnerProcessTransport(t, client).Start(
				context.Background(),
				ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			)
			if err != nil {
				t.Fatalf("Start() error = %v", err)
			}

			select {
			case <-client.ctx.Done():
			case <-time.After(time.Second):
				t.Fatal("output limit did not cancel runner process context")
			}
			for range tt.queuedWant {
				if _, err := connection.Recv(); err != nil {
					t.Fatalf("queued Recv() error = %v", err)
				}
			}
			if _, err := connection.Recv(); !errors.Is(err, ErrRunnerProcessOutputLimit) {
				t.Fatalf("terminal Recv() error = %v, want %v", err, ErrRunnerProcessOutputLimit)
			}
			closeErr := connection.Close()
			if !errors.Is(closeErr, ErrRunnerProcessStreamLost) ||
				!errors.Is(closeErr, ErrRunnerProcessOutputLimit) {
				t.Fatalf(
					"Close() error = %v, want stream-lost and output-limit sentinels",
					closeErr,
				)
			}
			calls := stream.snapshot()
			if calls.terminate != 0 || calls.kill != 0 {
				t.Fatalf(
					"Close() signaled unusable stream after output limit: terminate=%d kill=%d",
					calls.terminate,
					calls.kill,
				)
			}
		})
	}
}

func TestRunnerProcessConnectionDoesNotChargeSuppressedDiagnosticsToReceiveQueue(t *testing.T) {
	t.Parallel()

	streamErr := errors.New("runner stream failed")
	stream := newGatedErrorRunnerProcessStream(streamErr, withRunnerProcessSequences([]RunnerProcessFrame{{
		Stdout:  []byte("protocol"),
		Stderr:  make([]byte, runnerProcessReceiveQueueMaxBytes+1),
		Message: "runner-only lifecycle detail",
	}}))
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}

	frame, err := connection.Recv()
	if err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	if got := string(frame.Stdout); got != "protocol" {
		t.Fatalf("stdout = %q, want protocol", got)
	}
	if len(frame.Stderr) != 0 || frame.Message != "" {
		t.Fatalf("suppressed runner diagnostics reached consumer: %#v", frame)
	}

	stream.fail()
	if _, err := connection.Recv(); !errors.Is(err, streamErr) {
		t.Fatalf("terminal Recv() error = %v, want %v", err, streamErr)
	}
	if err := connection.Close(); !errors.Is(err, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want %v", err, ErrRunnerProcessStreamLost)
	}
}

func TestRunnerProcessConnectionDrainsQueuedFramesBeforeTerminalError(t *testing.T) {
	t.Parallel()

	streamErr := errors.New("runner stream failed")
	stream := newGatedErrorRunnerProcessStream(streamErr, withRunnerProcessSequences([]RunnerProcessFrame{
		{Stdout: []byte("one")},
		{Stdout: []byte("two")},
		{Stdout: []byte("three")},
	}))
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	runnerConnection := connection.(*runnerProcessConnection)
	waitForRunnerReceiveQueue(t, runnerConnection, 3)
	stream.fail()
	select {
	case <-runnerConnection.recvDone:
	case <-time.After(time.Second):
		t.Fatal("runner receive pump did not publish terminal error")
	}

	for index, want := range []string{"one", "two", "three"} {
		frame, err := connection.Recv()
		if err != nil {
			t.Fatalf("Recv() frame %d error = %v", index, err)
		}
		if got := string(frame.Stdout); got != want {
			t.Fatalf("Recv() frame %d stdout = %q, want %q", index, got, want)
		}
	}
	if _, err := connection.Recv(); !errors.Is(err, streamErr) {
		t.Fatalf("terminal Recv() error = %v, want %v", err, streamErr)
	}
	if err := connection.Close(); !errors.Is(err, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want %v", err, ErrRunnerProcessStreamLost)
	}
}

func TestRunnerProcessConnectionBroadcastsTerminalErrorToConcurrentReceivers(t *testing.T) {
	t.Parallel()

	streamErr := errors.New("runner stream failed")
	stream := newGatedErrorRunnerProcessStream(streamErr, nil)
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}

	const waiterCount = 32
	start := make(chan struct{})
	ready := make(chan struct{}, waiterCount)
	results := make(chan error, waiterCount)
	for range waiterCount {
		go func() {
			ready <- struct{}{}
			<-start
			_, err := connection.Recv()
			results <- err
		}()
	}
	for range waiterCount {
		<-ready
	}
	close(start)
	// Let every released receiver reach the empty-queue wait. recvDone is the
	// broadcast; recvSignal alone can release only one of these goroutines.
	for range 256 {
		runtime.Gosched()
	}
	stream.fail()

	for waiter := range waiterCount {
		select {
		case err := <-results:
			if !errors.Is(err, streamErr) {
				t.Fatalf("receiver %d error = %v, want %v", waiter, err, streamErr)
			}
		case <-time.After(time.Second):
			t.Fatalf("receiver %d remained blocked after terminal stream error", waiter)
		}
	}
	if err := connection.Close(); !errors.Is(err, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want %v", err, ErrRunnerProcessStreamLost)
	}
}

func waitForRunnerReceiveQueue(t *testing.T, connection *runnerProcessConnection, want int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for {
		connection.recvMu.Lock()
		got := len(connection.recvQueue)
		connection.recvMu.Unlock()
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("runner receive queue length = %d, want %d", got, want)
		}
		runtime.Gosched()
	}
}

func withRunnerProcessSequences(frames []RunnerProcessFrame) []RunnerProcessFrame {
	for index := range frames {
		frames[index].Seq = int64Pointer(int64(index + 1))
	}
	return frames
}

type gatedErrorRunnerProcessStream struct {
	frames   chan RunnerProcessFrame
	recvErr  error
	failOnce sync.Once
}

func newGatedErrorRunnerProcessStream(
	recvErr error,
	frames []RunnerProcessFrame,
) *gatedErrorRunnerProcessStream {
	stream := &gatedErrorRunnerProcessStream{
		frames:  make(chan RunnerProcessFrame, len(frames)),
		recvErr: recvErr,
	}
	for _, frame := range frames {
		stream.frames <- frame
	}
	return stream
}

func (*gatedErrorRunnerProcessStream) Send(context.Context, []byte) error {
	return nil
}

func (s *gatedErrorRunnerProcessStream) Recv() (RunnerProcessFrame, error) {
	frame, ok := <-s.frames
	if !ok {
		return RunnerProcessFrame{}, s.recvErr
	}
	return frame, nil
}

func (*gatedErrorRunnerProcessStream) CloseInput(context.Context) error {
	return nil
}

func (*gatedErrorRunnerProcessStream) Signal(context.Context, RunnerProcessSignal) error {
	return nil
}

func (*gatedErrorRunnerProcessStream) Terminate(context.Context) error {
	return nil
}

func (*gatedErrorRunnerProcessStream) Kill(context.Context) error {
	return nil
}

func (*gatedErrorRunnerProcessStream) Close() error {
	return nil
}

func (s *gatedErrorRunnerProcessStream) fail() {
	s.failOnce.Do(func() {
		close(s.frames)
	})
}
