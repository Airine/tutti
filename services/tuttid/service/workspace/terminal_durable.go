package workspace

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

var (
	ErrTerminalDurableBackendRequired      = errors.New("durable terminal execution backend is required")
	ErrTerminalRuntimeStoreRequired        = errors.New("terminal runtime store is required")
	ErrTerminalRuntimeWorkspaceMismatch    = errors.New("terminal runtime workspace does not match the durable assignment")
	ErrTerminalRuntimePersistenceFailed    = errors.New("workspace terminal runtime persistence failed")
	ErrTerminalRuntimeSequenceRequired     = errors.New("durable terminal output sequence is required")
	ErrTerminalRuntimeSequenceInvalid      = errors.New("terminal runtime sequence is invalid")
	ErrTerminalRuntimeRecoveryFailed       = errors.New("workspace terminal runtime recovery failed")
	ErrTerminalRuntimeRecoveryDataInvalid  = errors.New("workspace terminal runtime recovery data is invalid")
	ErrTerminalRuntimeRecoveryCapacity     = errors.New("workspace terminal recovery exceeds active capacity")
	ErrTerminalRuntimeRecoveryAttachFailed = errors.New("workspace terminal runtime attachment recovery failed")
)

const terminalRuntimePersistenceTimeout = 5 * time.Second

type terminalRuntimeStore interface {
	workspacedata.TerminalRuntimeStore
}

type recoveredTerminalRuntime struct {
	record workspacebiz.TerminalRuntimeRecord
	output []workspacebiz.TerminalRuntimeOutputChunk
}

// NewDurableTerminalService restores assignment-owned PTYs before exposing the
// service. Unlike Local construction, Close only releases runner attachments;
// explicit terminal deletion remains the process-termination boundary.
func NewDurableTerminalService(
	ctx context.Context,
	backend DurableTerminalExecutionBackend,
	store workspacedata.TerminalRuntimeStore,
	workspaceID string,
) (*TerminalService, error) {
	return NewDurableTerminalServiceWithLimits(
		ctx,
		backend,
		store,
		workspaceID,
		defaultTerminalServiceLimits(),
	)
}

func NewDurableTerminalServiceWithLimits(
	ctx context.Context,
	backend DurableTerminalExecutionBackend,
	store workspacedata.TerminalRuntimeStore,
	workspaceID string,
	limits TerminalServiceLimits,
) (*TerminalService, error) {
	if isNilTerminalDependency(backend) {
		return nil, ErrTerminalDurableBackendRequired
	}
	if isNilTerminalDependency(store) {
		return nil, ErrTerminalRuntimeStoreRequired
	}
	if limits.MaxActiveSessions <= 0 || limits.MaxRetainedEndedSessions < 0 {
		return nil, ErrTerminalServiceLimitsInvalid
	}
	workspaceID, err := normalizeWorkspaceID(workspaceID)
	if err != nil {
		return nil, err
	}
	if binding, ok := RunnerTerminalBackendBinding(backend); ok {
		if binding.AssignmentID != workspaceID {
			return nil, ErrTerminalRuntimeWorkspaceMismatch
		}
	}

	manager := newTerminalSessionManager(backend, limits)
	manager.durable = true
	manager.runtimeStore = store
	manager.runtimeWorkspace = workspaceID
	if err := manager.recoverDurableSessions(ctx, backend); err != nil {
		return nil, err
	}

	service := &TerminalService{
		executionBackend: backend,
		limits:           limits,
	}
	service.initOnce.Do(func() {
		service.manager = manager
	})
	return service, nil
}

func (m *terminalSessionManager) persistCreatedSession(
	ctx context.Context,
	session *terminalRuntimeSession,
) error {
	if m == nil || !m.durable {
		return nil
	}
	if session == nil || isNilTerminalDependency(m.runtimeStore) ||
		session.workspaceID != m.runtimeWorkspace {
		return ErrTerminalRuntimePersistenceFailed
	}
	record := workspacebiz.TerminalRuntimeRecord{
		WorkspaceID: session.workspaceID,
		TerminalID:  session.id,
		RunnerPTYID: session.runnerPTYID,
		CWD:         session.cwd,
		Title:       session.title,
		ProfileID:   cloneStringPointer(session.profileID),
		RuntimeKind: string(session.runtimeKind),
		State:       workspacebiz.TerminalRuntimeStateActive,
		Cols:        session.cols,
		Rows:        session.rows,
		LastSeq:     0,
		CreatedAt:   session.createdAt,
		UpdatedAt:   session.createdAt,
	}
	persistCtx, cancelPersist := terminalRuntimeStoreContext(ctx)
	defer cancelPersist()
	if err := m.runtimeStore.CreateTerminalRuntime(persistCtx, record); err != nil {
		slog.Error(
			"workspace terminal durable create failed",
			"event", "workspace.terminal.persistence.create_failed",
			"workspace_id", session.workspaceID,
			"terminal_session_id", session.id,
		)
		return ErrTerminalRuntimePersistenceFailed
	}
	return nil
}

func (m *terminalSessionManager) abortUncommittedSession(session *terminalRuntimeSession) {
	if session == nil {
		return
	}
	m.terminateUncommittedPTY(session.pty)
	_ = session.releasePTY()
}

func (m *terminalSessionManager) terminateUncommittedPTY(pty TerminalPTY) {
	if m == nil || isNilTerminalDependency(pty) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = pty.Terminate(ctx)
}

func validDurableTerminalPTYID(ptyID string) bool {
	_, err := normalizeRunnerTerminalPTYID(ptyID)
	return err == nil
}

func (s *terminalRuntimeSession) persistCheckpointLocked(seq int64, data string) error {
	if isNilTerminalDependency(s.runtimeStore) {
		return nil
	}
	now := time.Now().UTC()
	chunk := workspacebiz.TerminalRuntimeOutputChunk{
		WorkspaceID: s.workspaceID,
		TerminalID:  s.id,
		Seq:         seq,
		Data:        data,
	}
	persistCtx, cancelPersist := terminalRuntimeStoreContext(context.Background())
	defer cancelPersist()
	err := s.runtimeStore.CheckpointTerminalRuntime(persistCtx, workspacedata.TerminalRuntimeCheckpoint{
		WorkspaceID:       s.workspaceID,
		TerminalID:        s.id,
		ExpectedLastSeq:   s.seq,
		LastSeq:           seq,
		Output:            &chunk,
		UpdatedAt:         now,
		MaxRetainedFrames: maxTerminalReplayFrames,
		MaxRetainedBytes:  maxTerminalReplayChars,
	})
	if err != nil {
		slog.Error(
			"workspace terminal output checkpoint failed",
			"event", "workspace.terminal.persistence.checkpoint_failed",
			"workspace_id", s.workspaceID,
			"terminal_session_id", s.id,
		)
	}
	return err
}

func (s *terminalRuntimeSession) persistGapLocked(gapEnd int64) error {
	if isNilTerminalDependency(s.runtimeStore) {
		return nil
	}
	persistCtx, cancelPersist := terminalRuntimeStoreContext(context.Background())
	defer cancelPersist()
	err := s.runtimeStore.CheckpointTerminalRuntime(persistCtx, workspacedata.TerminalRuntimeCheckpoint{
		WorkspaceID:       s.workspaceID,
		TerminalID:        s.id,
		ExpectedLastSeq:   s.seq,
		LastSeq:           gapEnd,
		UpdatedAt:         time.Now().UTC(),
		MaxRetainedFrames: maxTerminalReplayFrames,
		MaxRetainedBytes:  maxTerminalReplayChars,
	})
	if err != nil {
		slog.Error(
			"workspace terminal gap checkpoint failed",
			"event", "workspace.terminal.persistence.gap_checkpoint_failed",
			"workspace_id", s.workspaceID,
			"terminal_session_id", s.id,
		)
	}
	return err
}

func (s *terminalRuntimeSession) persistResizeLocked(size TerminalPTYSize, updatedAt time.Time) error {
	if isNilTerminalDependency(s.runtimeStore) {
		return nil
	}
	persistCtx, cancelPersist := terminalRuntimeStoreContext(context.Background())
	defer cancelPersist()
	err := s.runtimeStore.ResizeTerminalRuntime(persistCtx, workspacedata.TerminalRuntimeResize{
		WorkspaceID: s.workspaceID,
		TerminalID:  s.id,
		Cols:        size.Cols,
		Rows:        size.Rows,
		UpdatedAt:   updatedAt,
	})
	if err != nil {
		slog.Error(
			"workspace terminal size persistence failed",
			"event", "workspace.terminal.persistence.resize_failed",
			"workspace_id", s.workspaceID,
			"terminal_session_id", s.id,
		)
	}
	return err
}

func (s *terminalRuntimeSession) persistEndLocked(
	status TerminalStatus,
	endedAt time.Time,
	lastError *string,
	exitCode *int,
	exitSignal *string,
) error {
	if isNilTerminalDependency(s.runtimeStore) {
		return nil
	}
	state := workspacebiz.TerminalRuntimeStateExited
	if status == TerminalStatusFailed {
		state = workspacebiz.TerminalRuntimeStateFailed
	}
	persistCtx, cancelPersist := terminalRuntimeStoreContext(context.Background())
	defer cancelPersist()
	err := s.runtimeStore.EndTerminalRuntime(persistCtx, workspacedata.TerminalRuntimeEnd{
		WorkspaceID:     s.workspaceID,
		TerminalID:      s.id,
		ExpectedLastSeq: s.seq,
		State:           state,
		EndedAt:         endedAt,
		LastError:       cloneStringPointer(lastError),
		ExitCode:        cloneIntPointer(exitCode),
		ExitSignal:      cloneStringPointer(exitSignal),
	})
	if err != nil {
		slog.Error(
			"workspace terminal end persistence failed",
			"event", "workspace.terminal.persistence.end_failed",
			"workspace_id", s.workspaceID,
			"terminal_session_id", s.id,
		)
	}
	return err
}

func terminalRuntimeStoreContext(parent context.Context) (context.Context, context.CancelFunc) {
	if parent == nil {
		parent = context.Background()
	}
	return context.WithTimeout(context.WithoutCancel(parent), terminalRuntimePersistenceTimeout)
}

func (m *terminalSessionManager) recoverDurableSessions(
	ctx context.Context,
	backend DurableTerminalExecutionBackend,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := m.runtimeStore.ValidateTerminalRuntimeWorkspace(ctx, m.runtimeWorkspace); err != nil {
		if errors.Is(err, workspacedata.ErrTerminalRuntimeWorkspaceConflict) {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		return fmt.Errorf("%w: validate workspace ownership", ErrTerminalRuntimeRecoveryFailed)
	}
	records, err := m.runtimeStore.ListTerminalRuntimes(ctx, m.runtimeWorkspace)
	if err != nil {
		return fmt.Errorf("%w: list records", ErrTerminalRuntimeRecoveryFailed)
	}
	entries := make([]recoveredTerminalRuntime, 0, len(records))
	seen := make(map[string]struct{}, len(records))
	activeCount := 0
	for _, record := range records {
		if _, duplicate := seen[record.TerminalID]; duplicate {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		seen[record.TerminalID] = struct{}{}
		if err := validateRecoveredTerminalRuntime(record, m.runtimeWorkspace, backend); err != nil {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		entries = append(entries, recoveredTerminalRuntime{record: record})
		if record.State == workspacebiz.TerminalRuntimeStateActive {
			activeCount++
		}
	}
	if activeCount > m.limits.MaxActiveSessions {
		return ErrTerminalRuntimeRecoveryCapacity
	}

	entries, err = m.pruneRecoveredEndedSessions(ctx, entries)
	if err != nil {
		return err
	}
	for index := range entries {
		output, outputErr := m.runtimeStore.ListTerminalRuntimeOutput(
			ctx,
			m.runtimeWorkspace,
			entries[index].record.TerminalID,
		)
		if outputErr != nil || validateRecoveredTerminalOutput(entries[index].record, output) != nil {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		entries[index].output = output
	}

	recovered := make([]*terminalRuntimeSession, 0, len(entries))
	active := make([]*terminalRuntimeSession, 0, activeCount)
	for _, entry := range entries {
		session := terminalRuntimeSessionFromRecord(entry, m.runtimeStore, m.sessionEnded)
		session.onPersistenceFault = m.sessionPersistenceFault
		if entry.record.State == workspacebiz.TerminalRuntimeStateActive {
			lifetimeCtx, cancelLifetime := context.WithCancel(context.WithoutCancel(ctx))
			afterSeq := entry.record.LastSeq
			pty, attachErr := backend.AttachPTY(ctx, lifetimeCtx, TerminalPTYAttachRequest{
				WorkspaceID: entry.record.WorkspaceID,
				SessionID:   entry.record.TerminalID,
				PTYID:       entry.record.RunnerPTYID,
				AfterSeq:    &afterSeq,
			})
			if attachErr != nil || isNilTerminalDependency(pty) {
				cancelLifetime()
				if !isNilTerminalDependency(pty) {
					_ = pty.Close()
				}
				closeRecoveredTerminalAttachments(active)
				return ErrTerminalRuntimeRecoveryAttachFailed
			}
			session.cancelLifetime = cancelLifetime
			session.pty = pty
			active = append(active, session)
		}
		recovered = append(recovered, session)
	}

	m.mu.Lock()
	endedSessions := make([]*terminalRuntimeSession, 0, len(recovered))
	for _, session := range recovered {
		m.sessions[session.id] = session
		if isEndedTerminalStatus(session.status) {
			m.retainedEnded[session.id] = struct{}{}
			endedSessions = append(endedSessions, session)
			continue
		}
		m.activeSessions++
	}
	sort.SliceStable(endedSessions, func(i int, j int) bool {
		return endedSessions[i].endedAt.Before(*endedSessions[j].endedAt)
	})
	for _, session := range endedSessions {
		m.endedOrder = append(m.endedOrder, session.id)
	}
	m.mu.Unlock()
	for _, session := range active {
		go session.receiveLoop(session.pty)
	}
	return nil
}

func (m *terminalSessionManager) pruneRecoveredEndedSessions(
	ctx context.Context,
	entries []recoveredTerminalRuntime,
) ([]recoveredTerminalRuntime, error) {
	ended := make([]recoveredTerminalRuntime, 0, len(entries))
	for _, entry := range entries {
		if entry.record.State != workspacebiz.TerminalRuntimeStateActive {
			ended = append(ended, entry)
		}
	}
	sort.SliceStable(ended, func(i int, j int) bool {
		return ended[i].record.EndedAt.Before(*ended[j].record.EndedAt)
	})
	evictCount := len(ended) - m.limits.MaxRetainedEndedSessions
	if evictCount <= 0 {
		return entries, nil
	}
	evicted := make(map[string]struct{}, evictCount)
	for _, entry := range ended[:evictCount] {
		if err := m.runtimeStore.DeleteTerminalRuntime(ctx, entry.record.WorkspaceID, entry.record.TerminalID); err != nil {
			return nil, fmt.Errorf("%w: prune ended records", ErrTerminalRuntimeRecoveryFailed)
		}
		evicted[entry.record.TerminalID] = struct{}{}
	}
	kept := make([]recoveredTerminalRuntime, 0, len(entries)-evictCount)
	for _, entry := range entries {
		if _, remove := evicted[entry.record.TerminalID]; !remove {
			kept = append(kept, entry)
		}
	}
	return kept, nil
}

func terminalRuntimeSessionFromRecord(
	entry recoveredTerminalRuntime,
	store terminalRuntimeStore,
	onEnded func(*terminalRuntimeSession),
) *terminalRuntimeSession {
	record := entry.record
	status := TerminalStatusDetached
	switch record.State {
	case workspacebiz.TerminalRuntimeStateExited:
		status = TerminalStatusExited
	case workspacebiz.TerminalRuntimeStateFailed:
		status = TerminalStatusFailed
	}
	chunks := make([]terminalOutputChunk, 0, len(entry.output))
	var output strings.Builder
	outputChars := 0
	for _, chunk := range entry.output {
		chunks = append(chunks, terminalOutputChunk{seq: chunk.Seq, data: chunk.Data})
		output.WriteString(chunk.Data)
		outputChars += len(chunk.Data)
	}
	return &terminalRuntimeSession{
		cols:         record.Cols,
		createdAt:    record.CreatedAt,
		cwd:          record.CWD,
		endedAt:      cloneTimePointer(record.EndedAt),
		exitCode:     cloneIntPointer(record.ExitCode),
		exitSignal:   cloneStringPointer(record.ExitSignal),
		id:           record.TerminalID,
		lastError:    cloneStringPointer(record.LastError),
		output:       output.String(),
		outputChunks: chunks,
		outputChars:  outputChars,
		profileID:    cloneStringPointer(record.ProfileID),
		runnerPTYID:  record.RunnerPTYID,
		runtimeKind:  TerminalRuntimeKindVM,
		runtimeStore: store,
		rows:         record.Rows,
		seq:          record.LastSeq,
		status:       status,
		title:        record.Title,
		updatedAt:    cloneTimePointer(&record.UpdatedAt),
		workspaceID:  record.WorkspaceID,
		onEnded:      onEnded,
	}
}

func closeRecoveredTerminalAttachments(sessions []*terminalRuntimeSession) {
	for _, session := range sessions {
		if session == nil {
			continue
		}
		_ = session.releasePTY()
	}
}

func validateRecoveredTerminalRuntime(
	record workspacebiz.TerminalRuntimeRecord,
	workspaceID string,
	backend DurableTerminalExecutionBackend,
) error {
	if record.WorkspaceID != workspaceID || strings.TrimSpace(record.TerminalID) != record.TerminalID {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	parsedTerminalID, err := uuid.Parse(record.TerminalID)
	if err != nil || parsedTerminalID.String() != record.TerminalID {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if _, err := normalizeRunnerTerminalPTYID(record.RunnerPTYID); err != nil {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if record.RuntimeKind != string(TerminalRuntimeKindVM) || !record.State.Valid() ||
		!validTerminalDimensions(record.Cols, record.Rows) || !validTerminalSequenceCursor(record.LastSeq) ||
		record.CreatedAt.IsZero() || record.UpdatedAt.IsZero() ||
		record.UpdatedAt.Before(record.CreatedAt) {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if !validRecoveredTerminalText(record.Title, maxRunnerTerminalTitleRunes, true) ||
		!validRecoveredTerminalBytes(record.CWD, maxRunnerTerminalCWDBytes, true) {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if record.ProfileID != nil {
		profileID, err := normalizeRunnerTerminalProfileID(*record.ProfileID)
		if err != nil || profileID != *record.ProfileID || profileID == "" {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	}
	if binding, ok := RunnerTerminalBackendBinding(backend); ok {
		if binding.AssignmentID != workspaceID {
			return ErrTerminalRuntimeWorkspaceMismatch
		}
		cwd, err := normalizeRunnerTerminalCWD(record.CWD, binding.LogicalRoot)
		if err != nil || cwd != record.CWD {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	} else if !path.IsAbs(record.CWD) || path.Clean(record.CWD) != record.CWD {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}

	switch record.State {
	case workspacebiz.TerminalRuntimeStateActive:
		if record.EndedAt != nil || record.LastError != nil || record.ExitCode != nil || record.ExitSignal != nil {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	case workspacebiz.TerminalRuntimeStateExited:
		if record.EndedAt == nil || record.LastError != nil || record.ExitSignal != nil ||
			(record.ExitCode != nil && *record.ExitCode != 0) {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	case workspacebiz.TerminalRuntimeStateFailed:
		if record.EndedAt == nil || record.LastError == nil ||
			(*record.LastError != workspacebiz.TerminalRuntimeFailureProcessExited &&
				*record.LastError != workspacebiz.TerminalRuntimeFailureStreamLost) {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		if *record.LastError == workspacebiz.TerminalRuntimeFailureStreamLost &&
			(record.ExitCode != nil || record.ExitSignal != nil) {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	default:
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if record.ExitCode != nil && (*record.ExitCode < 0 || *record.ExitCode > 255) {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if record.ExitSignal != nil && !validRecoveredTerminalExitSignal(*record.ExitSignal) {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	if record.EndedAt != nil && (record.EndedAt.Before(record.CreatedAt) || !record.UpdatedAt.Equal(*record.EndedAt)) {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	return nil
}

func validRecoveredTerminalExitSignal(value string) bool {
	switch value {
	case "SIGABRT", "SIGALRM", "SIGHUP", "SIGINT", "SIGKILL", "SIGPIPE", "SIGQUIT", "SIGTERM":
		return true
	default:
		return false
	}
}

func validateRecoveredTerminalOutput(
	record workspacebiz.TerminalRuntimeRecord,
	output []workspacebiz.TerminalRuntimeOutputChunk,
) error {
	lastSeq := int64(0)
	totalBytes := 0
	if len(output) > maxTerminalReplayFrames {
		return ErrTerminalRuntimeRecoveryDataInvalid
	}
	for _, chunk := range output {
		if chunk.WorkspaceID != record.WorkspaceID || chunk.TerminalID != record.TerminalID ||
			!validTerminalSequence(chunk.Seq) || chunk.Seq <= lastSeq ||
			chunk.Seq > record.LastSeq || chunk.Data == "" {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
		lastSeq = chunk.Seq
		totalBytes += len(chunk.Data)
		if totalBytes > maxTerminalReplayChars {
			return ErrTerminalRuntimeRecoveryDataInvalid
		}
	}
	return nil
}

func validRecoveredTerminalText(value string, maxRunes int, required bool) bool {
	if required && value == "" {
		return false
	}
	if !utf8.ValidString(value) || utf8.RuneCountInString(value) > maxRunes {
		return false
	}
	for _, char := range value {
		if unicode.IsControl(char) {
			return false
		}
	}
	return strings.TrimSpace(value) == value
}

func validRecoveredTerminalBytes(value string, maxBytes int, required bool) bool {
	if required && value == "" {
		return false
	}
	if !utf8.ValidString(value) || len(value) > maxBytes {
		return false
	}
	for _, char := range value {
		if unicode.IsControl(char) {
			return false
		}
	}
	return strings.TrimSpace(value) == value
}
