package agentruntime

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	agentsessionstore "github.com/tutti-os/tutti/packages/agent/daemon/activity"
	activityshared "github.com/tutti-os/tutti/packages/agent/daemon/activity/events"
)

func TestControllerShutdownWaitsForLateStartAndClosesItsProcess(t *testing.T) {
	t.Parallel()

	adapter := newShutdownBlockingAdapter()
	controller := NewController([]Adapter{adapter}, nil)
	startDone := make(chan error, 1)
	go func() {
		_, err := controller.Start(context.Background(), StartInput{
			RoomID:         "room-1",
			AgentSessionID: "late-session",
			Provider:       adapter.Provider(),
		})
		startDone <- err
	}()
	<-adapter.startEntered

	closeDone := make(chan CloseAllLiveSessionsResult, 1)
	go func() {
		closeDone <- controller.CloseAllLiveSessions(context.Background())
	}()
	waitForControllerClosing(t, controller)

	_, err := controller.Start(context.Background(), StartInput{
		RoomID:         "room-1",
		AgentSessionID: "must-not-start",
		Provider:       adapter.Provider(),
	})
	if !errors.Is(err, ErrControllerClosing) {
		t.Fatalf("Start() during shutdown error = %v, want %v", err, ErrControllerClosing)
	}
	select {
	case result := <-closeDone:
		t.Fatalf("CloseAllLiveSessions() returned before in-flight Start: %#v", result)
	default:
	}

	close(adapter.releaseStart)
	if err := <-startDone; err != nil {
		t.Fatalf("in-flight Start() error = %v", err)
	}
	result := <-closeDone
	if result.Scanned != 1 || result.Closed != 1 || result.Failed != 0 {
		t.Fatalf("CloseAllLiveSessions() = %#v, want one late session closed", result)
	}
	if adapter.hasLive("late-session") {
		t.Fatal("late-created provider process remained live after shutdown")
	}
	if calls := adapter.closeCallCount("late-session"); calls != 1 {
		t.Fatalf("late-created provider Close calls = %d, want 1", calls)
	}

	_, err = controller.Resume(context.Background(), ResumeInput{
		RoomID:            "room-1",
		AgentSessionID:    "resume-must-not-start",
		Provider:          adapter.Provider(),
		ProviderSessionID: "provider-session",
	})
	if !errors.Is(err, ErrControllerClosing) {
		t.Fatalf("Resume() after shutdown error = %v, want %v", err, ErrControllerClosing)
	}
	if repeated := controller.CloseAllLiveSessions(context.Background()); repeated != result {
		t.Fatalf("repeated CloseAllLiveSessions() = %#v, want %#v", repeated, result)
	}
}

func TestControllerShutdownWaitsForLazyResumeAndClosesItsProcess(t *testing.T) {
	t.Parallel()

	adapter := newReleasableAdapter()
	adapter.resumeEntered = make(chan struct{})
	adapter.resumeRelease = make(chan struct{})
	controller := NewController([]Adapter{adapter}, nil)
	started := startReleasableSession(t, controller, "lazy-resume-session")
	adapter.dropLiveSession(started.Session.AgentSessionID)

	execDone := make(chan error, 1)
	go func() {
		_, err := controller.Exec(context.Background(), ExecInput{
			RoomID:         started.Session.RoomID,
			AgentSessionID: started.Session.AgentSessionID,
			Content:        textPrompt("resume during shutdown"),
		})
		execDone <- err
	}()
	<-adapter.resumeEntered

	closeDone := make(chan CloseAllLiveSessionsResult, 1)
	go func() {
		closeDone <- controller.CloseAllLiveSessions(context.Background())
	}()
	waitForControllerClosing(t, controller)
	select {
	case result := <-closeDone:
		t.Fatalf("shutdown returned before lazy Resume completed: %#v", result)
	default:
	}

	close(adapter.resumeRelease)
	if err := <-execDone; err != nil {
		t.Fatalf("Exec() error = %v", err)
	}
	result := <-closeDone
	if result.Scanned != 1 || result.Closed != 1 || result.Failed != 0 {
		t.Fatalf("CloseAllLiveSessions() = %#v, want resumed process closed", result)
	}
	if adapter.hasLiveSession(started.Session.AgentSessionID) {
		t.Fatal("lazily resumed provider process remained live after shutdown")
	}
	adapter.waitForExec(t, "resume during shutdown")
	adapter.releaseNext()
	waitForSessionStatus(
		t,
		controller,
		started.Session.RoomID,
		started.Session.AgentSessionID,
		SessionStatusReady,
	)
}

func TestControllerShutdownFlushesAndStopsReportWorker(t *testing.T) {
	t.Parallel()

	reporter := &shutdownBlockingReporter{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	controller := NewController(nil, reporter)
	controller.enqueueReport(context.Background(), agentsessionstore.ReportActivityInput{
		WorkspaceID: "room-1",
		Source: agentsessionstore.EventSource{
			AgentID: "agent-session-1",
		},
		StatePatches: []agentsessionstore.WorkspaceAgentStatePatch{{
			AgentSessionID:  "agent-session-1",
			LifecycleStatus: "ready",
		}},
	})

	closeDone := make(chan struct{})
	go func() {
		controller.CloseAllLiveSessions(context.Background())
		close(closeDone)
	}()
	<-reporter.entered
	select {
	case <-closeDone:
		t.Fatal("shutdown returned before queued report completed")
	default:
	}
	close(reporter.release)
	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not finish after report worker drained")
	}
	select {
	case <-controller.reportDone:
	default:
		t.Fatal("report worker remained running after shutdown")
	}
	if calls := reporter.callCount(); calls != 1 {
		t.Fatalf("report calls = %d, want 1", calls)
	}

	controller.enqueueReport(context.Background(), agentsessionstore.ReportActivityInput{
		WorkspaceID: "room-1",
		Source:      agentsessionstore.EventSource{AgentID: "agent-session-1"},
		StatePatches: []agentsessionstore.WorkspaceAgentStatePatch{{
			AgentSessionID: "agent-session-1",
		}},
	})
	if calls := reporter.callCount(); calls != 1 {
		t.Fatalf("report calls after shutdown = %d, want sealed queue", calls)
	}
}

func waitForControllerClosing(t *testing.T, controller *Controller) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !controller.shutdown.closing.Load() {
		if time.Now().After(deadline) {
			t.Fatal("controller did not enter closing state")
		}
		time.Sleep(time.Millisecond)
	}
}

type shutdownBlockingAdapter struct {
	startEntered chan struct{}
	releaseStart chan struct{}
	startOnce    sync.Once

	mu         sync.Mutex
	live       map[string]bool
	closeCalls map[string]int
}

func newShutdownBlockingAdapter() *shutdownBlockingAdapter {
	return &shutdownBlockingAdapter{
		startEntered: make(chan struct{}),
		releaseStart: make(chan struct{}),
		live:         make(map[string]bool),
		closeCalls:   make(map[string]int),
	}
}

func (*shutdownBlockingAdapter) Provider() string { return "shutdown-test" }

func (a *shutdownBlockingAdapter) Start(_ context.Context, session Session) ([]activityshared.Event, error) {
	a.startOnce.Do(func() { close(a.startEntered) })
	<-a.releaseStart
	a.mu.Lock()
	a.live[session.AgentSessionID] = true
	a.mu.Unlock()
	return []activityshared.Event{
		newSessionActivityEvent(session, EventSessionStarted, SessionStatusReady, nil),
	}, nil
}

func (*shutdownBlockingAdapter) Resume(context.Context, Session) error { return nil }

func (a *shutdownBlockingAdapter) Close(_ context.Context, session Session) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closeCalls[session.AgentSessionID]++
	a.live[session.AgentSessionID] = false
	return nil
}

func (*shutdownBlockingAdapter) Exec(
	context.Context,
	Session,
	[]PromptContentBlock,
	string,
	string,
	EventSink,
	CommandSnapshotSink,
) ([]activityshared.Event, error) {
	return nil, nil
}

func (*shutdownBlockingAdapter) Cancel(context.Context, Session, string) ([]activityshared.Event, error) {
	return nil, nil
}

func (a *shutdownBlockingAdapter) HasLiveSession(session Session) bool {
	return a.hasLive(session.AgentSessionID)
}

func (a *shutdownBlockingAdapter) hasLive(agentSessionID string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.live[agentSessionID]
}

func (a *shutdownBlockingAdapter) closeCallCount(agentSessionID string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closeCalls[agentSessionID]
}

type shutdownBlockingReporter struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once

	mu    sync.Mutex
	calls int
}

func (r *shutdownBlockingReporter) Report(context.Context, agentsessionstore.ReportActivityInput) error {
	r.once.Do(func() { close(r.entered) })
	<-r.release
	r.mu.Lock()
	r.calls++
	r.mu.Unlock()
	return nil
}

func (r *shutdownBlockingReporter) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls
}
