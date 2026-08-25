package agent

import (
	"context"
	"errors"
	"testing"

	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
)

func TestResolveSessionCWDKeepsLocalBehaviorWithoutResolver(t *testing.T) {
	t.Parallel()

	allocator := &recordingSessionDirectoryAllocator{result: "/local/session"}
	service := &Service{SessionDirectoryAllocator: allocator}
	explicit := "  /local/repo  "

	got, err := service.resolveSessionCWD(context.Background(), "ws-local", &explicit)
	if err != nil {
		t.Fatalf("resolveSessionCWD(explicit) error = %v", err)
	}
	if got != "/local/repo" {
		t.Fatalf("resolveSessionCWD(explicit) = %q, want /local/repo", got)
	}
	if allocator.callCount != 0 {
		t.Fatalf("allocator calls after explicit CWD = %d, want 0", allocator.callCount)
	}

	got, err = service.resolveSessionCWD(context.Background(), "ws-local", nil)
	if err != nil {
		t.Fatalf("resolveSessionCWD(empty) error = %v", err)
	}
	if got != allocator.result {
		t.Fatalf("resolveSessionCWD(empty) = %q, want %q", got, allocator.result)
	}
	if allocator.callCount != 1 {
		t.Fatalf("allocator calls after empty CWD = %d, want 1", allocator.callCount)
	}
}

func TestServiceCreatePassesWorkspaceIDToSessionCWDResolver(t *testing.T) {
	t.Parallel()

	runtime := newFakeRuntime()
	service := newTestService(runtime)
	resolver := &recordingSessionCWDResolver{result: "/workspace/repo"}
	service.SessionCWDResolver = resolver
	service.SessionDirectoryAllocator = &recordingSessionDirectoryAllocator{
		err: errors.New("local allocator must not run"),
	}
	requestedCWD := " repo "

	session, err := service.Create(context.Background(), " assignment-1 ", CreateSessionInput{
		AgentSessionID: "fixed-cwd-session",
		AgentTargetID:  agenttargetbiz.IDLocalCodex,
		Cwd:            &requestedCWD,
	})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	if len(resolver.calls) != 1 {
		t.Fatalf("resolver calls = %#v, want one", resolver.calls)
	}
	if resolver.calls[0].workspaceID != "assignment-1" || resolver.calls[0].cwd != "repo" {
		t.Fatalf("resolver call = %#v, want assignment-1/repo", resolver.calls[0])
	}
	if session.Cwd != resolver.result {
		t.Fatalf("session CWD = %q, want %q", session.Cwd, resolver.result)
	}
	if len(runtime.startCalls) != 1 || runtime.startCalls[0].Cwd != resolver.result {
		t.Fatalf("runtime start calls = %#v, want resolved logical CWD", runtime.startCalls)
	}
}

func TestLiveModelDiscoveryPassesWorkspaceIDAndEmptyCWDToResolver(t *testing.T) {
	t.Parallel()

	resolverErr := errors.New("stop after CWD resolution")
	for _, requestedCWD := range []string{"", "repo"} {
		t.Run(requestedCWD, func(t *testing.T) {
			service := NewService(newFakeRuntime())
			resolver := &recordingSessionCWDResolver{err: resolverErr}
			service.SessionCWDResolver = resolver

			_, err := service.discoverLiveComposerModelsUncached(
				context.Background(),
				"cursor",
				"assignment-live",
				requestedCWD,
				ComposerSettings{},
			)
			if !errors.Is(err, resolverErr) {
				t.Fatalf("discoverLiveComposerModelsUncached() error = %v, want %v", err, resolverErr)
			}
			if len(resolver.calls) != 1 {
				t.Fatalf("resolver calls = %#v, want one", resolver.calls)
			}
			if resolver.calls[0].workspaceID != "assignment-live" || resolver.calls[0].cwd != requestedCWD {
				t.Fatalf("resolver call = %#v, want assignment-live/%q", resolver.calls[0], requestedCWD)
			}
		})
	}
}

func TestLiveModelDiscoveryKeepsLocalEmptyCWDBehavior(t *testing.T) {
	t.Parallel()

	allocator := &recordingSessionDirectoryAllocator{result: "/local/session"}
	service := NewService(newFakeRuntime())
	service.SessionDirectoryAllocator = allocator

	_, err := service.discoverLiveComposerModelsUncached(
		context.Background(),
		"cursor",
		"ws-local",
		"",
		ComposerSettings{},
	)
	if !errors.Is(err, errLiveModelDiscoveryAlreadyAttempted) {
		t.Fatalf("discoverLiveComposerModelsUncached() error = %v, want %v", err, errLiveModelDiscoveryAlreadyAttempted)
	}
	if allocator.callCount != 0 {
		t.Fatalf("allocator calls = %d, want 0 for Local empty live-discovery CWD", allocator.callCount)
	}
}

type recordedSessionCWDRequest struct {
	workspaceID string
	cwd         string
}

type recordingSessionCWDResolver struct {
	result string
	err    error
	calls  []recordedSessionCWDRequest
}

func (r *recordingSessionCWDResolver) ResolveSessionCWD(
	_ context.Context,
	workspaceID string,
	cwd string,
) (string, error) {
	r.calls = append(r.calls, recordedSessionCWDRequest{workspaceID: workspaceID, cwd: cwd})
	return r.result, r.err
}

type recordingSessionDirectoryAllocator struct {
	result    string
	err       error
	callCount int
}

func (a *recordingSessionDirectoryAllocator) CreateSessionDirectory(context.Context) (string, error) {
	a.callCount++
	return a.result, a.err
}

var _ SessionCWDResolver = (*recordingSessionCWDResolver)(nil)
var _ SessionDirectoryAllocator = (*recordingSessionDirectoryAllocator)(nil)
