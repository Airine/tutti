package workspace

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"
)

func TestTerminalExplicitTerminateLinearizesWithoutHoldingSessionLock(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name    string
		exit    *TerminalPTYExit
		recvErr error
	}{
		{
			name: "nonzero exit",
			exit: &TerminalPTYExit{
				Code:    terminalIntPointer(137),
				Message: "runner detail must not win",
			},
		},
		{name: "transport eof", recvErr: io.EOF},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()

			pty := newTerminationBarrierPTY(test.exit, test.recvErr)
			service, err := NewTerminalService(&singlePTYTerminalBackend{pty: pty})
			if err != nil {
				t.Fatalf("NewTerminalService() error = %v", err)
			}
			defer func() { _ = service.Close() }()

			created, err := service.Create(context.Background(), "workspace-1", CreateTerminalInput{})
			if err != nil {
				t.Fatalf("Create() error = %v", err)
			}
			session := service.ensureManager().sessions[created.ID]
			if session == nil {
				t.Fatal("created session missing from manager")
			}

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			firstResult := make(chan error, 1)
			go func() {
				_, terminateErr := service.Terminate(ctx, "workspace-1", created.ID)
				firstResult <- terminateErr
			}()
			select {
			case <-pty.terminateEntered:
			case <-ctx.Done():
				t.Fatalf("Terminate() did not reach PTY: %v", ctx.Err())
			}

			// A second caller must join the same in-flight attempt rather than
			// issuing another runner termination.
			secondResult := make(chan error, 1)
			go func() {
				_, terminateErr := service.Terminate(ctx, "workspace-1", created.ID)
				secondResult <- terminateErr
			}()

			waitForTerminationObservation(t, ctx, session, test.exit != nil)
			close(pty.allowTerminateReturn)

			for index, result := range []<-chan error{firstResult, secondResult} {
				select {
				case terminateErr := <-result:
					if terminateErr != nil {
						t.Fatalf("Terminate caller %d error = %v", index+1, terminateErr)
					}
				case <-ctx.Done():
					t.Fatalf("Terminate caller %d deadlocked: %v", index+1, ctx.Err())
				}
			}
			if got := pty.terminateCallCount(); got != 1 {
				t.Fatalf("PTY Terminate() calls = %d, want 1", got)
			}
			ended, err := service.Get(context.Background(), "workspace-1", created.ID)
			if err != nil {
				t.Fatalf("Get() error = %v", err)
			}
			if ended.Status != TerminalStatusExited || ended.LastError != nil {
				t.Fatalf("ended session = %#v, want explicit exited state", ended)
			}
		})
	}
}

func waitForTerminationObservation(
	t *testing.T,
	ctx context.Context,
	session *terminalRuntimeSession,
	wantExit bool,
) {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		session.mu.Lock()
		attempt := session.termination
		observed := attempt != nil &&
			((wantExit && attempt.observedExit != nil) || (!wantExit && attempt.observedStreamLost))
		session.mu.Unlock()
		if observed {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("receive loop could not record termination observation: %v", ctx.Err())
		case <-ticker.C:
		}
	}
}

type singlePTYTerminalBackend struct {
	pty TerminalPTY
}

func (b *singlePTYTerminalBackend) StartPTY(
	context.Context,
	context.Context,
	TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	return TerminalPTYStartResult{
		PTY:         b.pty,
		CWD:         "/workspace",
		Title:       "shell",
		RuntimeKind: TerminalRuntimeKindLocal,
	}, nil
}

type terminationBarrierPTY struct {
	exit    *TerminalPTYExit
	recvErr error

	allowTerminateReturn chan struct{}
	closed               chan struct{}
	recv                 chan struct{}
	terminateEntered     chan struct{}

	closeOnce      sync.Once
	recvOnce       sync.Once
	terminateOnce  sync.Once
	mu             sync.Mutex
	terminateCalls int
}

func newTerminationBarrierPTY(exit *TerminalPTYExit, recvErr error) *terminationBarrierPTY {
	return &terminationBarrierPTY{
		exit:                 cloneTerminalPTYExit(exit),
		recvErr:              recvErr,
		allowTerminateReturn: make(chan struct{}),
		closed:               make(chan struct{}),
		recv:                 make(chan struct{}),
		terminateEntered:     make(chan struct{}),
	}
}

func (p *terminationBarrierPTY) Recv() (TerminalPTYFrame, error) {
	select {
	case <-p.recv:
		return TerminalPTYFrame{Exit: cloneTerminalPTYExit(p.exit)}, p.recvErr
	case <-p.closed:
		return TerminalPTYFrame{}, io.EOF
	}
}

func (*terminationBarrierPTY) Write(context.Context, []byte) error { return nil }

func (*terminationBarrierPTY) Resize(context.Context, TerminalPTYSize) error { return nil }

func (p *terminationBarrierPTY) Terminate(ctx context.Context) error {
	p.mu.Lock()
	p.terminateCalls++
	p.mu.Unlock()
	p.terminateOnce.Do(func() {
		close(p.terminateEntered)
		p.recvOnce.Do(func() { close(p.recv) })
	})
	select {
	case <-p.allowTerminateReturn:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *terminationBarrierPTY) Close() error {
	p.closeOnce.Do(func() { close(p.closed) })
	return nil
}

func (p *terminationBarrierPTY) terminateCallCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.terminateCalls
}

func terminalIntPointer(value int) *int {
	return &value
}

var _ TerminalExecutionBackend = (*singlePTYTerminalBackend)(nil)
var _ TerminalPTY = (*terminationBarrierPTY)(nil)
