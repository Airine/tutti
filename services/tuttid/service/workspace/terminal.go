package workspace

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

const defaultTerminalCols = 80
const defaultTerminalRows = 24
const defaultMaxActiveTerminalSessions = 32
const defaultMaxRetainedEndedTerminalSessions = 16
const maxTerminalSnapshotChars = 400_000
const maxTerminalReplayChars = maxTerminalSnapshotChars * 2
const maxTerminalSubscribersPerSession = 8

var ErrTerminalNotFound = errors.New("workspace terminal not found")
var ErrTerminalNotRunning = errors.New("workspace terminal is not running")
var ErrTerminalExecutionBackendRequired = errors.New("terminal execution backend is required")
var ErrTerminalExecutionResultInvalid = errors.New("terminal execution backend returned an invalid result")
var ErrTerminalExecutionStreamLost = errors.New(workspacebiz.TerminalRuntimeFailureStreamLost)
var ErrTerminalProcessFailed = errors.New(workspacebiz.TerminalRuntimeFailureProcessExited)
var ErrTerminalServiceClosing = errors.New("workspace terminal service is closing")
var ErrTerminalActiveCapacityExhausted = errors.New("workspace terminal active session capacity exhausted")
var ErrTerminalSubscriberCapacityExhausted = errors.New("workspace terminal subscriber capacity exhausted")
var ErrTerminalServiceLimitsInvalid = errors.New("workspace terminal service limits are invalid")
var ErrTerminalSizeInvalid = errors.New("workspace terminal size is invalid")
var ErrTerminalAfterSeqNegative = errors.New("terminal after sequence must not be negative")
var ErrTerminalAfterSeqAhead = errors.New("terminal after sequence is ahead of current sequence")

// TerminalServiceLimits bounds process concurrency and post-exit in-memory
// retention across all workspaces served by one TerminalService.
type TerminalServiceLimits struct {
	MaxActiveSessions        int
	MaxRetainedEndedSessions int
}

type TerminalStatus string

const (
	TerminalStatusCreated  TerminalStatus = "created"
	TerminalStatusStarting TerminalStatus = "starting"
	TerminalStatusRunning  TerminalStatus = "running"
	TerminalStatusDetached TerminalStatus = "detached"
	TerminalStatusExited   TerminalStatus = "exited"
	TerminalStatusFailed   TerminalStatus = "failed"
)

type TerminalSession struct {
	ID          string
	WorkspaceID string
	Title       string
	Cwd         *string
	ProfileID   *string
	RuntimeKind TerminalRuntimeKind
	Status      TerminalStatus
	Cols        int
	Rows        int
	CreatedAt   time.Time
	UpdatedAt   *time.Time
	EndedAt     *time.Time
	LastError   *string
}

type TerminalSnapshot struct {
	Data      string
	FromSeq   *int64
	ToSeq     *int64
	Truncated *bool
	UpdatedAt *int64
}

type TerminalCloseGuard struct {
	Status               TerminalStatus
	Reason               string
	RequiresConfirmation bool
	LeaderCommand        *string
}

type CreateTerminalInput struct {
	Cols         *int
	Cwd          *string
	InitialInput *string
	ProfileID    *string
	Rows         *int
}

type ResizeTerminalInput struct {
	Cols int
	Rows int
}

type AttachTerminalInput struct {
	AfterSeq *int64
}

type TerminalStreamEventType string

const (
	TerminalStreamEventOutput TerminalStreamEventType = "output"
	TerminalStreamEventState  TerminalStreamEventType = "state"
	TerminalStreamEventGap    TerminalStreamEventType = "gap"
	TerminalStreamEventExit   TerminalStreamEventType = "exit"
	TerminalStreamEventError  TerminalStreamEventType = "error"
	TerminalStreamEventMeta   TerminalStreamEventType = "metadata"
)

type TerminalStreamEvent struct {
	Type        TerminalStreamEventType
	SessionID   string
	Data        string
	Seq         *int64
	FromSeq     *int64
	ToSeq       *int64
	Status      TerminalStatus
	Error       *string
	Code        *int
	Signal      *string
	Cwd         *string
	ProfileID   *string
	RuntimeKind *string
	Title       *string
}

type TerminalStream struct {
	Events  <-chan TerminalStreamEvent
	Session TerminalSession
	close   func()
}

func (s TerminalStream) Close() {
	if s.close != nil {
		s.close()
	}
}

type TerminalService struct {
	executionBackend TerminalExecutionBackend
	limits           TerminalServiceLimits
	manager          *terminalSessionManager
	initOnce         sync.Once
	closeOnce        sync.Once
	lifecycleMu      sync.Mutex
	createWG         sync.WaitGroup
	closing          bool
	closeErr         error
}

// NewTerminalService constructs a service with an explicit execution backend.
// Remote editions must use this constructor so a missing runner cannot fall
// back to Local execution. The zero value remains Local for compatibility.
func NewTerminalService(backend TerminalExecutionBackend) (*TerminalService, error) {
	return newTerminalService(backend, defaultTerminalServiceLimits())
}

// NewTerminalServiceWithLimits configures the global in-memory session bounds
// for one service. Active capacity must be positive; ended retention may be
// zero when callers do not need a post-exit attach/snapshot window.
func NewTerminalServiceWithLimits(
	backend TerminalExecutionBackend,
	limits TerminalServiceLimits,
) (*TerminalService, error) {
	if limits.MaxActiveSessions <= 0 || limits.MaxRetainedEndedSessions < 0 {
		return nil, ErrTerminalServiceLimitsInvalid
	}
	return newTerminalService(backend, limits)
}

func newTerminalService(
	backend TerminalExecutionBackend,
	limits TerminalServiceLimits,
) (*TerminalService, error) {
	if isNilTerminalDependency(backend) {
		return nil, ErrTerminalExecutionBackendRequired
	}
	return &TerminalService{executionBackend: backend, limits: limits}, nil
}

func defaultTerminalServiceLimits() TerminalServiceLimits {
	return TerminalServiceLimits{
		MaxActiveSessions:        defaultMaxActiveTerminalSessions,
		MaxRetainedEndedSessions: defaultMaxRetainedEndedTerminalSessions,
	}
}

func (s *TerminalService) ensureManager() *terminalSessionManager {
	s.initOnce.Do(func() {
		backend := s.executionBackend
		if backend == nil {
			backend = NewLocalTerminalExecutionBackend()
		}
		limits := s.limits
		if limits.MaxActiveSessions <= 0 {
			limits = defaultTerminalServiceLimits()
		}
		s.manager = newTerminalSessionManager(backend, limits)
	})
	return s.manager
}

func (s *TerminalService) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		s.lifecycleMu.Lock()
		s.closing = true
		s.lifecycleMu.Unlock()
		s.createWG.Wait()
		s.closeErr = s.ensureManager().close()
	})
	return s.closeErr
}

func (s *TerminalService) List(ctx context.Context, workspaceID string) ([]TerminalSession, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return nil, err
	}
	return s.ensureManager().list(ctx, normalizedWorkspaceID)
}

func (s *TerminalService) Create(ctx context.Context, workspaceID string, input CreateTerminalInput) (TerminalSession, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalSession{}, err
	}
	if err := s.beginCreate(); err != nil {
		return TerminalSession{}, err
	}
	defer s.createWG.Done()
	return s.ensureManager().create(ctx, normalizedWorkspaceID, input)
}

// beginCreate is paired with Close's Wait. Add happens while lifecycleMu is
// held, before Close can publish closing and begin waiting, so WaitGroup Add
// never races a zero-count Wait. Once closing is visible, no new PTY startup
// can cross this gate.
func (s *TerminalService) beginCreate() error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return ErrTerminalServiceClosing
	}
	s.createWG.Add(1)
	return nil
}

func (s *TerminalService) Get(ctx context.Context, workspaceID string, terminalID string) (TerminalSession, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalSession{}, err
	}
	return s.ensureManager().get(ctx, normalizedWorkspaceID, terminalID)
}

func (s *TerminalService) Terminate(ctx context.Context, workspaceID string, terminalID string) (TerminalSession, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalSession{}, err
	}
	return s.ensureManager().terminate(ctx, normalizedWorkspaceID, terminalID)
}

func (s *TerminalService) Resize(ctx context.Context, workspaceID string, terminalID string, input ResizeTerminalInput) (TerminalSession, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalSession{}, err
	}
	return s.ensureManager().resize(ctx, normalizedWorkspaceID, terminalID, input)
}

func (s *TerminalService) Write(ctx context.Context, workspaceID string, terminalID string, data string) error {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return err
	}
	return s.ensureManager().write(ctx, normalizedWorkspaceID, terminalID, data)
}

func (s *TerminalService) AttachStream(ctx context.Context, workspaceID string, terminalID string, input AttachTerminalInput) (TerminalStream, error) {
	if input.AfterSeq != nil {
		if *input.AfterSeq < 0 {
			return TerminalStream{}, ErrTerminalAfterSeqNegative
		}
		if !validTerminalSequenceCursor(*input.AfterSeq) {
			return TerminalStream{}, ErrTerminalAfterSeqAhead
		}
	}
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalStream{}, err
	}
	return s.ensureManager().attachStream(ctx, normalizedWorkspaceID, terminalID, input)
}

func (s *TerminalService) Snapshot(ctx context.Context, workspaceID string, terminalID string) (TerminalSnapshot, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalSnapshot{}, err
	}
	return s.ensureManager().snapshot(ctx, normalizedWorkspaceID, terminalID)
}

func (s *TerminalService) CloseGuard(ctx context.Context, workspaceID string, terminalID string) (TerminalCloseGuard, error) {
	normalizedWorkspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return TerminalCloseGuard{}, err
	}
	return s.ensureManager().closeGuard(ctx, normalizedWorkspaceID, terminalID)
}

func normalizeWorkspaceID(workspaceID string) (string, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return "", errors.New("workspace id is required")
	}
	return workspaceID, nil
}

type terminalSessionManager struct {
	mu               sync.Mutex
	backend          TerminalExecutionBackend
	durable          bool
	limits           TerminalServiceLimits
	runtimeStore     terminalRuntimeStore
	runtimeWorkspace string
	sessions         map[string]*terminalRuntimeSession
	activeSessions   int
	startingSessions int
	endedOrder       []string
	retainedEnded    map[string]struct{}
	closing          bool
}

func newTerminalSessionManager(
	backend TerminalExecutionBackend,
	limits TerminalServiceLimits,
) *terminalSessionManager {
	return &terminalSessionManager{
		backend:       backend,
		limits:        limits,
		sessions:      make(map[string]*terminalRuntimeSession),
		retainedEnded: make(map[string]struct{}),
	}
}

func (m *terminalSessionManager) list(ctx context.Context, workspaceID string) ([]TerminalSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !m.workspaceIDAllowed(workspaceID) {
		return nil, workspacedata.ErrWorkspaceNotFound
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closing {
		return nil, ErrTerminalServiceClosing
	}

	result := make([]TerminalSession, 0)
	for _, session := range m.sessions {
		if session.workspaceID == workspaceID {
			result = append(result, session.snapshot())
		}
	}
	return result, nil
}

func (m *terminalSessionManager) create(
	ctx context.Context,
	workspaceID string,
	input CreateTerminalInput,
) (TerminalSession, error) {
	if err := ctx.Err(); err != nil {
		return TerminalSession{}, err
	}
	if !m.workspaceIDAllowed(workspaceID) {
		return TerminalSession{}, workspacedata.ErrWorkspaceNotFound
	}
	if err := m.reserveCreate(); err != nil {
		return TerminalSession{}, err
	}
	reserved := true
	defer func() {
		if reserved {
			m.releaseCreateReservation()
		}
	}()

	cols := normalizeTerminalDimension(input.Cols, defaultTerminalCols)
	rows := normalizeTerminalDimension(input.Rows, defaultTerminalRows)
	if !validTerminalDimensions(cols, rows) {
		return TerminalSession{}, ErrTerminalSizeInvalid
	}
	now := time.Now().UTC()
	id := uuid.NewString()
	lifetimeCtx, cancelLifetime := context.WithCancel(context.WithoutCancel(ctx))
	handoff := newTerminalStartHandoff(ctx, cancelLifetime)
	result, err := m.backend.StartPTY(ctx, lifetimeCtx, TerminalPTYStartRequest{
		WorkspaceID:  workspaceID,
		SessionID:    id,
		RequestedCWD: strings.TrimSpace(derefString(input.Cwd)),
		ProfileID:    strings.TrimSpace(derefString(input.ProfileID)),
		Cols:         cols,
		Rows:         rows,
		InitialInput: []byte(strings.TrimRight(derefString(input.InitialInput), "\x00")),
	})
	if err != nil {
		startErr := handoff.claimCleanup()
		if !isNilTerminalDependency(result.PTY) {
			m.terminateUncommittedPTY(result.PTY)
			cancelLifetime()
			_ = result.PTY.Close()
		} else {
			cancelLifetime()
		}
		if startErr != nil {
			return TerminalSession{}, startErr
		}
		return TerminalSession{}, err
	}
	if isNilTerminalDependency(result.PTY) ||
		strings.TrimSpace(result.CWD) == "" ||
		strings.TrimSpace(result.Title) == "" ||
		!validTerminalRuntimeKind(result.RuntimeKind) ||
		(m.durable && !validDurableTerminalPTYID(result.PTYID)) {
		_ = handoff.claimCleanup()
		m.terminateUncommittedPTY(result.PTY)
		cancelLifetime()
		if !isNilTerminalDependency(result.PTY) {
			_ = result.PTY.Close()
		}
		return TerminalSession{}, ErrTerminalExecutionResultInvalid
	}
	if err := handoff.claimCleanup(); err != nil {
		m.terminateUncommittedPTY(result.PTY)
		cancelLifetime()
		_ = result.PTY.Close()
		return TerminalSession{}, err
	}

	session := &terminalRuntimeSession{
		cancelLifetime:     cancelLifetime,
		cols:               cols,
		createdAt:          now,
		cwd:                strings.TrimSpace(result.CWD),
		id:                 id,
		profileID:          cloneStringPointer(result.ProfileID),
		pty:                result.PTY,
		runnerPTYID:        result.PTYID,
		runtimeStore:       m.runtimeStore,
		rows:               rows,
		runtimeKind:        result.RuntimeKind,
		status:             TerminalStatusRunning,
		title:              strings.TrimSpace(result.Title),
		workspaceID:        workspaceID,
		onEnded:            m.sessionEnded,
		onPersistenceFault: m.sessionPersistenceFault,
	}
	if err := m.persistCreatedSession(ctx, session); err != nil {
		m.sessionPersistenceFault(nil)
		m.abortUncommittedSession(session)
		return TerminalSession{}, err
	}

	commitErr := m.commitCreate(session)
	reserved = false
	if commitErr != nil {
		terminateCtx, cancelTerminate := context.WithTimeout(context.Background(), 5*time.Second)
		terminateErr := session.terminate(terminateCtx)
		cancelTerminate()
		if terminateErr != nil {
			m.abortUncommittedSession(session)
		}
		return TerminalSession{}, commitErr
	}

	go session.receiveLoop(result.PTY)

	return session.snapshot(), nil
}

func (m *terminalSessionManager) get(ctx context.Context, workspaceID string, terminalID string) (TerminalSession, error) {
	if err := ctx.Err(); err != nil {
		return TerminalSession{}, err
	}
	session, err := m.find(workspaceID, terminalID)
	if err != nil {
		return TerminalSession{}, err
	}
	return session.snapshot(), nil
}

func (m *terminalSessionManager) terminate(ctx context.Context, workspaceID string, terminalID string) (TerminalSession, error) {
	session, err := m.find(workspaceID, terminalID)
	if err != nil {
		return TerminalSession{}, err
	}

	if err := session.terminate(ctx); err != nil {
		return TerminalSession{}, err
	}
	return session.snapshot(), nil
}

func (m *terminalSessionManager) resize(ctx context.Context, workspaceID string, terminalID string, input ResizeTerminalInput) (TerminalSession, error) {
	session, err := m.find(workspaceID, terminalID)
	if err != nil {
		return TerminalSession{}, err
	}

	cols := normalizeTerminalDimension(&input.Cols, defaultTerminalCols)
	rows := normalizeTerminalDimension(&input.Rows, defaultTerminalRows)
	if !validTerminalDimensions(cols, rows) {
		return TerminalSession{}, ErrTerminalSizeInvalid
	}
	if err := session.resize(ctx, TerminalPTYSize{Cols: cols, Rows: rows}); err != nil {
		return TerminalSession{}, err
	}
	return session.snapshot(), nil
}

func (m *terminalSessionManager) write(ctx context.Context, workspaceID string, terminalID string, data string) error {
	session, err := m.find(workspaceID, terminalID)
	if err != nil {
		return err
	}
	return session.write(ctx, data)
}

func (m *terminalSessionManager) attachStream(ctx context.Context, workspaceID string, terminalID string, input AttachTerminalInput) (TerminalStream, error) {
	if err := ctx.Err(); err != nil {
		return TerminalStream{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	session, err := m.findLocked(workspaceID, terminalID)
	if err != nil {
		return TerminalStream{}, err
	}
	return session.attachStreamValidated(input)
}

func (m *terminalSessionManager) snapshot(ctx context.Context, workspaceID string, terminalID string) (TerminalSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return TerminalSnapshot{}, err
	}
	m.mu.Lock()
	session, err := m.findLocked(workspaceID, terminalID)
	if err != nil {
		m.mu.Unlock()
		return TerminalSnapshot{}, err
	}
	snapshot := session.outputSnapshot()
	m.mu.Unlock()
	slog.Info(
		"workspace terminal snapshot served",
		"event", "workspace.terminal.snapshot",
		"workspace_id", workspaceID,
		"terminal_session_id", terminalID,
		"from_seq", nullableInt64Value(snapshot.FromSeq),
		"to_seq", nullableInt64Value(snapshot.ToSeq),
		"truncated", boolValue(snapshot.Truncated),
		"data_bytes", len(snapshot.Data),
	)
	return snapshot, nil
}

func (m *terminalSessionManager) closeGuard(ctx context.Context, workspaceID string, terminalID string) (TerminalCloseGuard, error) {
	session, err := m.find(workspaceID, terminalID)
	if err != nil {
		return TerminalCloseGuard{}, err
	}

	snapshot := session.snapshot()
	if isEndedTerminalStatus(snapshot.Status) {
		return TerminalCloseGuard{
			Status:               snapshot.Status,
			Reason:               "not-running",
			RequiresConfirmation: false,
		}, nil
	}

	if foreground, ok := session.foregroundProcess(ctx); ok {
		if !foreground.hasForegroundProcess {
			return TerminalCloseGuard{
				Status:               snapshot.Status,
				Reason:               "not-running",
				RequiresConfirmation: false,
			}, nil
		}
		return TerminalCloseGuard{
			Status:               snapshot.Status,
			Reason:               "foreground-process",
			RequiresConfirmation: true,
			LeaderCommand:        foreground.leaderCommand,
		}, nil
	}

	return TerminalCloseGuard{
		Status:               snapshot.Status,
		Reason:               "unknown",
		RequiresConfirmation: true,
		LeaderCommand:        nil,
	}, nil
}

func (m *terminalSessionManager) close() error {
	m.mu.Lock()
	m.closing = true
	sessions := make([]*terminalRuntimeSession, 0, len(m.sessions))
	for _, session := range m.sessions {
		sessions = append(sessions, session)
	}
	m.mu.Unlock()

	var closeErr error
	for _, session := range sessions {
		if m.durable {
			closeErr = errors.Join(closeErr, session.detachForServiceShutdown())
			continue
		}
		closeErr = errors.Join(closeErr, session.evict())
	}
	m.mu.Lock()
	clear(m.sessions)
	clear(m.retainedEnded)
	m.endedOrder = nil
	m.activeSessions = 0
	m.startingSessions = 0
	m.mu.Unlock()
	return closeErr
}

func (m *terminalSessionManager) find(workspaceID string, terminalID string) (*terminalRuntimeSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.findLocked(workspaceID, terminalID)
}

func (m *terminalSessionManager) findLocked(workspaceID string, terminalID string) (*terminalRuntimeSession, error) {
	if !m.workspaceIDAllowed(workspaceID) {
		return nil, ErrTerminalNotFound
	}
	if m.closing {
		return nil, ErrTerminalServiceClosing
	}
	session := m.sessions[strings.TrimSpace(terminalID)]
	if session == nil || session.workspaceID != strings.TrimSpace(workspaceID) {
		return nil, ErrTerminalNotFound
	}
	return session, nil
}

func (m *terminalSessionManager) workspaceIDAllowed(workspaceID string) bool {
	return m == nil || !m.durable || strings.TrimSpace(workspaceID) == m.runtimeWorkspace
}
