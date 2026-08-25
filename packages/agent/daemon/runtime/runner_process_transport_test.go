package agentruntime

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

const validRunnerProcessCWD = "/workspace"

func TestNewRunnerProcessTransportRequiresClientAndTrustedAssignment(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	var typedNil *recordingRunnerProcessClient
	for _, test := range []struct {
		name         string
		client       RunnerProcessClient
		assignmentID string
		wantErr      error
	}{
		{name: "nil client", assignmentID: "assignment-1", wantErr: ErrRunnerProcessClientRequired},
		{name: "typed nil client", client: typedNil, assignmentID: "assignment-1", wantErr: ErrRunnerProcessClientRequired},
		{name: "empty assignment", client: client, wantErr: ErrRunnerAssignmentIDRequired},
		{name: "blank assignment", client: client, assignmentID: "  ", wantErr: ErrRunnerAssignmentIDRequired},
	} {
		t.Run(test.name, func(t *testing.T) {
			transport, err := NewRunnerProcessTransport(test.client, test.assignmentID)
			if transport != nil || !errors.Is(err, test.wantErr) {
				t.Fatalf("NewRunnerProcessTransport() = %T, %v; want nil, %v", transport, err, test.wantErr)
			}
		})
	}
}

func TestNewRunnerProcessTransportWithConfigRequiresCanonicalLogicalRoot(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	for _, test := range []struct {
		name        string
		logicalRoot string
		wantErr     error
	}{
		{name: "empty", wantErr: ErrRunnerLogicalRootRequired},
		{name: "blank", logicalRoot: "  ", wantErr: ErrRunnerLogicalRootRequired},
		{name: "filesystem root", logicalRoot: "/", wantErr: ErrRunnerLogicalRootInvalid},
		{name: "relative", logicalRoot: "workspace", wantErr: ErrRunnerLogicalRootInvalid},
		{name: "traversal", logicalRoot: "/workspace/../other", wantErr: ErrRunnerLogicalRootInvalid},
		{name: "noncanonical", logicalRoot: "/workspace/./repo", wantErr: ErrRunnerLogicalRootInvalid},
		{name: "unc", logicalRoot: "//server/share", wantErr: ErrRunnerLogicalRootInvalid},
		{name: "drive", logicalRoot: `C:\workspace`, wantErr: ErrRunnerLogicalRootInvalid},
		{name: "nul", logicalRoot: "/workspace\x00/secret", wantErr: ErrRunnerLogicalRootInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			transport, err := NewRunnerProcessTransportWithConfig(client, RunnerProcessTransportConfig{
				AssignmentID: "assignment-1",
				LogicalRoot:  test.logicalRoot,
			})
			if transport != nil || !errors.Is(err, test.wantErr) {
				t.Fatalf("NewRunnerProcessTransportWithConfig() = %T, %v; want nil, %v", transport, err, test.wantErr)
			}
		})
	}

	transport, err := NewRunnerProcessTransportWithConfig(client, RunnerProcessTransportConfig{
		AssignmentID: " assignment-1 ",
		LogicalRoot:  "/assignment/workspace",
	})
	if err != nil || transport == nil {
		t.Fatalf("NewRunnerProcessTransportWithConfig(valid) = %T, %v", transport, err)
	}
	binding, ok := RunnerProcessBinding(transport)
	if !ok || binding.AssignmentID != "assignment-1" || binding.LogicalRoot != "/assignment/workspace" {
		t.Fatalf("RunnerProcessBinding() = %#v, %v", binding, ok)
	}
	if binding, ok := RunnerProcessBinding(NewLocalProcessTransport()); ok || binding != (RunnerProcessTransportBinding{}) {
		t.Fatalf("RunnerProcessBinding(Local) = %#v, %v", binding, ok)
	}
}

func TestRunnerProcessTransportValidatesRequiredInput(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	tests := []struct {
		name      string
		transport ProcessTransport
		spec      ProcessSpec
		wantErr   error
	}{
		{
			name:      "nil transport",
			transport: (*runnerProcessTransport)(nil),
			spec:      ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			wantErr:   ErrRunnerProcessClientRequired,
		},
		{
			name:      "missing assignment",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			wantErr:   ErrRunnerAssignmentIDRequired,
		},
		{
			name:      "mismatched assignment",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-foreign", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			wantErr:   ErrRunnerAssignmentIDMismatch,
		},
		{
			name:      "missing agent session",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{Provider: ProviderCodex, RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			wantErr:   ErrRunnerAgentSessionIDRequired,
		},
		{
			name:      "missing provider",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			wantErr:   ErrRunnerProcessProviderRequired,
		},
		{
			name:      "missing command",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD},
			wantErr:   ErrRunnerProcessCommandRequired,
		},
		{
			name:      "blank command",
			transport: mustRunnerProcessTransport(t, client),
			spec:      ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"  "}},
			wantErr:   ErrRunnerProcessCommandRequired,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := tt.transport.Start(context.Background(), tt.spec)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("Start() error = %v, want %v", err, tt.wantErr)
			}
		})
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0 for invalid requests", client.callCount)
	}
}

func TestRunnerProcessTransportRejectsUntrustedWorkingDirectoryBeforeRunnerCall(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	transport, err := NewRunnerProcessTransportWithConfig(client, RunnerProcessTransportConfig{
		AssignmentID: "assignment-1",
		LogicalRoot:  "/workspace",
	})
	if err != nil {
		t.Fatalf("NewRunnerProcessTransportWithConfig() error = %v", err)
	}

	for _, test := range []struct {
		name    string
		cwd     string
		wantErr error
	}{
		{name: "empty", wantErr: ErrRunnerProcessCWDRequired},
		{name: "blank", cwd: "  ", wantErr: ErrRunnerProcessCWDRequired},
		{name: "foreign absolute", cwd: "/etc", wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "relative", cwd: "repo", wantErr: ErrRunnerProcessCWDInvalid},
		{name: "parent traversal", cwd: "../secret", wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "embedded traversal", cwd: "/workspace/repo/../secret", wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "unc", cwd: "//server/share", wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "drive", cwd: `C:\workspace`, wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "backslash", cwd: `\workspace\repo`, wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "nul", cwd: "/workspace/repo\x00/secret", wantErr: ErrRunnerProcessPathEscapesRoot},
		{name: "dot segment", cwd: "/workspace/./repo", wantErr: ErrRunnerProcessCWDInvalid},
		{name: "duplicate separator", cwd: "/workspace//repo", wantErr: ErrRunnerProcessCWDInvalid},
		{name: "trailing slash", cwd: "/workspace/repo/", wantErr: ErrRunnerProcessCWDInvalid},
		{name: "surrounding whitespace", cwd: " /workspace/repo ", wantErr: ErrRunnerProcessCWDInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			connection, err := transport.Start(context.Background(), ProcessSpec{
				Provider:       ProviderCodex,
				AgentSessionID: "agent-session-1",
				RoomID:         "assignment-1",
				CWD:            test.cwd,
				Command:        []string{"agent"},
			})
			if connection != nil || !errors.Is(err, test.wantErr) {
				t.Fatalf("Start() = %T, %v; want nil, %v", connection, err, test.wantErr)
			}
		})
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0", client.callCount)
	}
}

func TestRunnerProcessTransportAcceptsExactCustomLogicalRoot(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: newBlockingExitRunnerProcessStream()}
	transport, err := NewRunnerProcessTransportWithConfig(client, RunnerProcessTransportConfig{
		AssignmentID: "assignment-1",
		LogicalRoot:  "/project",
	})
	if err != nil {
		t.Fatalf("NewRunnerProcessTransportWithConfig() error = %v", err)
	}
	connection, err := transport.Start(context.Background(), ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            "/project",
		Command:        []string{"agent"},
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if client.request.Command.WorkingDirectory != "/project" {
		t.Fatalf("runner cwd = %q, want /project", client.request.Command.WorkingDirectory)
	}
	if err := connection.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
}

func TestRunnerProcessTransportMapsAssignmentScopedRequestWithoutLocalResolution(t *testing.T) {
	t.Parallel()

	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{stream: stream}
	client.onStart = func(request RunnerProcessStartRequest) {
		request.Command.Executable = "runner-mutated-command"
		request.Command.Environment[0] = "RUNNER_MUTATED=1"
	}
	transport := mustRunnerProcessTransport(t, client)
	spec := ProcessSpec{
		Provider:             ProviderCodex,
		AgentSessionID:       "agent-session-1",
		LaunchID:             "launch-1",
		RoomID:               " assignment-1 ",
		CWD:                  "/workspace/repo",
		Command:              []string{"runner-only-command", "app-server"},
		Env:                  []string{"TOKEN=short-lived", "PATH=/runner/bin"},
		OpenclawGatewayReady: true,
		DirectStart:          true,
	}

	connection, err := transport.Start(context.Background(), spec)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if connection == nil {
		t.Fatal("Start() connection = nil")
	}
	if client.callCount != 1 {
		t.Fatalf("runner start calls = %d, want 1", client.callCount)
	}
	want := RunnerProcessStartRequest{
		ScopeID:          "assignment-1",
		RuntimeSessionID: "launch-1",
		Purpose:          "agent",
		Command: executionbackend.Command{
			Executable:       "runner-only-command",
			Arguments:        []string{"app-server"},
			WorkingDirectory: "/workspace/repo",
			Environment:      []string{"TOKEN=short-lived", "PATH=/runner/bin"},
		},
		Metadata: executionbackend.RequestMetadata{IdempotencyKey: "launch-1"},
		Attributes: map[string]string{
			"agentSessionId":       "agent-session-1",
			"provider":             ProviderCodex,
			"openclawGatewayReady": "true",
			"directStart":          "true",
		},
	}
	if !reflect.DeepEqual(client.request, want) {
		t.Fatalf("runner request = %#v, want %#v", client.request, want)
	}
	durable, ok := connection.(DurableProcessConnection)
	if !ok {
		t.Fatalf("connection type %T does not expose durable identity", connection)
	}
	if identity := durable.DurableProcessIdentity(); identity != (DurableProcessIdentity{
		LaunchID: "launch-1", ProcessID: "process-1",
	}) {
		t.Fatalf("durable identity = %#v", identity)
	}
	if spec.Command[0] != "runner-only-command" || spec.Env[0] != "TOKEN=short-lived" {
		t.Fatalf("Start() mutated ProcessSpec: command=%#v env=%#v", spec.Command, spec.Env)
	}
}

func TestRunnerProcessTransportGeneratesIndependentLaunchIDs(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	seen := make([]string, 0, 2)
	client.onStart = func(request RunnerProcessStartRequest) {
		seen = append(seen, request.RuntimeSessionID)
	}
	transport := mustRunnerProcessTransport(t, client).(*runnerProcessTransport)
	launchIDs := []string{"launch-generation-1", "launch-generation-2"}
	transport.newLaunchID = func() (string, error) {
		launchID := launchIDs[0]
		launchIDs = launchIDs[1:]
		return launchID, nil
	}

	for range 2 {
		connection, err := transport.Start(context.Background(), ProcessSpec{
			Provider:       ProviderCodex,
			AgentSessionID: "agent-session-1",
			RoomID:         "assignment-1",
			CWD:            validRunnerProcessCWD,
			Command:        []string{"agent"},
		})
		if err != nil {
			t.Fatalf("Start() error = %v", err)
		}
		_ = connection.Close()
	}
	if !reflect.DeepEqual(seen, []string{"launch-generation-1", "launch-generation-2"}) {
		t.Fatalf("runner launch ids = %#v", seen)
	}
	if client.request.Metadata.IdempotencyKey != "launch-generation-2" {
		t.Fatalf("last idempotency key = %q", client.request.Metadata.IdempotencyKey)
	}
}

func TestRunnerProcessTransportFailsClosedWhenLaunchIDGenerationFails(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	transport := mustRunnerProcessTransport(t, client).(*runnerProcessTransport)
	transport.newLaunchID = func() (string, error) {
		return "", errors.New("entropy unavailable")
	}
	connection, err := transport.Start(context.Background(), ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if connection != nil || !errors.Is(err, ErrRunnerProcessLaunchIDGeneration) {
		t.Fatalf("Start() = (%T, %v), want nil, %v", connection, err, ErrRunnerProcessLaunchIDGeneration)
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0", client.callCount)
	}
}

func TestRunnerProcessTransportValidatesCanonicalLaunchIDBeforeRunnerCall(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	transport := mustRunnerProcessTransport(t, client)
	for _, launchID := range []string{
		" ",
		"launch/id",
		"launch id",
		"launch\nCANARY",
		"启动-1",
		strings.Repeat("a", 129),
	} {
		connection, err := transport.Start(context.Background(), ProcessSpec{
			Provider:       ProviderCodex,
			AgentSessionID: "agent-session-1",
			LaunchID:       launchID,
			RoomID:         "assignment-1",
			CWD:            validRunnerProcessCWD,
			Command:        []string{"agent"},
		})
		if connection != nil || !errors.Is(err, ErrRunnerProcessLaunchIDInvalid) {
			t.Fatalf("Start(%q) = (%T, %v), want nil, %v", launchID, connection, err, ErrRunnerProcessLaunchIDInvalid)
		}
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0", client.callCount)
	}
}

func TestRunnerProcessTransportRejectsCanceledStartContext(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	_, err := mustRunnerProcessTransport(t, client).Start(ctx, ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Start() error = %v, want context canceled", err)
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0", client.callCount)
	}
}

func TestRunnerProcessTransportHonorsDeadlineWhileStarting(t *testing.T) {
	t.Parallel()

	deadline := time.Now().Add(50 * time.Millisecond)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()

	var observedDeadline time.Time
	client := runnerProcessClientFunc(func(
		startCtx context.Context,
		lifetimeCtx context.Context,
		_ RunnerProcessStartRequest,
	) (RunnerProcessStream, error) {
		var ok bool
		observedDeadline, ok = startCtx.Deadline()
		if !ok {
			t.Fatal("StartProcess context has no deadline")
		}
		if _, ok := lifetimeCtx.Deadline(); ok {
			t.Fatal("process lifetime context inherited start deadline")
		}
		<-lifetimeCtx.Done()
		return nil, startCtx.Err()
	})

	_, err := mustRunnerProcessTransport(t, client).Start(ctx, ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Start() error = %v, want deadline exceeded", err)
	}
	if !observedDeadline.Equal(deadline) {
		t.Fatalf("StartProcess deadline = %v, want %v", observedDeadline, deadline)
	}
}

func TestRunnerProcessTransportClosesProcessFromCanceledStartRace(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{
		stream: stream,
		onContexts: func(context.Context, context.Context) {
			// Simulate cancellation winning immediately before StartProcess
			// returns a successfully-created remote stream.
			cancel()
		},
	}

	connection, err := mustRunnerProcessTransport(t, client).Start(ctx, ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if connection != nil {
		t.Fatalf("Start() connection = %T, want nil", connection)
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Start() error = %v, want context canceled", err)
	}
	if calls := stream.snapshot().close; calls != 1 {
		t.Fatalf("late runner stream close calls = %d, want 1", calls)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("late runner process context error = %v, want canceled", client.ctx.Err())
	}
}

func TestRunnerProcessTransportClosesStreamReturnedWithStartError(t *testing.T) {
	t.Parallel()

	startErr := errors.New("runner start failed: CANARY_TOKEN=/srv/private/assignment.env")
	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{stream: stream, startErr: startErr}
	connection, err := mustRunnerProcessTransport(t, client).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if connection != nil {
		t.Fatalf("Start() connection = %T, want nil", connection)
	}
	if !errors.Is(err, startErr) {
		t.Fatalf("Start() error = %v, want %v", err, startErr)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("Start() leaked runner error: %q", err)
	}
	if got := err.Error(); got != "runner execution operation failed: process_start" {
		t.Fatalf("Start() error = %q", got)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error = %v, want canceled", client.ctx.Err())
	}
	if calls := stream.snapshot().close; calls != 1 {
		t.Fatalf("unexpected runner stream close calls = %d, want 1", calls)
	}
}

func TestRunnerProcessTransportStartHandoffCancellationRaceDoesNotOrphan(t *testing.T) {
	t.Parallel()

	type startResult struct {
		connection ProcessConnection
		err        error
	}
	for iteration := range 100 {
		ctx, cancel := context.WithCancel(context.Background())
		stream := newBlockingExitRunnerProcessStream()
		startEntered := make(chan struct{})
		returnStream := make(chan struct{})
		var processCtx context.Context
		client := runnerProcessClientFunc(func(
			_ context.Context,
			lifetimeCtx context.Context,
			_ RunnerProcessStartRequest,
		) (RunnerProcessStream, error) {
			processCtx = lifetimeCtx
			close(startEntered)
			<-returnStream
			return stream, nil
		})
		result := make(chan startResult, 1)
		go func() {
			connection, err := mustRunnerProcessTransport(t, client).Start(ctx, ProcessSpec{
				Provider:       ProviderCodex,
				AgentSessionID: "agent-session-1",
				RoomID:         "assignment-1",
				CWD:            validRunnerProcessCWD,
				Command:        []string{"agent"},
			})
			result <- startResult{connection: connection, err: err}
		}()
		<-startEntered

		race := make(chan struct{})
		var racers sync.WaitGroup
		racers.Add(2)
		go func() {
			defer racers.Done()
			<-race
			cancel()
		}()
		go func() {
			defer racers.Done()
			<-race
			close(returnStream)
		}()
		close(race)
		racers.Wait()

		started := <-result
		switch {
		case started.err == nil:
			if started.connection == nil {
				t.Fatalf("iteration %d: successful Start() connection = nil", iteration)
			}
			if err := started.connection.Close(); err != nil {
				t.Fatalf("iteration %d: Close() error = %v", iteration, err)
			}
		case errors.Is(started.err, context.Canceled):
			if started.connection != nil {
				t.Fatalf("iteration %d: canceled Start() connection = %T", iteration, started.connection)
			}
		default:
			t.Fatalf("iteration %d: Start() error = %v", iteration, started.err)
		}
		if !errors.Is(processCtx.Err(), context.Canceled) {
			t.Fatalf("iteration %d: process context error = %v, want canceled", iteration, processCtx.Err())
		}
		_, _, _, closeCalls := stream.snapshot()
		if closeCalls != 1 {
			t.Fatalf("iteration %d: stream close calls = %d, want 1", iteration, closeCalls)
		}
	}
}

func TestRunnerProcessTransportDetachesProcessLifetimeAndPreservesContextValues(t *testing.T) {
	t.Parallel()

	type contextKey string
	const key contextKey = "request-id"
	startCtx, cancelStart := context.WithCancel(context.WithValue(context.Background(), key, "request-1"))
	stream := newBlockingExitRunnerProcessStream()
	client := &recordingRunnerProcessClient{stream: stream}

	connection, err := mustRunnerProcessTransport(t, client).Start(startCtx, ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	cancelStart()
	if client.ctx == nil {
		t.Fatal("runner process context = nil")
	}
	if client.startCtx != startCtx {
		t.Fatalf("runner start context = %T, want original context", client.startCtx)
	}
	if value := client.startCtx.Value(key); value != "request-1" {
		t.Fatalf("runner start context value = %v, want request-1", value)
	}
	if err := client.ctx.Err(); err != nil {
		t.Fatalf("runner process context followed Start cancellation: %v", err)
	}
	if value := client.ctx.Value(key); value != "request-1" {
		t.Fatalf("runner process context value = %v, want request-1", value)
	}
	exitCode := 0
	sequence := int64(1)
	stream.frames <- RunnerProcessFrame{Seq: &sequence, ExitCode: &exitCode}
	if _, err := connection.Recv(); err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	select {
	case <-client.ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("runner process context remained live after natural exit")
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error after natural exit = %v, want canceled", client.ctx.Err())
	}
	if err := connection.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error after Close = %v, want canceled", client.ctx.Err())
	}
}

func TestRunnerProcessTransportDetachesSuccessfulStartFromCallerDeadline(t *testing.T) {
	t.Parallel()

	deadline := time.Now().Add(100 * time.Millisecond)
	startCtx, cancelStart := context.WithDeadline(context.Background(), deadline)
	defer cancelStart()
	stream := newBlockingExitRunnerProcessStream()
	client := &recordingRunnerProcessClient{stream: stream}
	client.onContexts = func(startCtx, lifetimeCtx context.Context) {
		observed, ok := startCtx.Deadline()
		if !ok || !observed.Equal(deadline) {
			t.Fatalf("StartProcess deadline = %v, %t; want %v, true", observed, ok, deadline)
		}
		if _, ok := lifetimeCtx.Deadline(); ok {
			t.Fatal("process lifetime context inherited caller deadline")
		}
	}

	connection, err := mustRunnerProcessTransport(t, client).Start(startCtx, ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if _, ok := client.ctx.Deadline(); ok {
		t.Fatal("runner process context retained caller deadline after successful start")
	}
	select {
	case <-startCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("caller deadline did not expire")
	}
	if err := client.ctx.Err(); err != nil {
		t.Fatalf("runner process context followed caller deadline: %v", err)
	}
	if err := connection.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error after Close = %v, want canceled", client.ctx.Err())
	}
}

func TestRunnerProcessConnectionSanitizesRunnerDiagnosticsAndForwardsLifecycle(t *testing.T) {
	t.Parallel()

	stdout := []byte("stdout")
	stderr := []byte("stderr")
	exitCode := 7
	closeErr := errors.New("runner close failed: CANARY_TOKEN=/srv/private/assignment.env")
	stream := &recordingRunnerProcessStream{
		frames: []RunnerProcessFrame{{
			Seq:      int64Pointer(1),
			Stdout:   stdout,
			Stderr:   stderr,
			ExitCode: &exitCode,
			Message:  "exited",
		}},
		closeErr: closeErr,
	}
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	graceful, ok := connection.(GracefulProcessConnection)
	if !ok {
		t.Fatalf("connection type %T does not implement GracefulProcessConnection", connection)
	}
	signaling, ok := connection.(SignalingProcessConnection)
	if !ok {
		t.Fatalf("connection type %T does not implement SignalingProcessConnection", connection)
	}

	input := []byte("input")
	if err := graceful.Send(input); err != nil {
		t.Fatalf("Send() error = %v", err)
	}
	if err := graceful.CloseInput(); err != nil {
		t.Fatalf("CloseInput() error = %v", err)
	}
	if err := signaling.Signal(RunnerProcessSignalInterrupt); err != nil {
		t.Fatalf("Signal() error = %v", err)
	}
	if err := graceful.Terminate(); err != nil {
		t.Fatalf("Terminate() error = %v", err)
	}
	if err := graceful.Kill(); err != nil {
		t.Fatalf("Kill() error = %v", err)
	}

	frame, err := graceful.Recv()
	if err != nil {
		t.Fatalf("Recv() error = %v", err)
	}
	stdout[0] = 'X'
	stderr[0] = 'Y'
	exitCode = 99
	if frame.Seq == nil || *frame.Seq != 1 || string(frame.Stdout) != "stdout" || len(frame.Stderr) != 0 || frame.ExitCode == nil || *frame.ExitCode != 7 || frame.Message != "" {
		t.Fatalf("Recv() frame = %#v", frame)
	}
	if !reflect.DeepEqual(stream.sent, [][]byte{input}) {
		t.Fatalf("runner stdin = %#v, want %#v", stream.sent, [][]byte{input})
	}
	if stream.closeInputCalls != 1 || stream.signalCalls != 1 || stream.terminateCalls != 1 || stream.killCalls != 1 {
		t.Fatalf("lifecycle calls = closeInput:%d signal:%d terminate:%d kill:%d", stream.closeInputCalls, stream.signalCalls, stream.terminateCalls, stream.killCalls)
	}

	if err := graceful.Close(); !errors.Is(err, closeErr) {
		t.Fatalf("first Close() error = %v, want %v", err, closeErr)
	} else if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("Close() leaked runner error: %q", err)
	}
	if err := graceful.Close(); !errors.Is(err, closeErr) {
		t.Fatalf("second Close() error = %v, want cached %v", err, closeErr)
	}
	if stream.closeCalls != 1 {
		t.Fatalf("runner close calls = %d, want 1", stream.closeCalls)
	}
}

func TestRunnerProcessConnectionSanitizesControlErrors(t *testing.T) {
	t.Parallel()

	canaryErr := errors.New("CANARY_TOKEN=/srv/private/runner.env")
	exitCode := 0
	stream := &recordingRunnerProcessStream{
		frames:        []RunnerProcessFrame{{Seq: int64Pointer(1), ExitCode: &exitCode}},
		sendErr:       canaryErr,
		closeInputErr: canaryErr,
		signalErr:     canaryErr,
		terminateErr:  canaryErr,
		killErr:       canaryErr,
	}
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	graceful := connection.(GracefulProcessConnection)
	signaling := connection.(SignalingProcessConnection)
	tests := []struct {
		name      string
		operation executionbackend.RunnerOperation
		call      func() error
	}{
		{name: "send", operation: executionbackend.RunnerOperationProcessSend, call: func() error { return graceful.Send([]byte("input")) }},
		{name: "input close", operation: executionbackend.RunnerOperationProcessInputClose, call: graceful.CloseInput},
		{name: "signal", operation: executionbackend.RunnerOperationProcessSignal, call: func() error { return signaling.Signal(RunnerProcessSignalInterrupt) }},
		{name: "terminate", operation: executionbackend.RunnerOperationProcessTerminate, call: graceful.Terminate},
		{name: "kill", operation: executionbackend.RunnerOperationProcessKill, call: graceful.Kill},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.call()
			if !errors.Is(err, canaryErr) || !errors.Is(err, executionbackend.ErrRunnerOperationFailed) {
				t.Fatalf("error = %v, want preserved cause and runner sentinel", err)
			}
			if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
				t.Fatalf("control error leaked runner detail: %q", err)
			}
			var boundary *executionbackend.RunnerBoundaryError
			if !errors.As(err, &boundary) || boundary.Operation() != test.operation {
				t.Fatalf("boundary = %#v, want %q", boundary, test.operation)
			}
		})
	}
	_ = connection.Close()
}

func TestRunnerProcessConnectionCopiesStdinAcrossRunnerBoundary(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name       string
		mutateSend bool
	}{
		{name: "runner mutation", mutateSend: true},
		{name: "runner retention"},
	} {
		t.Run(test.name, func(t *testing.T) {
			stream := &recordingRunnerProcessStream{mutateSend: test.mutateSend}
			connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
				context.Background(),
				ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			)
			if err != nil {
				t.Fatalf("Start() error = %v", err)
			}
			input := []byte("input")
			if err := connection.Send(input); err != nil {
				t.Fatalf("Send() error = %v", err)
			}
			if got := string(input); got != "input" {
				t.Fatalf("runner mutated caller input: %q", got)
			}
			input[0] = 'X'
			retained := stream.retainedInput()
			if test.mutateSend {
				if got := string(retained); got != "Ynput" {
					t.Fatalf("runner mutation did not target boundary clone: %q", got)
				}
			} else if got := string(retained); got != "input" {
				t.Fatalf("runner retained caller-owned input: %q", got)
			}
			_ = connection.Close()
		})
	}
}

func TestRunnerProcessConnectionSuppressesMalformedStdoutDiagnostics(t *testing.T) {
	t.Parallel()

	frames := make([]RunnerProcessFrame, acpClientStdoutProtocolErrorLimit)
	for index := range frames {
		frames[index] = RunnerProcessFrame{
			Seq:    int64Pointer(int64(index + 1)),
			Stdout: []byte("CANARY_TOKEN=/srv/private/assignment.env\n"),
		}
	}
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{
		stream: &recordingRunnerProcessStream{frames: frames},
	}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	client := newAppServerJSONRPCClient(connection)
	select {
	case <-client.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("ACP client did not stop after malformed runner protocol")
	}
	clientErr := client.Err()
	if clientErr == nil {
		t.Fatal("ACP client error = nil")
	}
	if strings.Contains(clientErr.Error(), "CANARY_TOKEN") || strings.Contains(clientErr.Error(), "/srv/private") {
		t.Fatalf("ACP client error leaked runner stdout: %q", clientErr)
	}
	diagnostics := client.Diagnostics()
	if diagnostics.StdoutTail != "" || diagnostics.StderrTail != "" {
		t.Fatalf("ACP diagnostics retained runner output: %#v", diagnostics)
	}
	_ = connection.Close()
}

func TestRunnerProcessTransportRejectsMissingStream(t *testing.T) {
	t.Parallel()

	_, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if !errors.Is(err, ErrRunnerProcessStreamRequired) {
		t.Fatalf("Start() error = %v, want %v", err, ErrRunnerProcessStreamRequired)
	}
}

func TestRunnerProcessTransportRejectsTypedNilStartStream(t *testing.T) {
	t.Parallel()

	var typedNil *recordingRunnerProcessStream
	client := &recordingRunnerProcessClient{stream: typedNil}
	connection, err := mustRunnerProcessTransport(t, client).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if connection != nil || !errors.Is(err, ErrRunnerProcessStreamRequired) {
		t.Fatalf("Start() = (%T, %v), want nil, %v", connection, err, ErrRunnerProcessStreamRequired)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error = %v, want canceled", client.ctx.Err())
	}
}

func TestRunnerProcessTransportRejectsInvalidStartProcessIDAndReapsLifetime(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name      string
		processID string
		want      error
	}{
		{name: "missing", want: executionbackend.ErrProcessIDRequired},
		{name: "too long", processID: strings.Repeat("x", 257), want: executionbackend.ErrProcessIDInvalid},
		{name: "invalid utf8", processID: string([]byte{0xff}), want: executionbackend.ErrProcessIDInvalid},
		{name: "control", processID: "process\nCANARY", want: executionbackend.ErrProcessIDInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			stream := &recordingRunnerProcessStream{}
			client := &recordingRunnerProcessClient{
				stream: stream, processID: test.processID, processIDSet: true,
			}
			connection, err := mustRunnerProcessTransport(t, client).Start(
				context.Background(),
				ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
			)
			if connection != nil || !errors.Is(err, test.want) {
				t.Fatalf("Start() = (%T, %v), want nil, %v", connection, err, test.want)
			}
			if !errors.Is(client.ctx.Err(), context.Canceled) {
				t.Fatalf("runner process context error = %v, want canceled", client.ctx.Err())
			}
			if calls := stream.snapshot().close; calls != 1 {
				t.Fatalf("stream close calls = %d, want 1", calls)
			}
		})
	}
}

func TestRunnerProcessTransportPreservesExactOpaqueProcessID(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{
		stream: &recordingRunnerProcessStream{}, processID: " opaque/process:1 ", processIDSet: true,
	}
	connection, err := mustRunnerProcessTransport(t, client).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", LaunchID: "launch-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	durable := connection.(DurableProcessConnection)
	if identity := durable.DurableProcessIdentity(); identity.ProcessID != " opaque/process:1 " {
		t.Fatalf("process id = %q", identity.ProcessID)
	}
	_ = connection.Close()
}

func TestRunnerProcessConnectionCancelsProcessLifetimeOnStreamFailure(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProcessClient{stream: &recordingRunnerProcessStream{}}
	connection, err := mustRunnerProcessTransport(t, client).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if _, err := connection.Recv(); !errors.Is(err, io.EOF) {
		t.Fatalf("Recv() error = %v, want EOF", err)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner process context error = %v, want canceled", client.ctx.Err())
	}
	if err := connection.Close(); !errors.Is(err, ErrRunnerProcessStreamLost) {
		t.Fatalf("Close() error = %v, want %v", err, ErrRunnerProcessStreamLost)
	}
	if client.stream.(*recordingRunnerProcessStream).terminateCalls != 0 ||
		client.stream.(*recordingRunnerProcessStream).killCalls != 0 {
		t.Fatal("Close() sent lifecycle signals after the runner stream was lost")
	}
}

func TestRunnerProcessConnectionObservesIdleExitWithoutCallerRecv(t *testing.T) {
	t.Parallel()

	stream := newBlockingExitRunnerProcessStream()
	connection, err := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{stream: stream}).Start(
		context.Background(),
		ProcessSpec{Provider: ProviderCodex, AgentSessionID: "agent-session-1", RoomID: "assignment-1", CWD: validRunnerProcessCWD, Command: []string{"agent"}},
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}

	closed := make(chan error, 1)
	go func() {
		closed <- connection.Close()
	}()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatalf("Close() error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Close() did not observe the runner exit frame while Recv was idle")
	}

	closeInputCalls, terminateCalls, killCalls, closeCalls := stream.snapshot()
	if closeInputCalls != 1 || terminateCalls != 0 || killCalls != 0 || closeCalls != 1 {
		t.Fatalf(
			"lifecycle calls = closeInput:%d terminate:%d kill:%d close:%d",
			closeInputCalls,
			terminateCalls,
			killCalls,
			closeCalls,
		)
	}
}

func mustRunnerProcessTransport(
	t testing.TB,
	client RunnerProcessClient,
) RunnerBackedProcessTransport {
	t.Helper()
	transport, err := NewRunnerProcessTransport(client, "assignment-1")
	if err != nil {
		t.Fatalf("NewRunnerProcessTransport() error = %v", err)
	}
	return transport
}

type runnerProcessClientFunc func(
	context.Context,
	context.Context,
	RunnerProcessStartRequest,
) (RunnerProcessStream, error)

func (f runnerProcessClientFunc) StartProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerProcessStartRequest,
) (RunnerProcessStartResult, error) {
	stream, err := f(startCtx, lifetimeCtx, request)
	return RunnerProcessStartResult{ProcessID: "process-1", Stream: stream}, err
}

func (runnerProcessClientFunc) AttachProcess(
	context.Context,
	context.Context,
	RunnerProcessAttachRequest,
) (RunnerProcessStream, error) {
	return nil, errors.New("unexpected process attach")
}

type recordingRunnerProcessClient struct {
	startCtx        context.Context
	ctx             context.Context
	stream          RunnerProcessStream
	processID       string
	processIDSet    bool
	startErr        error
	callCount       int
	request         RunnerProcessStartRequest
	onStart         func(RunnerProcessStartRequest)
	onContexts      func(context.Context, context.Context)
	attachStream    RunnerProcessStream
	attachErr       error
	attachCallCount int
	attachRequest   RunnerProcessAttachRequest
	attachCtx       context.Context
	onAttach        func(RunnerProcessAttachRequest)
}

func (c *recordingRunnerProcessClient) StartProcess(
	startCtx context.Context,
	lifetimeCtx context.Context,
	request RunnerProcessStartRequest,
) (RunnerProcessStartResult, error) {
	c.callCount++
	c.startCtx = startCtx
	c.ctx = lifetimeCtx
	if c.onContexts != nil {
		c.onContexts(startCtx, lifetimeCtx)
	}
	c.request = RunnerProcessStartRequest{
		ScopeID:          request.ScopeID,
		RuntimeSessionID: request.RuntimeSessionID,
		Purpose:          request.Purpose,
		Command: executionbackend.Command{
			Executable:       request.Command.Executable,
			Arguments:        append([]string(nil), request.Command.Arguments...),
			WorkingDirectory: request.Command.WorkingDirectory,
			Environment:      append([]string(nil), request.Command.Environment...),
		},
		Metadata:   request.Metadata,
		Attributes: request.Clone().Attributes,
	}
	if c.onStart != nil {
		c.onStart(request)
	}
	processID := c.processID
	if processID == "" && !c.processIDSet {
		processID = "process-1"
	}
	return RunnerProcessStartResult{ProcessID: processID, Stream: c.stream}, c.startErr
}

func (c *recordingRunnerProcessClient) AttachProcess(
	_ context.Context,
	lifetimeCtx context.Context,
	request RunnerProcessAttachRequest,
) (RunnerProcessStream, error) {
	c.attachCallCount++
	c.attachCtx = lifetimeCtx
	c.attachRequest = request.Clone()
	if c.onAttach != nil {
		c.onAttach(request)
	}
	return c.attachStream, c.attachErr
}

type recordingRunnerProcessStream struct {
	mu              sync.Mutex
	frames          []RunnerProcessFrame
	sent            [][]byte
	retainedSend    []byte
	mutateSend      bool
	closeInputCalls int
	signalCalls     int
	terminateCalls  int
	killCalls       int
	closeCalls      int
	closeErr        error
	sendErr         error
	closeInputErr   error
	signalErr       error
	terminateErr    error
	killErr         error
}

func (s *recordingRunnerProcessStream) Send(_ context.Context, data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, append([]byte(nil), data...))
	s.retainedSend = data
	if s.mutateSend && len(data) > 0 {
		data[0] = 'Y'
	}
	return s.sendErr
}

func (s *recordingRunnerProcessStream) retainedInput() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]byte(nil), s.retainedSend...)
}

func (s *recordingRunnerProcessStream) Recv() (RunnerProcessFrame, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.frames) == 0 {
		return RunnerProcessFrame{}, io.EOF
	}
	frame := s.frames[0]
	s.frames = s.frames[1:]
	return frame, nil
}

func (s *recordingRunnerProcessStream) CloseInput(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeInputCalls++
	return s.closeInputErr
}

func (s *recordingRunnerProcessStream) Signal(context.Context, RunnerProcessSignal) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.signalCalls++
	return s.signalErr
}

func (s *recordingRunnerProcessStream) Terminate(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.terminateCalls++
	return s.terminateErr
}

func (s *recordingRunnerProcessStream) Kill(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.killCalls++
	return s.killErr
}

func (s *recordingRunnerProcessStream) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closeCalls++
	return s.closeErr
}

type recordingRunnerProcessStreamCalls struct {
	closeInput int
	terminate  int
	kill       int
	close      int
}

func (s *recordingRunnerProcessStream) snapshot() recordingRunnerProcessStreamCalls {
	s.mu.Lock()
	defer s.mu.Unlock()
	return recordingRunnerProcessStreamCalls{
		closeInput: s.closeInputCalls,
		terminate:  s.terminateCalls,
		kill:       s.killCalls,
		close:      s.closeCalls,
	}
}

type blockingExitRunnerProcessStream struct {
	frames chan RunnerProcessFrame

	mu              sync.Mutex
	closeInputCalls int
	terminateCalls  int
	killCalls       int
	closeCalls      int
}

func newBlockingExitRunnerProcessStream() *blockingExitRunnerProcessStream {
	return &blockingExitRunnerProcessStream{
		frames: make(chan RunnerProcessFrame, 1),
	}
}

func (*blockingExitRunnerProcessStream) Send(context.Context, []byte) error {
	return nil
}

func (s *blockingExitRunnerProcessStream) Recv() (RunnerProcessFrame, error) {
	frame, ok := <-s.frames
	if !ok {
		return RunnerProcessFrame{}, io.EOF
	}
	return frame, nil
}

func (s *blockingExitRunnerProcessStream) CloseInput(context.Context) error {
	s.mu.Lock()
	s.closeInputCalls++
	s.mu.Unlock()
	exitCode := 0
	s.frames <- RunnerProcessFrame{Seq: int64Pointer(1), ExitCode: &exitCode}
	return nil
}

func int64Pointer(value int64) *int64 {
	return &value
}

func (*blockingExitRunnerProcessStream) Signal(context.Context, RunnerProcessSignal) error {
	return nil
}

func (s *blockingExitRunnerProcessStream) Terminate(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.terminateCalls++
	return nil
}

func (s *blockingExitRunnerProcessStream) Kill(context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.killCalls++
	return nil
}

func (s *blockingExitRunnerProcessStream) Close() error {
	s.mu.Lock()
	s.closeCalls++
	s.mu.Unlock()
	return nil
}

func (s *blockingExitRunnerProcessStream) snapshot() (int, int, int, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeInputCalls, s.terminateCalls, s.killCalls, s.closeCalls
}
