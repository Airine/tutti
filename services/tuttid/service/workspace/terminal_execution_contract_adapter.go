package workspace

import (
	"context"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

const terminalExecutionPurpose executionbackend.Purpose = "terminal"

// ExecutionBackendRunnerTerminalClient adapts the repository-wide PTY
// contract to the terminal service's assignment-bound runner client. A private
// mTLS runner transport can implement executionbackend.PTYStarter and
// executionbackend.PTYAttacher once and use this adapter without importing
// workspace service types.
type ExecutionBackendRunnerTerminalClient struct {
	starter  executionbackend.PTYStarter
	attacher executionbackend.PTYAttacher
}

func NewExecutionBackendRunnerTerminalClient(
	starter executionbackend.PTYStarter,
	attacher executionbackend.PTYAttacher,
) (*ExecutionBackendRunnerTerminalClient, error) {
	if isNilTerminalDependency(starter) || isNilTerminalDependency(attacher) {
		return nil, ErrRunnerTerminalClientRequired
	}
	return &ExecutionBackendRunnerTerminalClient{
		starter:  starter,
		attacher: attacher,
	}, nil
}

func (c *ExecutionBackendRunnerTerminalClient) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerTerminalPTYStartRequest,
) (RunnerTerminalPTYStartResult, error) {
	if c == nil || isNilTerminalDependency(c.starter) {
		return RunnerTerminalPTYStartResult{}, ErrRunnerTerminalClientRequired
	}
	executionSize := executionbackend.PTYSize{Cols: request.Cols, Rows: request.Rows}
	if !executionSize.Valid() {
		return RunnerTerminalPTYStartResult{}, executionbackend.ErrPTYSizeInvalid
	}
	result, err := c.starter.StartPTY(startCtx, lifetimeCtx, executionbackend.PTYStartRequest{
		ScopeID:          executionbackend.ScopeID(request.AssignmentID),
		RuntimeSessionID: request.SessionID,
		Purpose:          terminalExecutionPurpose,
		WorkingDirectory: request.CWD,
		ProfileID:        request.ProfileID,
		Size:             executionSize,
		InitialInput:     append([]byte(nil), request.InitialInput...),
		Metadata: executionbackend.RequestMetadata{
			IdempotencyKey: request.SessionID,
		},
	})
	var terminalPTY TerminalPTY
	if !isNilTerminalDependency(result.Stream) {
		terminalPTY = &executionBackendTerminalPTY{stream: result.Stream}
	}
	return RunnerTerminalPTYStartResult{
		PTY:       terminalPTY,
		PTYID:     result.PTYID,
		CWD:       result.WorkingDirectory,
		Title:     result.Title,
		ProfileID: optionalExecutionBackendProfileID(result.ProfileID),
	}, err
}

func (c *ExecutionBackendRunnerTerminalClient) AttachPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerTerminalPTYAttachRequest,
) (TerminalPTY, error) {
	if c == nil || isNilTerminalDependency(c.attacher) {
		return nil, ErrRunnerTerminalClientRequired
	}
	attachRequest := executionbackend.PTYAttachRequest{
		ScopeID:          executionbackend.ScopeID(request.AssignmentID),
		RuntimeSessionID: request.SessionID,
		PTYID:            request.PTYID,
		AfterSeq:         cloneInt64Pointer(request.AfterSeq),
	}
	if err := attachRequest.Validate(); err != nil {
		return nil, err
	}
	stream, err := c.attacher.AttachPTY(startCtx, lifetimeCtx, attachRequest)
	if isNilTerminalDependency(stream) {
		return nil, err
	}
	return &executionBackendTerminalPTY{stream: stream}, err
}

type executionBackendTerminalPTY struct {
	stream executionbackend.PTYStream
}

func (p *executionBackendTerminalPTY) Recv() (TerminalPTYFrame, error) {
	frame, err := p.stream.Recv()
	result := TerminalPTYFrame{
		Output: append([]byte(nil), frame.Data...),
		Seq:    cloneInt64Pointer(frame.Seq),
		GapEnd: cloneInt64Pointer(frame.GapEnd),
	}
	if frame.Exit != nil {
		result.Exit = &TerminalPTYExit{
			Code:    cloneIntPointer(frame.Exit.Code),
			Signal:  cloneStringPointer(frame.Exit.Signal),
			Message: frame.Exit.Message,
		}
	}
	return result, err
}

func (p *executionBackendTerminalPTY) Write(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return p.stream.Send(append([]byte(nil), data...))
}

func (p *executionBackendTerminalPTY) Resize(ctx context.Context, size TerminalPTYSize) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	executionSize := executionbackend.PTYSize{Cols: size.Cols, Rows: size.Rows}
	if !executionSize.Valid() {
		return executionbackend.ErrPTYSizeInvalid
	}
	return p.stream.Resize(executionSize)
}

func (p *executionBackendTerminalPTY) Terminate(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return p.stream.Terminate(ctx)
}

func (p *executionBackendTerminalPTY) Close() error {
	return p.stream.Close()
}

func cloneInt64Pointer(value *int64) *int64 {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func optionalExecutionBackendProfileID(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

var _ RunnerTerminalClient = (*ExecutionBackendRunnerTerminalClient)(nil)
var _ TerminalPTY = (*executionBackendTerminalPTY)(nil)
