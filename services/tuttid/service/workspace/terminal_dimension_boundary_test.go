package workspace

import (
	"context"
	"errors"
	"io"
	"sync"
	"testing"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestTerminalServiceCreateRejectsInvalidDimensionsBeforeBackendStart(t *testing.T) {
	t.Parallel()

	for _, test := range terminalInvalidDimensionCases() {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()

			backend := newDimensionBoundaryBackend()
			service := mustTerminalServiceWithBackend(t, backend)
			defer func() { _ = service.Close() }()
			_, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{
				Cols: intPointerForTerminalTest(test.size.Cols),
				Rows: intPointerForTerminalTest(test.size.Rows),
			})
			if !errors.Is(err, ErrTerminalSizeInvalid) {
				t.Fatalf("Create() error = %v, want %v", err, ErrTerminalSizeInvalid)
			}
			if calls := backend.startCallCount(); calls != 0 {
				t.Fatalf("backend StartPTY() calls = %d, want 0", calls)
			}
		})
	}
}

func TestTerminalServiceCreateAcceptsPortableDimensionBounds(t *testing.T) {
	t.Parallel()

	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		size := size
		t.Run(terminalDimensionCaseName(size), func(t *testing.T) {
			t.Parallel()

			backend := newDimensionBoundaryBackend()
			service := mustTerminalServiceWithBackend(t, backend)
			defer func() { _ = service.Close() }()
			session, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{
				Cols: intPointerForTerminalTest(size.Cols),
				Rows: intPointerForTerminalTest(size.Rows),
			})
			if err != nil {
				t.Fatalf("Create() error = %v", err)
			}
			if session.Cols != size.Cols || session.Rows != size.Rows {
				t.Fatalf("created dimensions = %dx%d, want %dx%d", session.Cols, session.Rows, size.Cols, size.Rows)
			}
			if calls := backend.startCallCount(); calls != 1 {
				t.Fatalf("backend StartPTY() calls = %d, want 1", calls)
			}
		})
	}
}

func TestTerminalServiceResizeValidatesDimensionsBeforePTYResize(t *testing.T) {
	t.Parallel()

	backend := newDimensionBoundaryBackend()
	service := mustTerminalServiceWithBackend(t, backend)
	defer func() { _ = service.Close() }()
	session, err := service.Create(context.Background(), "assignment-1", CreateTerminalInput{})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	pty := backend.startedPTY()

	for _, test := range terminalInvalidDimensionCases() {
		t.Run(test.name, func(t *testing.T) {
			before := pty.resizeCallCount()
			_, err := service.Resize(context.Background(), "assignment-1", session.ID, ResizeTerminalInput{
				Cols: test.size.Cols,
				Rows: test.size.Rows,
			})
			if !errors.Is(err, ErrTerminalSizeInvalid) {
				t.Fatalf("Resize() error = %v, want %v", err, ErrTerminalSizeInvalid)
			}
			if after := pty.resizeCallCount(); after != before {
				t.Fatalf("PTY Resize() calls changed from %d to %d", before, after)
			}
		})
	}

	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		before := pty.resizeCallCount()
		resized, err := service.Resize(
			context.Background(),
			"assignment-1",
			session.ID,
			ResizeTerminalInput(size),
		)
		if err != nil {
			t.Fatalf("Resize(%#v) error = %v", size, err)
		}
		if resized.Cols != size.Cols || resized.Rows != size.Rows {
			t.Fatalf("resized dimensions = %dx%d, want %dx%d", resized.Cols, resized.Rows, size.Cols, size.Rows)
		}
		if after := pty.resizeCallCount(); after != before+1 {
			t.Fatalf("PTY Resize() calls = %d, want %d", after, before+1)
		}
	}
}

func TestRunnerTerminalAdapterValidatesDimensionsBeforeClientEffects(t *testing.T) {
	t.Parallel()

	for _, test := range terminalInvalidDimensionCases() {
		t.Run("start "+test.name, func(t *testing.T) {
			t.Parallel()

			client := &recordingRunnerTerminalClient{}
			backend := mustRunnerTerminalExecutionBackend(t, client)
			_, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
				WorkspaceID: "assignment-1",
				SessionID:   "terminal-1",
				Cols:        test.size.Cols,
				Rows:        test.size.Rows,
			})
			if !errors.Is(err, ErrRunnerTerminalSizeInvalid) {
				t.Fatalf("StartPTY() error = %v, want %v", err, ErrRunnerTerminalSizeInvalid)
			}
			if client.callCount != 0 {
				t.Fatalf("runner client calls = %d, want 0", client.callCount)
			}
		})
	}

	inner := newDimensionBoundaryPTY()
	client := &recordingRunnerTerminalClient{result: RunnerTerminalPTYStartResult{
		PTY:   inner,
		PTYID: "pty-dimension-boundary",
	}}
	backend := mustRunnerTerminalExecutionBackend(t, client)
	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID: "assignment-1",
		SessionID:   "terminal-valid",
		Cols:        1,
		Rows:        maxTerminalDimension,
	})
	if err != nil {
		t.Fatalf("StartPTY(valid bounds) error = %v", err)
	}
	defer func() { _ = result.PTY.Close() }()
	if client.callCount != 1 {
		t.Fatalf("runner client calls = %d, want 1", client.callCount)
	}

	for _, test := range terminalInvalidDimensionCases() {
		before := inner.resizeCallCount()
		err := result.PTY.Resize(context.Background(), test.size)
		if !errors.Is(err, ErrRunnerTerminalSizeInvalid) {
			t.Fatalf("Resize(%#v) error = %v, want %v", test.size, err, ErrRunnerTerminalSizeInvalid)
		}
		if after := inner.resizeCallCount(); after != before {
			t.Fatalf("runner PTY Resize() calls changed from %d to %d", before, after)
		}
	}
	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		before := inner.resizeCallCount()
		if err := result.PTY.Resize(context.Background(), size); err != nil {
			t.Fatalf("Resize(%#v) error = %v", size, err)
		}
		if after := inner.resizeCallCount(); after != before+1 {
			t.Fatalf("runner PTY Resize() calls = %d, want %d", after, before+1)
		}
	}
}

func TestExecutionBackendAdapterValidatesDimensionsBeforeTransportEffects(t *testing.T) {
	t.Parallel()

	for _, test := range terminalInvalidDimensionCases() {
		t.Run("start "+test.name, func(t *testing.T) {
			t.Parallel()

			starter := &dimensionBoundaryExecutionStarter{}
			client, err := NewExecutionBackendRunnerTerminalClient(starter, &recordingExecutionPTYAttacher{})
			if err != nil {
				t.Fatalf("NewExecutionBackendRunnerTerminalClient() error = %v", err)
			}
			_, err = client.StartPTY(context.Background(), context.Background(), RunnerTerminalPTYStartRequest{
				AssignmentID: "assignment-1",
				SessionID:    "terminal-1",
				Cols:         test.size.Cols,
				Rows:         test.size.Rows,
			})
			if !errors.Is(err, executionbackend.ErrPTYSizeInvalid) {
				t.Fatalf("StartPTY() error = %v, want %v", err, executionbackend.ErrPTYSizeInvalid)
			}
			if starter.callCount() != 0 {
				t.Fatalf("execution starter calls = %d, want 0", starter.callCount())
			}
		})
	}

	stream := &dimensionBoundaryExecutionStream{}
	pty := &executionBackendTerminalPTY{stream: stream}
	for _, test := range terminalInvalidDimensionCases() {
		before := stream.resizeCallCount()
		err := pty.Resize(context.Background(), test.size)
		if !errors.Is(err, executionbackend.ErrPTYSizeInvalid) {
			t.Fatalf("Resize(%#v) error = %v, want %v", test.size, err, executionbackend.ErrPTYSizeInvalid)
		}
		if after := stream.resizeCallCount(); after != before {
			t.Fatalf("execution stream Resize() calls changed from %d to %d", before, after)
		}
	}
	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		before := stream.resizeCallCount()
		if err := pty.Resize(context.Background(), size); err != nil {
			t.Fatalf("Resize(%#v) error = %v", size, err)
		}
		if after := stream.resizeCallCount(); after != before+1 {
			t.Fatalf("execution stream Resize() calls = %d, want %d", after, before+1)
		}
	}
}

func TestLocalTerminalAdapterPortableDimensionBounds(t *testing.T) {
	backend := localTerminalExecutionBackend{}
	for _, test := range terminalInvalidDimensionCases() {
		_, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
			WorkspaceID:  "local-workspace",
			SessionID:    "terminal-invalid",
			RequestedCWD: t.TempDir(),
			Cols:         test.size.Cols,
			Rows:         test.size.Rows,
		})
		if !errors.Is(err, ErrTerminalSizeInvalid) {
			t.Fatalf("StartPTY(%#v) error = %v, want %v", test.size, err, ErrTerminalSizeInvalid)
		}
	}

	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
			WorkspaceID:  "local-workspace",
			SessionID:    "terminal-valid",
			RequestedCWD: t.TempDir(),
			Cols:         size.Cols,
			Rows:         size.Rows,
		})
		if err != nil {
			t.Fatalf("StartPTY(%#v) error = %v", size, err)
		}
		if err := result.PTY.Close(); err != nil {
			t.Fatalf("Close() error = %v", err)
		}
	}

	result, err := backend.StartPTY(context.Background(), context.Background(), TerminalPTYStartRequest{
		WorkspaceID:  "local-workspace",
		SessionID:    "terminal-resize",
		RequestedCWD: t.TempDir(),
		Cols:         80,
		Rows:         24,
	})
	if err != nil {
		t.Fatalf("StartPTY(resize fixture) error = %v", err)
	}
	defer func() { _ = result.PTY.Close() }()
	for _, test := range terminalInvalidDimensionCases() {
		if err := result.PTY.Resize(context.Background(), test.size); !errors.Is(err, ErrTerminalSizeInvalid) {
			t.Fatalf("Resize(%#v) error = %v, want %v", test.size, err, ErrTerminalSizeInvalid)
		}
	}
	for _, size := range []TerminalPTYSize{
		{Cols: 1, Rows: 1},
		{Cols: maxTerminalDimension, Rows: maxTerminalDimension},
	} {
		if err := result.PTY.Resize(context.Background(), size); err != nil {
			t.Fatalf("Resize(%#v) error = %v", size, err)
		}
	}
}

type terminalDimensionBoundaryCase struct {
	name string
	size TerminalPTYSize
}

func terminalInvalidDimensionCases() []terminalDimensionBoundaryCase {
	return []terminalDimensionBoundaryCase{
		{name: "zero columns", size: TerminalPTYSize{Cols: 0, Rows: 1}},
		{name: "negative columns", size: TerminalPTYSize{Cols: -1, Rows: 1}},
		{name: "columns above maximum", size: TerminalPTYSize{Cols: maxTerminalDimension + 1, Rows: 1}},
		{name: "zero rows", size: TerminalPTYSize{Cols: 1, Rows: 0}},
		{name: "negative rows", size: TerminalPTYSize{Cols: 1, Rows: -1}},
		{name: "rows above maximum", size: TerminalPTYSize{Cols: 1, Rows: maxTerminalDimension + 1}},
	}
}

func terminalDimensionCaseName(size TerminalPTYSize) string {
	if size.Cols == 1 && size.Rows == 1 {
		return "minimum"
	}
	return "maximum"
}

type dimensionBoundaryBackend struct {
	mu    sync.Mutex
	calls int
	pty   *dimensionBoundaryPTY
}

func newDimensionBoundaryBackend() *dimensionBoundaryBackend {
	return &dimensionBoundaryBackend{pty: newDimensionBoundaryPTY()}
}

func (b *dimensionBoundaryBackend) StartPTY(
	_ context.Context,
	_ context.Context,
	_ TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	b.mu.Lock()
	b.calls++
	pty := b.pty
	b.mu.Unlock()
	return TerminalPTYStartResult{
		PTY:         pty,
		CWD:         "/workspace",
		Title:       "runner-shell",
		RuntimeKind: TerminalRuntimeKindVM,
	}, nil
}

func (b *dimensionBoundaryBackend) startCallCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls
}

func (b *dimensionBoundaryBackend) startedPTY() *dimensionBoundaryPTY {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.pty
}

type dimensionBoundaryPTY struct {
	closed chan struct{}

	mu          sync.Mutex
	resizeCalls int
	closeOnce   sync.Once
}

func newDimensionBoundaryPTY() *dimensionBoundaryPTY {
	return &dimensionBoundaryPTY{closed: make(chan struct{})}
}

func (p *dimensionBoundaryPTY) Recv() (TerminalPTYFrame, error) {
	<-p.closed
	return TerminalPTYFrame{}, io.EOF
}

func (*dimensionBoundaryPTY) Write(context.Context, []byte) error { return nil }

func (p *dimensionBoundaryPTY) Resize(_ context.Context, _ TerminalPTYSize) error {
	p.mu.Lock()
	p.resizeCalls++
	p.mu.Unlock()
	return nil
}

func (*dimensionBoundaryPTY) Terminate(context.Context) error { return nil }

func (p *dimensionBoundaryPTY) Close() error {
	p.closeOnce.Do(func() { close(p.closed) })
	return nil
}

func (p *dimensionBoundaryPTY) resizeCallCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.resizeCalls
}

type dimensionBoundaryExecutionStarter struct {
	mu    sync.Mutex
	calls int
}

func (s *dimensionBoundaryExecutionStarter) StartPTY(
	context.Context,
	context.Context,
	executionbackend.PTYStartRequest,
) (executionbackend.PTYStartResult, error) {
	s.mu.Lock()
	s.calls++
	s.mu.Unlock()
	return executionbackend.PTYStartResult{}, nil
}

func (s *dimensionBoundaryExecutionStarter) callCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

type dimensionBoundaryExecutionStream struct {
	mu          sync.Mutex
	resizeCalls int
}

func (*dimensionBoundaryExecutionStream) Recv() (executionbackend.PTYFrame, error) {
	return executionbackend.PTYFrame{}, io.EOF
}

func (*dimensionBoundaryExecutionStream) Send([]byte) error { return nil }

func (s *dimensionBoundaryExecutionStream) Resize(executionbackend.PTYSize) error {
	s.mu.Lock()
	s.resizeCalls++
	s.mu.Unlock()
	return nil
}

func (*dimensionBoundaryExecutionStream) Signal(executionbackend.Signal) error { return nil }
func (*dimensionBoundaryExecutionStream) Terminate(context.Context) error      { return nil }
func (*dimensionBoundaryExecutionStream) Kill() error                          { return nil }
func (*dimensionBoundaryExecutionStream) Close() error                         { return nil }

func (s *dimensionBoundaryExecutionStream) resizeCallCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.resizeCalls
}
