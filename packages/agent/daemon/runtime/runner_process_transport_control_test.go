package agentruntime

import (
	"context"
	"errors"
	"io"
	"sync"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestRunnerProcessConnectionCancelsBlockedInputControls(t *testing.T) {
	t.Parallel()

	stream := newContextBlockedControlProcessStream()
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	runnerConnection := connection.(*runnerProcessConnection)
	runnerConnection.controlTimeout = 25 * time.Millisecond

	tests := []struct {
		name      string
		operation executionbackend.RunnerOperation
		call      func() error
	}{
		{name: "send", operation: executionbackend.RunnerOperationProcessSend, call: func() error {
			return connection.Send([]byte("input"))
		}},
		{name: "input close", operation: executionbackend.RunnerOperationProcessInputClose, call: func() error {
			return connection.(GracefulProcessConnection).CloseInput()
		}},
		{name: "signal", operation: executionbackend.RunnerOperationProcessSignal, call: func() error {
			return connection.(SignalingProcessConnection).Signal(executionbackend.SignalInterrupt)
		}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			startedAt := time.Now()
			err := test.call()
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("control error = %v, want deadline exceeded", err)
			}
			if elapsed := time.Since(startedAt); elapsed > 500*time.Millisecond {
				t.Fatalf("control cancellation elapsed = %v", elapsed)
			}
			var boundary *executionbackend.RunnerBoundaryError
			if !errors.As(err, &boundary) || boundary.Operation() != test.operation {
				t.Fatalf("boundary = %#v, want %q", boundary, test.operation)
			}
		})
	}

	// CloseInput is idempotent and must return the first bounded failure rather
	// than invoke a second unbounded transport request.
	if err := connection.(GracefulProcessConnection).CloseInput(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second CloseInput() error = %v, want cached deadline", err)
	}
	sendCalls, closeInputCalls, signalCalls := stream.controlSnapshot()
	if sendCalls != 1 || closeInputCalls != 1 || signalCalls != 1 {
		t.Fatalf("control calls = send:%d close-input:%d signal:%d", sendCalls, closeInputCalls, signalCalls)
	}

	startedAt := time.Now()
	closeErr := connection.Close()
	if !errors.Is(closeErr, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want stream lost", closeErr)
	}
	if elapsed := time.Since(startedAt); elapsed > time.Second {
		t.Fatalf("Close() remained blocked after canceled CloseInput: %v", elapsed)
	}
}

type contextBlockedControlProcessStream struct {
	releaseOnce sync.Once
	release     chan struct{}

	mu              sync.Mutex
	sendCalls       int
	closeInputCalls int
	signalCalls     int
}

func newContextBlockedControlProcessStream() *contextBlockedControlProcessStream {
	return &contextBlockedControlProcessStream{release: make(chan struct{})}
}

func (s *contextBlockedControlProcessStream) Send(ctx context.Context, _ []byte) error {
	s.mu.Lock()
	s.sendCalls++
	s.mu.Unlock()
	<-ctx.Done()
	return ctx.Err()
}

func (s *contextBlockedControlProcessStream) Recv() (RunnerProcessFrame, error) {
	<-s.release
	return RunnerProcessFrame{}, io.EOF
}

func (s *contextBlockedControlProcessStream) CloseInput(ctx context.Context) error {
	s.mu.Lock()
	s.closeInputCalls++
	s.mu.Unlock()
	<-ctx.Done()
	return ctx.Err()
}

func (s *contextBlockedControlProcessStream) Signal(ctx context.Context, _ executionbackend.Signal) error {
	s.mu.Lock()
	s.signalCalls++
	s.mu.Unlock()
	<-ctx.Done()
	return ctx.Err()
}

func (s *contextBlockedControlProcessStream) Terminate(context.Context) error {
	s.releaseOnce.Do(func() { close(s.release) })
	return nil
}

func (*contextBlockedControlProcessStream) Kill(context.Context) error { return nil }
func (*contextBlockedControlProcessStream) Close() error               { return nil }

func (s *contextBlockedControlProcessStream) controlSnapshot() (int, int, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sendCalls, s.closeInputCalls, s.signalCalls
}
