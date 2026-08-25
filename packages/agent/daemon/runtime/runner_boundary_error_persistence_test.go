package agentruntime

import (
	"context"
	"errors"
	"strings"
	"testing"

	activityshared "github.com/tutti-os/tutti/packages/agent/daemon/activity/events"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestRunnerBoundaryErrorDoesNotEnterPersistedSessionState(t *testing.T) {
	t.Parallel()

	cause := errors.New("CANARY_TOKEN=/srv/private/assignment.env")
	reporter := &recordingReporter{}
	controller := NewController([]Adapter{runnerBoundaryFailingAdapter{cause: cause}}, reporter)
	started, err := controller.Start(context.Background(), StartInput{
		RoomID:         "assignment-1",
		AgentSessionID: "session-1",
		Provider:       ProviderHermes,
		CWD:            "/workspace",
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	want := "runner execution operation failed: process_start"
	if started.Session.LastError != want {
		t.Fatalf("LastError = %q, want %q", started.Session.LastError, want)
	}
	if strings.Contains(started.Session.LastError, "CANARY_TOKEN") || strings.Contains(started.Session.LastError, "/srv/private") {
		t.Fatalf("LastError leaked runner detail: %q", started.Session.LastError)
	}
	stored, ok := controller.get("assignment-1", "session-1")
	if !ok || stored.LastError != want {
		t.Fatalf("stored session = %#v, ok=%v", stored, ok)
	}
	reports := reporter.waitForCalls(t, 1)
	for _, update := range reports[0].report.MessageUpdates {
		detail, _ := update.Payload["detail"].(string)
		if strings.Contains(detail, "CANARY_TOKEN") || strings.Contains(detail, "/srv/private") {
			t.Fatalf("reported detail leaked runner cause: %q", detail)
		}
	}
}

type runnerBoundaryFailingAdapter struct {
	cause error
}

func (runnerBoundaryFailingAdapter) Provider() string { return ProviderHermes }

func (a runnerBoundaryFailingAdapter) Start(context.Context, Session) ([]activityshared.Event, error) {
	return nil, executionbackend.WrapRunnerError(executionbackend.RunnerOperationProcessStart, a.cause)
}

func (runnerBoundaryFailingAdapter) Resume(context.Context, Session) error { return nil }
func (runnerBoundaryFailingAdapter) Close(context.Context, Session) error  { return nil }

func (runnerBoundaryFailingAdapter) Exec(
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

func (runnerBoundaryFailingAdapter) Cancel(context.Context, Session, string) ([]activityshared.Event, error) {
	return nil, nil
}
