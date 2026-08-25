package workspace

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

const defaultRunnerTerminalLogicalRoot = "/workspace"

var (
	ErrRunnerTerminalClientRequired       = errors.New("runner terminal client is required")
	ErrRunnerTerminalAssignmentIDRequired = errors.New("runner terminal assignment id is required")
	ErrRunnerTerminalLogicalRootInvalid   = errors.New("runner terminal logical root is invalid")
	ErrRunnerTerminalWorkspaceIDMismatch  = errors.New("runner terminal workspace id does not match assignment id")
	ErrRunnerTerminalSessionIDRequired    = errors.New("runner terminal session id is required")
	ErrRunnerTerminalSizeInvalid          = errors.New("runner terminal size is invalid")
	ErrRunnerTerminalCWDInvalid           = errors.New("runner terminal cwd is invalid")
	ErrRunnerTerminalProfileIDInvalid     = errors.New("runner terminal profile id is invalid")
	ErrRunnerTerminalPTYRequired          = errors.New("runner terminal pty is required")
	ErrRunnerTerminalPTYIDRequired        = errors.New("runner terminal pty id is required")
	ErrRunnerTerminalPTYIDInvalid         = errors.New("runner terminal pty id is invalid")
	ErrRunnerTerminalAfterSeqInvalid      = errors.New("runner terminal after sequence is invalid")
)

const (
	maxRunnerTerminalCWDBytes       = 4096
	maxRunnerTerminalProfileIDBytes = 128
	maxRunnerTerminalTitleRunes     = 128
)

type RunnerTerminalExecutionBackendConfig struct {
	AssignmentID string
	LogicalRoot  string
}

// RunnerTerminalClient is implemented by the trusted assignment runner
// transport. The concrete private implementation is responsible for mTLS,
// runner authentication, server-side path policy, and process quotas.
type RunnerTerminalClient interface {
	StartPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request RunnerTerminalPTYStartRequest,
	) (RunnerTerminalPTYStartResult, error)
	AttachPTY(
		startCtx context.Context,
		lifetimeCtx context.Context,
		request RunnerTerminalPTYAttachRequest,
	) (TerminalPTY, error)
}

type RunnerTerminalPTYStartRequest struct {
	AssignmentID string
	SessionID    string
	CWD          string
	ProfileID    string
	Cols         int
	Rows         int
	InitialInput []byte
}

type RunnerTerminalPTYStartResult struct {
	PTY       TerminalPTY
	PTYID     string
	CWD       string
	Title     string
	ProfileID *string
}

type RunnerTerminalPTYAttachRequest struct {
	AssignmentID string
	SessionID    string
	PTYID        string
	AfterSeq     *int64
}

// RunnerTerminalExecutionBackend binds every PTY start to one configured
// assignment. It never resolves host paths, merges host environment, starts a
// local shell, or falls back to local execution.
type RunnerTerminalExecutionBackend struct {
	assignmentID string
	client       RunnerTerminalClient
	logicalRoot  string
}

func NewRunnerTerminalExecutionBackend(
	client RunnerTerminalClient,
	config RunnerTerminalExecutionBackendConfig,
) (*RunnerTerminalExecutionBackend, error) {
	if isNilTerminalDependency(client) {
		return nil, ErrRunnerTerminalClientRequired
	}
	assignmentID := strings.TrimSpace(config.AssignmentID)
	if assignmentID == "" {
		return nil, ErrRunnerTerminalAssignmentIDRequired
	}
	logicalRoot, err := normalizeRunnerTerminalLogicalRoot(config.LogicalRoot)
	if err != nil {
		return nil, err
	}
	return &RunnerTerminalExecutionBackend{
		assignmentID: assignmentID,
		client:       client,
		logicalRoot:  logicalRoot,
	}, nil
}

func (*RunnerTerminalExecutionBackend) RunnerBackedTerminalExecutionBackend() {}

func (b *RunnerTerminalExecutionBackend) RunnerTerminalExecutionBinding() RunnerTerminalExecutionBinding {
	if b == nil {
		return RunnerTerminalExecutionBinding{}
	}
	return RunnerTerminalExecutionBinding{
		AssignmentID: b.assignmentID,
		LogicalRoot:  b.logicalRoot,
	}
}

// RunnerTerminalBackendBinding returns a binding only for the package-owned
// runner adapter. Exported marker methods are descriptive and are not a
// composition trust boundary.
func RunnerTerminalBackendBinding(
	backend TerminalExecutionBackend,
) (RunnerTerminalExecutionBinding, bool) {
	runner, ok := backend.(*RunnerTerminalExecutionBackend)
	if !ok || runner == nil || isNilTerminalDependency(runner.client) {
		return RunnerTerminalExecutionBinding{}, false
	}
	return runner.RunnerTerminalExecutionBinding(), true
}

func (b *RunnerTerminalExecutionBackend) StartPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request TerminalPTYStartRequest,
) (TerminalPTYStartResult, error) {
	if b == nil || isNilTerminalDependency(b.client) {
		return TerminalPTYStartResult{}, ErrRunnerTerminalClientRequired
	}
	if err := startCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	if err := lifetimeCtx.Err(); err != nil {
		return TerminalPTYStartResult{}, err
	}
	workspaceID := strings.TrimSpace(request.WorkspaceID)
	if workspaceID != b.assignmentID {
		return TerminalPTYStartResult{}, ErrRunnerTerminalWorkspaceIDMismatch
	}
	sessionID := strings.TrimSpace(request.SessionID)
	if sessionID == "" {
		return TerminalPTYStartResult{}, ErrRunnerTerminalSessionIDRequired
	}
	if !validTerminalDimensions(request.Cols, request.Rows) {
		return TerminalPTYStartResult{}, ErrRunnerTerminalSizeInvalid
	}
	cwd, err := normalizeRunnerTerminalCWD(request.RequestedCWD, b.logicalRoot)
	if err != nil {
		return TerminalPTYStartResult{}, err
	}
	profileID, err := normalizeRunnerTerminalProfileID(request.ProfileID)
	if err != nil {
		return TerminalPTYStartResult{}, err
	}

	operation, err := beginRunnerTerminalOperation(startCtx, lifetimeCtx)
	if err != nil {
		return TerminalPTYStartResult{}, err
	}
	result, err := b.client.StartPTY(startCtx, operation.lifetimeCtx, RunnerTerminalPTYStartRequest{
		AssignmentID: b.assignmentID,
		SessionID:    sessionID,
		CWD:          cwd,
		ProfileID:    profileID,
		Cols:         request.Cols,
		Rows:         request.Rows,
		InitialInput: append([]byte(nil), request.InitialInput...),
	})
	if err != nil {
		if cancelErr := operation.abortStartedPTY(result.PTY); cancelErr != nil {
			return TerminalPTYStartResult{}, cancelErr
		}
		return TerminalPTYStartResult{}, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYStart,
			err,
		)
	}
	if isNilTerminalDependency(result.PTY) {
		if cancelErr := operation.abortStartedPTY(nil); cancelErr != nil {
			return TerminalPTYStartResult{}, cancelErr
		}
		return TerminalPTYStartResult{}, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYStart,
			ErrRunnerTerminalPTYRequired,
		)
	}
	ptyID, err := normalizeRunnerTerminalPTYID(result.PTYID)
	if err != nil {
		if cancelErr := operation.abortStartedPTY(result.PTY); cancelErr != nil {
			return TerminalPTYStartResult{}, cancelErr
		}
		return TerminalPTYStartResult{}, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYStart,
			err,
		)
	}
	resolvedCWD := strings.TrimSpace(result.CWD)
	if resolvedCWD == "" {
		resolvedCWD = cwd
	} else {
		resolvedCWD, err = normalizeRunnerTerminalCWD(resolvedCWD, b.logicalRoot)
		if err != nil {
			if cancelErr := operation.abortStartedPTY(result.PTY); cancelErr != nil {
				return TerminalPTYStartResult{}, cancelErr
			}
			return TerminalPTYStartResult{}, executionbackend.WrapRunnerError(
				executionbackend.RunnerOperationPTYStart,
				err,
			)
		}
	}
	pty, err := operation.detachStartedPTY(result.PTY)
	if err != nil {
		return TerminalPTYStartResult{}, err
	}
	return TerminalPTYStartResult{
		PTY:         pty,
		PTYID:       ptyID,
		CWD:         resolvedCWD,
		Title:       safeRunnerTerminalTitle(resolvedCWD),
		ProfileID:   runnerTerminalProfileIDPointer(profileID),
		RuntimeKind: TerminalRuntimeKindVM,
	}, nil
}

func (b *RunnerTerminalExecutionBackend) AttachPTY(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request TerminalPTYAttachRequest,
) (TerminalPTY, error) {
	if b == nil || isNilTerminalDependency(b.client) {
		return nil, ErrRunnerTerminalClientRequired
	}
	if err := startCtx.Err(); err != nil {
		return nil, err
	}
	if err := lifetimeCtx.Err(); err != nil {
		return nil, err
	}
	workspaceID := strings.TrimSpace(request.WorkspaceID)
	if workspaceID != b.assignmentID {
		return nil, ErrRunnerTerminalWorkspaceIDMismatch
	}
	sessionID := strings.TrimSpace(request.SessionID)
	if sessionID == "" {
		return nil, ErrRunnerTerminalSessionIDRequired
	}
	ptyID, err := normalizeRunnerTerminalPTYID(request.PTYID)
	if err != nil {
		return nil, err
	}
	if request.AfterSeq != nil && !validTerminalSequenceCursor(*request.AfterSeq) {
		return nil, ErrRunnerTerminalAfterSeqInvalid
	}

	operation, err := beginRunnerTerminalOperation(startCtx, lifetimeCtx)
	if err != nil {
		return nil, err
	}
	pty, err := b.client.AttachPTY(startCtx, operation.lifetimeCtx, RunnerTerminalPTYAttachRequest{
		AssignmentID: b.assignmentID,
		SessionID:    sessionID,
		PTYID:        ptyID,
		AfterSeq:     cloneRunnerTerminalInt64Pointer(request.AfterSeq),
	})
	if err != nil {
		if cancelErr := operation.abortAttachment(pty); cancelErr != nil {
			return nil, cancelErr
		}
		return nil, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYAttach,
			err,
		)
	}
	if isNilTerminalDependency(pty) {
		if cancelErr := operation.abortAttachment(nil); cancelErr != nil {
			return nil, cancelErr
		}
		return nil, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYAttach,
			ErrRunnerTerminalPTYRequired,
		)
	}
	return operation.detachAttachment(pty)
}

type runnerTerminalOperation struct {
	lifetimeCtx       context.Context
	parentLifetimeCtx context.Context
	cancelLifetime    context.CancelFunc
	handoff           *terminalStartHandoff
}

func beginRunnerTerminalOperation(
	startCtx context.Context,
	lifetimeCtx context.Context,
) (*runnerTerminalOperation, error) {
	if err := startCtx.Err(); err != nil {
		return nil, err
	}
	if err := lifetimeCtx.Err(); err != nil {
		return nil, err
	}
	operationLifetimeCtx, cancelLifetime := context.WithCancel(lifetimeCtx)
	return &runnerTerminalOperation{
		lifetimeCtx:       operationLifetimeCtx,
		parentLifetimeCtx: lifetimeCtx,
		cancelLifetime:    cancelLifetime,
		handoff:           newTerminalStartHandoff(startCtx, cancelLifetime),
	}, nil
}

func (o *runnerTerminalOperation) abortStartedPTY(pty TerminalPTY) error {
	startErr := o.handoff.claimCleanup()
	cleanupRunnerTerminalPTY(pty, true)
	o.cancelLifetime()
	if startErr != nil {
		return startErr
	}
	return o.parentLifetimeCtx.Err()
}

func (o *runnerTerminalOperation) abortAttachment(pty TerminalPTY) error {
	return o.abort(pty, false)
}

func (o *runnerTerminalOperation) abort(pty TerminalPTY, terminate bool) error {
	startErr := o.handoff.abort()
	cleanupRunnerTerminalPTY(pty, terminate)
	if startErr != nil {
		return startErr
	}
	return o.parentLifetimeCtx.Err()
}

func (o *runnerTerminalOperation) detachStartedPTY(pty TerminalPTY) (TerminalPTY, error) {
	if err := o.parentLifetimeCtx.Err(); err != nil {
		_ = o.handoff.claimCleanup()
		cleanupRunnerTerminalPTY(pty, true)
		o.cancelLifetime()
		return nil, err
	}
	if err := o.handoff.claimCleanup(); err != nil {
		cleanupRunnerTerminalPTY(pty, true)
		o.cancelLifetime()
		return nil, err
	}
	safePTY := newSafeRunnerTerminalPTY(o.lifetimeCtx, o.cancelLifetime, pty)
	if err := o.parentLifetimeCtx.Err(); err != nil {
		cleanupRunnerTerminalPTY(safePTY, true)
		return nil, err
	}
	return safePTY, nil
}

func (o *runnerTerminalOperation) detachAttachment(pty TerminalPTY) (TerminalPTY, error) {
	return o.detach(pty)
}

func (o *runnerTerminalOperation) detach(pty TerminalPTY) (TerminalPTY, error) {
	if err := o.parentLifetimeCtx.Err(); err != nil {
		_ = o.handoff.abort()
		cleanupRunnerTerminalPTY(pty, false)
		return nil, err
	}
	if err := o.handoff.detach(); err != nil {
		cleanupRunnerTerminalPTY(pty, false)
		return nil, err
	}
	safePTY := newSafeRunnerTerminalPTY(o.lifetimeCtx, o.cancelLifetime, pty)
	if err := o.parentLifetimeCtx.Err(); err != nil {
		cleanupRunnerTerminalPTY(safePTY, false)
		return nil, err
	}
	return safePTY, nil
}

func cleanupRunnerTerminalPTY(pty TerminalPTY, terminate bool) {
	if isNilTerminalDependency(pty) {
		return
	}
	if terminate {
		terminateCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = pty.Terminate(terminateCtx)
		cancel()
	}
	_ = pty.Close()
}

type safeRunnerTerminalPTY struct {
	inner          TerminalPTY
	cancelLifetime context.CancelFunc
	stopLifetime   func() bool

	closeOnce sync.Once
	closeErr  error
}

func newSafeRunnerTerminalPTY(
	lifetimeCtx context.Context,
	cancelLifetime context.CancelFunc,
	inner TerminalPTY,
) *safeRunnerTerminalPTY {
	pty := &safeRunnerTerminalPTY{
		inner:          inner,
		cancelLifetime: cancelLifetime,
	}
	pty.stopLifetime = context.AfterFunc(lifetimeCtx, func() {
		_ = pty.Close()
	})
	return pty
}

func (p *safeRunnerTerminalPTY) Recv() (TerminalPTYFrame, error) {
	if p == nil || isNilTerminalDependency(p.inner) {
		return TerminalPTYFrame{}, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYReceive,
			ErrRunnerTerminalPTYRequired,
		)
	}
	frame, err := p.inner.Recv()
	return TerminalPTYFrame{
		Output: append([]byte(nil), frame.Output...),
		Seq:    cloneRunnerTerminalInt64Pointer(frame.Seq),
		GapEnd: cloneRunnerTerminalInt64Pointer(frame.GapEnd),
		Exit:   sanitizeRunnerTerminalExit(frame.Exit),
	}, executionbackend.WrapRunnerError(executionbackend.RunnerOperationPTYReceive, err)
}

func (p *safeRunnerTerminalPTY) Write(ctx context.Context, data []byte) error {
	if p == nil || isNilTerminalDependency(p.inner) {
		return ErrRunnerTerminalPTYRequired
	}
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationPTYSend,
		p.inner.Write(ctx, append([]byte(nil), data...)),
	)
}

func (p *safeRunnerTerminalPTY) Resize(ctx context.Context, size TerminalPTYSize) error {
	if p == nil || isNilTerminalDependency(p.inner) {
		return ErrRunnerTerminalPTYRequired
	}
	if !validTerminalDimensions(size.Cols, size.Rows) {
		return ErrRunnerTerminalSizeInvalid
	}
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationPTYResize,
		p.inner.Resize(ctx, size),
	)
}

func (p *safeRunnerTerminalPTY) Terminate(ctx context.Context) error {
	if p == nil || isNilTerminalDependency(p.inner) {
		return ErrRunnerTerminalPTYRequired
	}
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationPTYTerminate,
		p.inner.Terminate(ctx),
	)
}

func (p *safeRunnerTerminalPTY) Close() error {
	if p == nil || isNilTerminalDependency(p.inner) {
		return nil
	}
	p.closeOnce.Do(func() {
		if p.stopLifetime != nil {
			p.stopLifetime()
		}
		if p.cancelLifetime != nil {
			p.cancelLifetime()
		}
		p.closeErr = executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationPTYClose,
			p.inner.Close(),
		)
	})
	return p.closeErr
}

func sanitizeRunnerTerminalExit(exit *TerminalPTYExit) *TerminalPTYExit {
	if exit == nil {
		return nil
	}
	signal := safeRunnerTerminalSignal(exit.Signal)
	message := ""
	codeProvesFailure := exit.Code != nil && *exit.Code != 0
	remoteFailureWasSuppressed := exit.Message != "" || (exit.Signal != nil && signal == nil)
	if remoteFailureWasSuppressed && !codeProvesFailure && signal == nil {
		// Preserve only a non-sensitive failure bit. Raw runner messages and
		// unknown signal names may contain private diagnostics, but clearing all
		// evidence would incorrectly project the exit as successful.
		message = ErrTerminalProcessFailed.Error()
	}
	return &TerminalPTYExit{
		Code:   cloneRunnerTerminalIntPointer(exit.Code),
		Signal: signal,
		// Runner exit messages are diagnostics and may contain host paths or
		// environment values. Only the generic failure marker above survives.
		Message: message,
	}
}

func cloneRunnerTerminalIntPointer(value *int) *int {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func cloneRunnerTerminalInt64Pointer(value *int64) *int64 {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func safeRunnerTerminalSignal(value *string) *string {
	if value == nil {
		return nil
	}
	normalized := strings.ToUpper(strings.TrimSpace(*value))
	switch normalized {
	case "SIGABRT", "SIGALRM", "SIGHUP", "SIGINT", "SIGKILL", "SIGPIPE", "SIGQUIT", "SIGTERM":
		return &normalized
	default:
		return nil
	}
}

func normalizeRunnerTerminalProfileID(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", nil
	}
	if len(value) > maxRunnerTerminalProfileIDBytes {
		return "", ErrRunnerTerminalProfileIDInvalid
	}
	for _, r := range value {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') &&
			(r < '0' || r > '9') && r != '-' && r != '_' && r != '.' {
			return "", ErrRunnerTerminalProfileIDInvalid
		}
	}
	return value, nil
}

func normalizeRunnerTerminalPTYID(value string) (string, error) {
	err := executionbackend.ValidatePTYID(value)
	switch {
	case err == nil:
		return value, nil
	case errors.Is(err, executionbackend.ErrPTYIDRequired):
		return "", ErrRunnerTerminalPTYIDRequired
	default:
		return "", ErrRunnerTerminalPTYIDInvalid
	}
}

func runnerTerminalProfileIDPointer(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func normalizeRunnerTerminalLogicalRoot(value string) (string, error) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return defaultRunnerTerminalLogicalRoot, nil
	}
	if len(raw) > maxRunnerTerminalCWDBytes || !utf8.ValidString(raw) ||
		runnerTerminalContainsControl(raw) || strings.ContainsRune(raw, '\x00') || strings.Contains(raw, "\\") ||
		isWindowsTerminalAbsolutePath(raw) || !strings.HasPrefix(raw, "/") ||
		runnerTerminalContainsParentSegment(raw) {
		return "", ErrRunnerTerminalLogicalRootInvalid
	}
	normalized := workspacefiles.NormalizeLogicalRoot(raw).String()
	if normalized == "/" || normalized != raw {
		return "", ErrRunnerTerminalLogicalRootInvalid
	}
	return normalized, nil
}

func normalizeRunnerTerminalCWD(value string, logicalRoot string) (string, error) {
	raw := strings.TrimSpace(value)
	normalizedSeparators := strings.ReplaceAll(raw, "\\", "/")
	if len(raw) > maxRunnerTerminalCWDBytes || !utf8.ValidString(raw) ||
		runnerTerminalContainsControl(raw) || strings.ContainsRune(raw, '\x00') || isWindowsTerminalAbsolutePath(raw) ||
		runnerTerminalContainsParentSegment(normalizedSeparators) {
		return "", fmt.Errorf("%w: path escapes logical workspace root", ErrRunnerTerminalCWDInvalid)
	}
	normalized, err := workspacefiles.NormalizeLogicalPathWithinRoot(
		normalizedSeparators,
		logicalRoot,
	)
	if err != nil {
		return "", fmt.Errorf("%w: path escapes logical workspace root", ErrRunnerTerminalCWDInvalid)
	}
	return normalized.String(), nil
}

func runnerTerminalContainsControl(value string) bool {
	for _, r := range value {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func safeRunnerTerminalTitle(cwd string) string {
	title := []rune(path.Base(cwd))
	if len(title) > maxRunnerTerminalTitleRunes {
		title = title[:maxRunnerTerminalTitleRunes]
	}
	return string(title)
}

func runnerTerminalContainsParentSegment(value string) bool {
	for _, segment := range strings.Split(value, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}

func isWindowsTerminalAbsolutePath(value string) bool {
	if strings.HasPrefix(value, `\\`) || strings.HasPrefix(value, "//") {
		return true
	}
	runes := []rune(value)
	return len(runes) >= 2 && unicode.IsLetter(runes[0]) && runes[1] == ':'
}

var _ TerminalExecutionBackend = (*RunnerTerminalExecutionBackend)(nil)
var _ DurableTerminalExecutionBackend = (*RunnerTerminalExecutionBackend)(nil)
var _ RunnerBackedTerminalExecutionBackend = (*RunnerTerminalExecutionBackend)(nil)
var _ AssignmentBoundRunnerTerminalExecutionBackend = (*RunnerTerminalExecutionBackend)(nil)
var _ TerminalPTY = (*safeRunnerTerminalPTY)(nil)
