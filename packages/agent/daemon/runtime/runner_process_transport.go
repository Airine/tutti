package agentruntime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"path"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

var (
	ErrRunnerProcessClientRequired     = errors.New("runner process client is required")
	ErrRunnerAssignmentIDRequired      = errors.New("runner assignment id is required")
	ErrRunnerAssignmentIDMismatch      = errors.New("runner process assignment id does not match configured assignment")
	ErrRunnerAgentSessionIDRequired    = errors.New("runner agent session id is required")
	ErrRunnerProcessProviderRequired   = errors.New("runner process provider is required")
	ErrRunnerLogicalRootRequired       = errors.New("runner logical root is required")
	ErrRunnerLogicalRootInvalid        = errors.New("runner logical root is invalid")
	ErrRunnerProcessCommandRequired    = errors.New("runner process command is required")
	ErrRunnerProcessCWDRequired        = errors.New("runner process working directory is required")
	ErrRunnerProcessCWDInvalid         = errors.New("runner process working directory is invalid")
	ErrRunnerProcessPathEscapesRoot    = errors.New("runner process working directory escapes logical root")
	ErrRunnerProcessLaunchIDRequired   = errors.New("runner process launch id is required")
	ErrRunnerProcessLaunchIDInvalid    = errors.New("runner process launch id is invalid")
	ErrRunnerProcessLaunchIDGeneration = errors.New("runner process launch id generation failed")
	ErrRunnerProcessStreamRequired     = errors.New("runner process stream is required")
	ErrRunnerProcessStreamLost         = errors.New("runner process stream closed before process exit")
	ErrRunnerProcessOutputLimit        = errors.New("runner process output queue limit exceeded")
	ErrRunnerProcessSequenceRequired   = errors.New("runner process frame sequence is required")
	ErrRunnerProcessSequenceInvalid    = errors.New("runner process frame sequence is invalid")
	ErrRunnerProcessSequenceRegression = errors.New("runner process frame sequence must increase")
)

const runnerProcessPurposeAgent executionbackend.Purpose = "agent"
const defaultRunnerProcessLogicalRoot = "/workspace"

const (
	runnerProcessReceiveQueueMaxBytes  = 8 << 20
	runnerProcessReceiveQueueMaxFrames = 1024
	runnerProcessControlTimeout        = 2 * time.Second
	runnerProcessPolicyStopTimeout     = 250 * time.Millisecond
	runnerProcessRegistryTimeout       = 5 * time.Second
)

// Runner process contracts are compatibility aliases for the repository-wide
// execution backend. New hosts should implement the canonical package rather
// than depending on agent-specific transport DTOs.
type RunnerProcessStartRequest = executionbackend.ProcessStartRequest
type RunnerProcessStartResult = executionbackend.ProcessStartResult
type RunnerProcessAttachRequest = executionbackend.ProcessAttachRequest
type RunnerProcessFrame = executionbackend.ProcessFrame
type RunnerProcessStream = executionbackend.ProcessStream
type RunnerProcessClient interface {
	executionbackend.ProcessStarter
	executionbackend.ProcessAttacher
}
type RunnerProcessSignal = executionbackend.Signal

const (
	RunnerProcessSignalInterrupt = executionbackend.SignalInterrupt
	RunnerProcessSignalTerminate = executionbackend.SignalTerminate
	RunnerProcessSignalKill      = executionbackend.SignalKill
)

// runnerProcessTransport adapts a trusted runner client to ProcessTransport.
// Construction binds it to exactly one trusted assignment. It intentionally
// does not resolve commands, merge the daemon environment, or fall back to a
// local process.
type runnerProcessTransport struct {
	assignmentID string
	client       RunnerProcessClient
	logicalRoot  string
	newLaunchID  func() (string, error)
	now          func() time.Time
	registry     RunnerProcessLifecycleRegistry
}

type RunnerProcessTransportConfig struct {
	AssignmentID string
	LogicalRoot  string
}

type RunnerProcessTransportBinding struct {
	AssignmentID string
	LogicalRoot  string
}

func NewRunnerProcessTransport(
	client RunnerProcessClient,
	assignmentID string,
) (RunnerBackedProcessTransport, error) {
	return NewRunnerProcessTransportWithConfig(client, RunnerProcessTransportConfig{
		AssignmentID: assignmentID,
		LogicalRoot:  defaultRunnerProcessLogicalRoot,
	})
}

func NewRunnerProcessTransportWithConfig(
	client RunnerProcessClient,
	config RunnerProcessTransportConfig,
) (RunnerBackedProcessTransport, error) {
	if isNilRunnerProcessClient(client) {
		return nil, ErrRunnerProcessClientRequired
	}
	assignmentID := strings.TrimSpace(config.AssignmentID)
	if assignmentID == "" {
		return nil, ErrRunnerAssignmentIDRequired
	}
	logicalRoot, err := normalizeRunnerProcessLogicalRoot(config.LogicalRoot)
	if err != nil {
		return nil, err
	}
	return &runnerProcessTransport{
		assignmentID: assignmentID,
		client:       client,
		logicalRoot:  logicalRoot,
		newLaunchID:  newRunnerProcessLaunchID,
		now:          time.Now,
	}, nil
}

func (*runnerProcessTransport) runnerBackedProcessTransport() {}

func RunnerProcessBinding(transport ProcessTransport) (RunnerProcessTransportBinding, bool) {
	bound, ok := transport.(*runnerProcessTransport)
	if !ok || bound == nil || isNilRunnerProcessClient(bound.client) {
		return RunnerProcessTransportBinding{}, false
	}
	return RunnerProcessTransportBinding{
		AssignmentID: bound.assignmentID,
		LogicalRoot:  bound.logicalRoot,
	}, true
}

func (t *runnerProcessTransport) Start(ctx context.Context, spec ProcessSpec) (ProcessConnection, error) {
	if t == nil || isNilRunnerProcessClient(t.client) {
		return nil, ErrRunnerProcessClientRequired
	}
	assignmentID := strings.TrimSpace(spec.RoomID)
	if assignmentID == "" {
		return nil, ErrRunnerAssignmentIDRequired
	}
	if assignmentID != t.assignmentID {
		return nil, ErrRunnerAssignmentIDMismatch
	}
	agentSessionID := strings.TrimSpace(spec.AgentSessionID)
	if agentSessionID == "" {
		return nil, ErrRunnerAgentSessionIDRequired
	}
	provider := strings.TrimSpace(spec.Provider)
	if provider == "" {
		return nil, ErrRunnerProcessProviderRequired
	}
	if len(spec.Command) == 0 || strings.TrimSpace(spec.Command[0]) == "" {
		return nil, ErrRunnerProcessCommandRequired
	}
	launchID := spec.LaunchID
	if launchID == "" {
		if t.newLaunchID == nil {
			return nil, ErrRunnerProcessLaunchIDGeneration
		}
		var err error
		launchID, err = t.newLaunchID()
		if err != nil {
			return nil, ErrRunnerProcessLaunchIDGeneration
		}
	}
	if err := validateRunnerProcessLaunchID(launchID); err != nil {
		return nil, err
	}
	cwd, err := validateRunnerProcessCWD(spec.CWD, t.logicalRoot)
	if err != nil {
		return nil, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}
	reservation := RunnerProcessReservation{
		AssignmentID:   t.assignmentID,
		AgentSessionID: agentSessionID,
		Provider:       provider,
		LaunchID:       launchID,
		CreatedAt:      t.registryTime(),
	}
	if err := t.reserveRunnerProcess(ctx, reservation); err != nil {
		return nil, err
	}

	lifetimeCtx, cancelLifetime := context.WithCancel(context.WithoutCancel(ctx))
	handoff := newRunnerProcessStartHandoff(ctx, cancelLifetime)
	attributes := map[string]string{
		"agentSessionId":       agentSessionID,
		"provider":             provider,
		"openclawGatewayReady": strconv.FormatBool(spec.OpenclawGatewayReady),
		"directStart":          strconv.FormatBool(spec.DirectStart),
	}
	result, err := t.client.StartProcess(ctx, lifetimeCtx, RunnerProcessStartRequest{
		ScopeID:          executionbackend.ScopeID(t.assignmentID),
		RuntimeSessionID: launchID,
		Purpose:          runnerProcessPurposeAgent,
		Command: executionbackend.Command{
			Executable:       strings.TrimSpace(spec.Command[0]),
			Arguments:        append([]string(nil), spec.Command[1:]...),
			WorkingDirectory: cwd,
			Environment:      append([]string(nil), spec.Env...),
		},
		Metadata:   executionbackend.RequestMetadata{IdempotencyKey: launchID},
		Attributes: attributes,
	})
	stream := result.Stream
	if err != nil {
		startErr := handoff.abort()
		if !isNilRunnerProcessStream(stream) {
			_ = stream.Close()
		}
		resultErr := executionbackend.WrapRunnerError(executionbackend.RunnerOperationProcessStart, err)
		if startErr != nil {
			resultErr = startErr
		}
		// A runner error can follow a committed start whose acknowledgement was
		// lost. Preserve the reservation until authoritative runner reconciliation
		// proves that no process owns this launch generation.
		return nil, resultErr
	}
	if isNilRunnerProcessStream(stream) {
		resultErr := executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationProcessStart,
			ErrRunnerProcessStreamRequired,
		)
		if startErr := handoff.abort(); startErr != nil {
			resultErr = startErr
		}
		// A missing stream is not authoritative proof that the runner did not
		// create the process. Keep the reservation fail closed.
		return nil, resultErr
	}
	if err := executionbackend.ValidateProcessID(result.ProcessID); err != nil {
		startErr := handoff.abort()
		if !isNilRunnerProcessStream(stream) {
			_ = stream.Close()
		}
		resultErr := executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationProcessStart,
			err,
		)
		if startErr != nil {
			resultErr = startErr
		}
		// An invalid response identity can still describe an already-created
		// process. Keep the reservation for authoritative reconciliation.
		return nil, resultErr
	}
	if err := t.activateRunnerProcess(ctx, RunnerProcessActivation{
		AssignmentID:   t.assignmentID,
		AgentSessionID: agentSessionID,
		Provider:       provider,
		LaunchID:       launchID,
		ProcessID:      result.ProcessID,
		ActivatedAt:    t.registryTime(),
	}); err != nil {
		_ = handoff.abort()
		_ = stream.Close()
		// Activation may have committed even when its acknowledgement was lost.
		// Preserve the reservation for startup quarantine instead of deleting an
		// identity whose runner process status is now ambiguous.
		return nil, err
	}
	if err := handoff.detach(); err != nil {
		_ = stream.Close()
		return nil, err
	}
	connection := newRunnerProcessConnection(cancelLifetime, stream, DurableProcessIdentity{
		LaunchID:  launchID,
		ProcessID: result.ProcessID,
	}, 0, true, t.registry, t.assignmentID, t.now)
	go connection.receive()
	return connection, nil
}

func (t *runnerProcessTransport) Attach(
	ctx context.Context,
	spec ProcessAttachSpec,
) (DurableProcessConnection, error) {
	if t == nil || isNilRunnerProcessClient(t.client) {
		return nil, ErrRunnerProcessClientRequired
	}
	assignmentID := strings.TrimSpace(spec.RoomID)
	if assignmentID == "" {
		return nil, ErrRunnerAssignmentIDRequired
	}
	if assignmentID != t.assignmentID {
		return nil, ErrRunnerAssignmentIDMismatch
	}
	if err := validateRunnerProcessLaunchID(spec.LaunchID); err != nil {
		return nil, err
	}
	lastSeq := int64(0)
	if spec.AfterSeq != nil {
		lastSeq = *spec.AfterSeq
	}
	request := RunnerProcessAttachRequest{
		ScopeID:          executionbackend.ScopeID(t.assignmentID),
		RuntimeSessionID: spec.LaunchID,
		ProcessID:        spec.ProcessID,
		AfterSeq:         cloneInt64Pointer(spec.AfterSeq),
		Metadata: executionbackend.RequestMetadata{
			IdempotencyKey: spec.LaunchID,
		},
	}
	if err := request.Validate(); err != nil {
		return nil, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	lifetimeCtx, cancelLifetime := context.WithCancel(context.WithoutCancel(ctx))
	handoff := newRunnerProcessStartHandoff(ctx, cancelLifetime)
	stream, err := t.client.AttachProcess(ctx, lifetimeCtx, request)
	if err != nil {
		startErr := handoff.abort()
		if !isNilRunnerProcessStream(stream) {
			_ = stream.Close()
		}
		if startErr != nil {
			return nil, startErr
		}
		return nil, executionbackend.WrapRunnerError(executionbackend.RunnerOperationProcessAttach, err)
	}
	if isNilRunnerProcessStream(stream) {
		if startErr := handoff.abort(); startErr != nil {
			return nil, startErr
		}
		return nil, executionbackend.WrapRunnerError(
			executionbackend.RunnerOperationProcessAttach,
			ErrRunnerProcessStreamRequired,
		)
	}
	if err := handoff.detach(); err != nil {
		_ = stream.Close()
		return nil, err
	}
	connection := newRunnerProcessConnection(cancelLifetime, stream, DurableProcessIdentity{
		LaunchID:  spec.LaunchID,
		ProcessID: spec.ProcessID,
	}, lastSeq, false, t.registry, t.assignmentID, t.now)
	go connection.receive()
	return connection, nil
}

func validateRunnerProcessLaunchID(value string) error {
	if value == "" {
		return ErrRunnerProcessLaunchIDRequired
	}
	if len(value) > 128 {
		return ErrRunnerProcessLaunchIDInvalid
	}
	for index := range len(value) {
		char := value[index]
		if (char >= 'a' && char <= 'z') ||
			(char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') {
			continue
		}
		switch char {
		case '.', '_', ':', '-':
			continue
		default:
			return ErrRunnerProcessLaunchIDInvalid
		}
	}
	return nil
}

func newRunnerProcessLaunchID() (string, error) {
	var entropy [16]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return "", err
	}
	return "launch-" + hex.EncodeToString(entropy[:]), nil
}

func cloneInt64Pointer(value *int64) *int64 {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func isNilRunnerProcessStream(stream RunnerProcessStream) bool {
	return isNilRunnerProcessDependency(stream)
}

func isNilRunnerProcessClient(client RunnerProcessClient) bool {
	return isNilRunnerProcessDependency(client)
}

func isNilRunnerProcessDependency(value any) bool {
	if value == nil {
		return true
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return reflected.IsNil()
	default:
		return false
	}
}

func normalizeRunnerProcessLogicalRoot(value string) (string, error) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return "", ErrRunnerLogicalRootRequired
	}
	if !isCanonicalRunnerProcessLogicalPath(raw) || raw == "/" {
		return "", ErrRunnerLogicalRootInvalid
	}
	return raw, nil
}

func validateRunnerProcessCWD(value string, logicalRoot string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", ErrRunnerProcessCWDRequired
	}
	if value != strings.TrimSpace(value) || !isCanonicalRunnerProcessLogicalPath(value) {
		if runnerProcessPathCanEscape(value) {
			return "", ErrRunnerProcessPathEscapesRoot
		}
		return "", ErrRunnerProcessCWDInvalid
	}
	if value != logicalRoot && !strings.HasPrefix(value, logicalRoot+"/") {
		return "", ErrRunnerProcessPathEscapesRoot
	}
	return value, nil
}

func isCanonicalRunnerProcessLogicalPath(value string) bool {
	if runnerProcessPathCanEscape(value) || !strings.HasPrefix(value, "/") {
		return false
	}
	return path.Clean(value) == value
}

func runnerProcessPathCanEscape(value string) bool {
	if strings.ContainsRune(value, '\x00') || strings.Contains(value, "\\") || strings.HasPrefix(value, "//") {
		return true
	}
	if len(value) >= 2 &&
		((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) &&
		value[1] == ':' {
		return true
	}
	for _, segment := range strings.Split(value, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}

// runnerProcessStartHandoff forwards caller cancellation into lifetimeCtx
// until either cancellation or a successful StartProcess return wins. It uses
// AfterFunc.Stop as the cancellation/detach linearization point, then records
// that result under a mutex so a late stream can never escape unowned.
type runnerProcessStartHandoff struct {
	startCtx       context.Context
	cancelLifetime context.CancelFunc

	mu        sync.Mutex
	detached  bool
	startErr  error
	stopStart func() bool
}

func newRunnerProcessStartHandoff(
	startCtx context.Context,
	cancelLifetime context.CancelFunc,
) *runnerProcessStartHandoff {
	handoff := &runnerProcessStartHandoff{
		startCtx:       startCtx,
		cancelLifetime: cancelLifetime,
	}
	handoff.mu.Lock()
	handoff.stopStart = context.AfterFunc(startCtx, handoff.cancelFromStart)
	handoff.mu.Unlock()
	return handoff
}

func (h *runnerProcessStartHandoff) detach() error {
	h.mu.Lock()
	h.observeStartErrorLocked()
	if h.startErr == nil && h.stopStart != nil && !h.stopStart() {
		// The callback has started (possibly waiting for h.mu), so caller
		// cancellation won the handoff even if Context.Err has not become
		// observable to this goroutine yet.
		h.observeStartErrorLocked()
		if h.startErr == nil {
			h.startErr = context.Canceled
		}
	}
	h.stopStart = nil
	if h.startErr == nil {
		h.detached = true
	}
	err := h.startErr
	h.mu.Unlock()
	if err != nil {
		h.cancelLifetime()
	}
	return err
}

func (h *runnerProcessStartHandoff) abort() error {
	h.mu.Lock()
	h.observeStartErrorLocked()
	if h.startErr == nil && h.stopStart != nil && !h.stopStart() {
		h.observeStartErrorLocked()
		if h.startErr == nil {
			h.startErr = context.Canceled
		}
	}
	h.stopStart = nil
	err := h.startErr
	h.mu.Unlock()
	h.cancelLifetime()
	return err
}

func (h *runnerProcessStartHandoff) cancelFromStart() {
	h.mu.Lock()
	if h.detached {
		h.mu.Unlock()
		return
	}
	h.observeStartErrorLocked()
	if h.startErr == nil {
		h.startErr = context.Canceled
	}
	h.stopStart = nil
	h.mu.Unlock()
	h.cancelLifetime()
}

func (h *runnerProcessStartHandoff) observeStartErrorLocked() {
	if h.startErr != nil {
		return
	}
	if err := h.startCtx.Err(); err != nil {
		h.startErr = err
		return
	}
	if deadline, ok := h.startCtx.Deadline(); ok && !time.Now().Before(deadline) {
		h.startErr = context.DeadlineExceeded
	}
}

type runnerProcessConnection struct {
	cancel         context.CancelFunc
	done           chan struct{}
	stream         RunnerProcessStream
	identity       DurableProcessIdentity
	lastSeq        int64
	controlTimeout time.Duration
	registry       RunnerProcessLifecycleRegistry
	assignmentID   string
	now            func() time.Time
	// ownsProcessLifetime distinguishes a started process from a later
	// attachment. Canceling a starter lifetime must reap the process; canceling
	// an attacher lifetime releases only that attachment.
	ownsProcessLifetime bool

	closeOnce sync.Once
	doneOnce  sync.Once
	inputOnce sync.Once
	inputErr  error
	closeErr  error

	recvMu     sync.Mutex
	recvQueue  []ProcessFrame
	recvBytes  int
	recvDone   chan struct{}
	recvOnce   sync.Once
	recvSignal chan struct{}
	recvClosed bool
	recvErr    error
}

func newRunnerProcessConnection(
	cancel context.CancelFunc,
	stream RunnerProcessStream,
	identity DurableProcessIdentity,
	lastSeq int64,
	ownsProcessLifetime bool,
	registry RunnerProcessLifecycleRegistry,
	assignmentID string,
	now func() time.Time,
) *runnerProcessConnection {
	return &runnerProcessConnection{
		cancel:              cancel,
		done:                make(chan struct{}),
		stream:              stream,
		identity:            identity,
		lastSeq:             lastSeq,
		controlTimeout:      runnerProcessControlTimeout,
		ownsProcessLifetime: ownsProcessLifetime,
		registry:            registry,
		assignmentID:        assignmentID,
		now:                 now,
		recvDone:            make(chan struct{}),
		recvSignal:          make(chan struct{}, 1),
	}
}

func (c *runnerProcessConnection) DurableProcessIdentity() DurableProcessIdentity {
	if c == nil {
		return DurableProcessIdentity{}
	}
	return c.identity
}

// runnerSafeProcessDiagnostics marks a connection whose transport diagnostics
// must not be copied into ACP tails or parser errors. Provider stdout still
// carries the structured protocol and is consumed normally.
type runnerSafeProcessDiagnostics interface {
	runnerSafeProcessDiagnostics()
}

func (*runnerProcessConnection) runnerSafeProcessDiagnostics() {}

func (c *runnerProcessConnection) Send(data []byte) error {
	if c == nil || c.stream == nil {
		return io.ErrClosedPipe
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.requestControlTimeout())
	defer cancel()
	payload := append([]byte(nil), data...)
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationProcessSend,
		c.stream.Send(ctx, payload),
	)
}

func (c *runnerProcessConnection) Signal(signal RunnerProcessSignal) error {
	if c == nil || c.stream == nil {
		return io.ErrClosedPipe
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.requestControlTimeout())
	defer cancel()
	return executionbackend.WrapRunnerError(
		executionbackend.RunnerOperationProcessSignal,
		c.stream.Signal(ctx, signal),
	)
}

func (c *runnerProcessConnection) requestControlTimeout() time.Duration {
	if c == nil || c.controlTimeout <= 0 {
		return runnerProcessControlTimeout
	}
	return c.controlTimeout
}

func (c *runnerProcessConnection) Recv() (ProcessFrame, error) {
	if c == nil || c.stream == nil {
		return ProcessFrame{}, io.EOF
	}
	for {
		c.recvMu.Lock()
		if len(c.recvQueue) > 0 {
			frame := c.recvQueue[0]
			c.recvQueue[0] = ProcessFrame{}
			c.recvQueue = c.recvQueue[1:]
			c.recvBytes -= runnerQueuedProcessFrameSize(frame)
			c.recvMu.Unlock()
			return frame, nil
		}
		if c.recvClosed {
			err := c.recvErr
			c.recvMu.Unlock()
			if err == nil {
				err = io.EOF
			}
			return ProcessFrame{}, err
		}
		signal := c.recvSignal
		done := c.recvDone
		c.recvMu.Unlock()
		select {
		case <-signal:
		case <-done:
		}
	}
}

var _ SignalingProcessConnection = (*runnerProcessConnection)(nil)
var _ RunnerBackedProcessTransport = (*runnerProcessTransport)(nil)

func (c *runnerProcessConnection) Close() error {
	if c == nil || c.stream == nil {
		return nil
	}
	c.closeOnce.Do(func() {
		_ = c.CloseInput()
		if !c.waitDone(250 * time.Millisecond) {
			_ = c.Terminate()
		}
		if !c.waitDone(750 * time.Millisecond) {
			killErr := c.Kill()
			if !c.waitDone(2 * time.Second) {
				if killErr != nil {
					c.closeErr = killErr
				} else {
					c.closeErr = errors.New("runner process did not exit after kill")
				}
			}
		}
		if c.receiveClosedBeforeExit() {
			// receive() already canceled this connection's lifetime. For a start,
			// runnerd must reap the process. For an attach, only the attachment is
			// released; the process stays runner-owned unless a sequence-policy
			// failure sent the bounded best-effort termination above.
			c.closeErr = errors.Join(c.closeErr, ErrRunnerProcessStreamLost, c.receivePolicyError())
		}
		if c.cancel != nil {
			c.cancel()
		}
		c.closeErr = errors.Join(
			c.closeErr,
			executionbackend.WrapRunnerError(
				executionbackend.RunnerOperationProcessClose,
				c.stream.Close(),
			),
		)
		c.markDone()
	})
	return c.closeErr
}

var _ ProcessTransport = (*runnerProcessTransport)(nil)
var _ AttachableProcessTransport = (*runnerProcessTransport)(nil)
