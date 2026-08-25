package workspace

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"

	"github.com/creack/pty"
)

type localTerminalExecutionBackend struct{}

// NewLocalTerminalExecutionBackend creates the explicit Local PTY backend.
// TerminalService's zero value selects this same backend for compatibility.
func NewLocalTerminalExecutionBackend() TerminalExecutionBackend {
	return localTerminalExecutionBackend{}
}

func (localTerminalExecutionBackend) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	if err := startCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	if err := lifetimeCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	if !validTerminalDimensions(request.Cols, request.Rows) {
		return TerminalPTYStartResult{}, ErrTerminalSizeInvalid
	}

	var requestedCWD *string
	if request.RequestedCWD != "" {
		requested := request.RequestedCWD
		requestedCWD = &requested
	}
	cwd, err := resolveTerminalCwd(requestedCWD)
	if err != nil {
		return TerminalPTYStartResult{}, err
	}
	shell := defaultShellPath()
	cmd := exec.Command(shell, resolveTerminalShellInvocation(shell)...)
	cmd.Dir = cwd
	cmd.Env = terminalProcessEnv(cwd)

	file, err := pty.StartWithSize(cmd, &pty.Winsize{
		Cols: uint16(request.Cols),
		Rows: uint16(request.Rows),
	})
	if err != nil {
		return TerminalPTYStartResult{}, errors.Join(errors.New("start terminal pty"), err)
	}

	localPTY := newLocalTerminalPTY(lifetimeCtx, cmd, file, shell)
	if len(request.InitialInput) > 0 {
		if err := localPTY.Write(startCtx, request.InitialInput); err != nil {
			_ = localPTY.Close()
			return TerminalPTYStartResult{}, errors.Join(errors.New("write terminal initial input"), err)
		}
	}
	return TerminalPTYStartResult{
		PTY:         localPTY,
		CWD:         cwd,
		Title:       filepath.Base(shell),
		ProfileID:   trimOptionalString(&request.ProfileID),
		RuntimeKind: TerminalRuntimeKindLocal,
	}, nil
}

type localTerminalPTY struct {
	command *exec.Cmd
	file    *os.File
	shell   string

	mu             sync.Mutex
	closed         bool
	closeErr       error
	exitDelivered  bool
	pendingReadErr error
	waitErr        error

	closeOnce sync.Once
	recvMu    sync.Mutex
	waitDone  chan struct{}
	stopLife  func() bool
}

func newLocalTerminalPTY(
	lifetimeCtx context.Context,
	command *exec.Cmd,
	file *os.File,
	shell string,
) *localTerminalPTY {
	result := &localTerminalPTY{
		command:  command,
		file:     file,
		shell:    shell,
		waitDone: make(chan struct{}),
	}
	result.stopLife = context.AfterFunc(lifetimeCtx, func() {
		_ = result.Close()
	})
	go func() {
		err := command.Wait()
		result.mu.Lock()
		result.waitErr = err
		result.mu.Unlock()
		close(result.waitDone)
	}()
	return result
}

func (p *localTerminalPTY) Recv() (TerminalPTYFrame, error) {
	if p == nil {
		return TerminalPTYFrame{}, io.EOF
	}
	p.recvMu.Lock()
	defer p.recvMu.Unlock()

	p.mu.Lock()
	if p.exitDelivered {
		p.mu.Unlock()
		return TerminalPTYFrame{}, io.EOF
	}
	pendingErr := p.pendingReadErr
	p.pendingReadErr = nil
	file := p.file
	closed := p.closed
	p.mu.Unlock()

	if pendingErr == nil && !closed && file != nil {
		buffer := make([]byte, 32*1024)
		n, err := file.Read(buffer)
		if n > 0 {
			if err != nil {
				p.mu.Lock()
				p.pendingReadErr = err
				p.mu.Unlock()
			}
			return TerminalPTYFrame{Output: append([]byte(nil), buffer[:n]...)}, nil
		}
		pendingErr = err
	}

	if closed && pendingErr != nil && !isTerminalReadEOF(pendingErr) {
		return TerminalPTYFrame{}, io.EOF
	}
	if pendingErr != nil && !isTerminalReadEOF(pendingErr) {
		return TerminalPTYFrame{}, pendingErr
	}
	<-p.waitDone

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.exitDelivered {
		return TerminalPTYFrame{}, io.EOF
	}
	p.exitDelivered = true
	exit := TerminalPTYExit{}
	if p.waitErr != nil {
		exit.Message = p.waitErr.Error()
		exit.Code, exit.Signal = describeTerminalExit(p.waitErr)
	} else {
		code := 0
		exit.Code = &code
	}
	return TerminalPTYFrame{Exit: &exit}, nil
}

func (p *localTerminalPTY) Write(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed || p.file == nil {
		p.mu.Unlock()
		return ErrTerminalNotRunning
	}
	file := p.file
	p.mu.Unlock()
	_, err := file.Write(data)
	return err
}

func (p *localTerminalPTY) Resize(ctx context.Context, size TerminalPTYSize) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !validTerminalDimensions(size.Cols, size.Rows) {
		return ErrTerminalSizeInvalid
	}
	p.mu.Lock()
	if p.closed || p.file == nil {
		p.mu.Unlock()
		return ErrTerminalNotRunning
	}
	file := p.file
	p.mu.Unlock()
	return pty.Setsize(file, &pty.Winsize{Cols: uint16(size.Cols), Rows: uint16(size.Rows)})
}

func (p *localTerminalPTY) Terminate(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	process := p.command.Process
	file := p.file
	p.mu.Unlock()
	var err error
	if process != nil {
		err = ignoreProcessDone(process.Kill())
	}
	if file != nil {
		err = errors.Join(err, ignoreClosedFile(file.Close()))
	}
	return err
}

func (p *localTerminalPTY) Close() error {
	if p == nil {
		return nil
	}
	p.closeOnce.Do(func() {
		if p.stopLife != nil {
			p.stopLife()
		}
		p.mu.Lock()
		p.closed = true
		process := p.command.Process
		file := p.file
		p.mu.Unlock()

		var err error
		if process != nil {
			err = ignoreProcessDone(process.Kill())
		}
		if file != nil {
			err = errors.Join(err, ignoreClosedFile(file.Close()))
		}
		p.mu.Lock()
		p.closeErr = err
		p.mu.Unlock()
	})
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closeErr
}

func ignoreProcessDone(err error) error {
	if errors.Is(err, os.ErrProcessDone) {
		return nil
	}
	return err
}

func ignoreClosedFile(err error) error {
	if errors.Is(err, os.ErrClosed) {
		return nil
	}
	return err
}

var _ TerminalExecutionBackend = localTerminalExecutionBackend{}
var _ TerminalPTY = (*localTerminalPTY)(nil)
