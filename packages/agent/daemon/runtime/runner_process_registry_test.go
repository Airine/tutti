package agentruntime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBindRunnerProcessRegistryRequiresTrustedDependencies(t *testing.T) {
	t.Parallel()

	transport := mustRunnerProcessTransport(t, &recordingRunnerProcessClient{
		stream: newBlockingExitRunnerProcessStream(),
	})
	registry := &recordingRunnerProcessRegistry{}
	bound, err := BindRunnerProcessRegistry(transport, registry)
	if err != nil {
		t.Fatalf("BindRunnerProcessRegistry() error = %v", err)
	}
	if binding, ok := RunnerProcessBinding(bound); !ok || binding != (RunnerProcessTransportBinding{
		AssignmentID: "assignment-1",
		LogicalRoot:  validRunnerProcessCWD,
	}) {
		t.Fatalf("RunnerProcessBinding() = %#v, %v", binding, ok)
	}
	if _, err := BindRunnerProcessRegistry(transport, nil); !errors.Is(err, ErrRunnerProcessRegistryRequired) {
		t.Fatalf("BindRunnerProcessRegistry(nil registry) error = %v", err)
	}
	if _, err := BindRunnerProcessRegistry(nil, registry); !errors.Is(err, ErrRunnerProcessClientRequired) {
		t.Fatalf("BindRunnerProcessRegistry(nil transport) error = %v", err)
	}
}

func TestRunnerProcessRegistryRecordIsNotJSONProjectable(t *testing.T) {
	t.Parallel()

	encoded, err := json.Marshal(RunnerProcessRegistryRecord{
		AssignmentID:   "assignment-1",
		AgentSessionID: "agent-session-1",
		Provider:       ProviderCodex,
		LaunchID:       "launch-1",
		ProcessID:      " opaque/process:42 ",
		State:          RunnerProcessRegistryStateActive,
		LastSeq:        42,
		CreatedAt:      time.Now(),
		UpdatedAt:      time.Now(),
	})
	if err != nil || string(encoded) != "{}" {
		t.Fatalf("json.Marshal(registry record) = %q, %v; want {}", encoded, err)
	}
}

func TestRunnerProcessLifecycleFormattingIsAlwaysRedacted(t *testing.T) {
	t.Parallel()

	canaryLaunchID := "launch-CANARY_PRIVATE"
	canaryProcessID := "process-CANARY_PRIVATE"
	values := []any{
		RunnerProcessRegistryRecord{LaunchID: canaryLaunchID, ProcessID: canaryProcessID},
		RunnerProcessReservation{LaunchID: canaryLaunchID},
		RunnerProcessActivation{LaunchID: canaryLaunchID, ProcessID: canaryProcessID},
		RunnerProcessCheckpoint{LaunchID: canaryLaunchID, ProcessID: canaryProcessID},
		RunnerProcessExit{LaunchID: canaryLaunchID, ProcessID: canaryProcessID},
	}
	for _, value := range values {
		encoded, err := json.Marshal(value)
		if err != nil || string(encoded) != "{}" {
			t.Fatalf("lifecycle JSON = %q, %v", encoded, err)
		}
		for _, formatted := range []string{
			fmt.Sprintf("%v", value),
			fmt.Sprintf("%+v", value),
			fmt.Sprintf("%#v", value),
		} {
			if formatted != redactedRunnerProcessLifecycle ||
				strings.Contains(formatted, "CANARY") {
				t.Fatalf("lifecycle formatting = %q", formatted)
			}
		}
	}
}

func TestRunnerProcessRegistryReservesBeforeStartAndActivatesBeforeExposure(t *testing.T) {
	t.Parallel()

	events := &synchronizedStringList{}
	activateEntered := make(chan struct{})
	releaseActivate := make(chan struct{})
	registry := &recordingRunnerProcessRegistry{
		reserveFn: func(context.Context, RunnerProcessReservation) error {
			events.append("reserve")
			return nil
		},
		activateFn: func(ctx context.Context, _ RunnerProcessActivation) error {
			events.append("activate")
			close(activateEntered)
			select {
			case <-releaseActivate:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	}
	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{
		stream:    stream,
		processID: " opaque/process:42 ",
		onStart: func(RunnerProcessStartRequest) {
			events.append("runner_start")
		},
	}
	transport := mustRegistryBoundRunnerProcessTransport(t, client, registry)
	type startResult struct {
		connection ProcessConnection
		err        error
	}
	started := make(chan startResult, 1)
	go func() {
		connection, err := transport.Start(context.Background(), registryProcessSpec())
		started <- startResult{connection: connection, err: err}
	}()

	select {
	case <-activateEntered:
	case <-time.After(time.Second):
		t.Fatal("activation did not begin")
	}
	select {
	case result := <-started:
		t.Fatalf("Start() exposed connection before activation: %#v", result)
	default:
	}
	if got := events.snapshot(); !reflect.DeepEqual(got, []string{"reserve", "runner_start", "activate"}) {
		t.Fatalf("lifecycle events = %#v", got)
	}

	close(releaseActivate)
	result := <-started
	if result.err != nil || result.connection == nil {
		t.Fatalf("Start() = %T, %v", result.connection, result.err)
	}
	activation := registry.snapshotActivations()[0]
	if activation.ProcessID != " opaque/process:42 " {
		t.Fatalf("activation process id = %q", activation.ProcessID)
	}
	_ = result.connection.Close()
}

func TestRunnerProcessRegistryCheckpointsBeforeDeliveryAndExitsWithoutConsumer(t *testing.T) {
	t.Parallel()

	checkpointEntered := make(chan struct{})
	releaseCheckpoint := make(chan struct{})
	exitObserved := make(chan struct{})
	registry := &recordingRunnerProcessRegistry{
		checkpointFn: func(ctx context.Context, _ RunnerProcessCheckpoint) error {
			close(checkpointEntered)
			select {
			case <-releaseCheckpoint:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		exitFn: func(context.Context, RunnerProcessExit) error {
			close(exitObserved)
			return nil
		},
	}
	exitCode := 0
	stream := &recordingRunnerProcessStream{frames: []RunnerProcessFrame{
		{Seq: int64Pointer(1), Stdout: []byte("protocol")},
		{Seq: int64Pointer(2), ExitCode: &exitCode},
	}}
	connection, err := mustRegistryBoundRunnerProcessTransport(
		t,
		&recordingRunnerProcessClient{stream: stream},
		registry,
	).Start(context.Background(), registryProcessSpec())
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	select {
	case <-checkpointEntered:
	case <-time.After(time.Second):
		t.Fatal("checkpoint did not begin")
	}
	received := make(chan ProcessFrame, 1)
	go func() {
		frame, _ := connection.Recv()
		received <- frame
	}()
	select {
	case frame := <-received:
		t.Fatalf("frame became visible before checkpoint: %#v", frame)
	case <-time.After(25 * time.Millisecond):
	}

	close(releaseCheckpoint)
	select {
	case frame := <-received:
		if frame.Seq == nil || *frame.Seq != 1 || string(frame.Stdout) != "protocol" {
			t.Fatalf("Recv() frame = %#v", frame)
		}
	case <-time.After(time.Second):
		t.Fatal("checkpointed frame was not delivered")
	}
	select {
	case <-exitObserved:
	case <-time.After(time.Second):
		t.Fatal("exit was not persisted without a second Recv call")
	}
	checkpoints := registry.snapshotCheckpoints()
	exits := registry.snapshotExits()
	if len(checkpoints) != 1 || checkpoints[0].ExpectedLastSeq != 0 || checkpoints[0].LastSeq != 1 {
		t.Fatalf("checkpoints = %#v", checkpoints)
	}
	if len(exits) != 1 || exits[0].ExpectedLastSeq != 1 || exits[0].LastSeq != 2 {
		t.Fatalf("exits = %#v", exits)
	}
	_ = connection.Close()
}

func TestRunnerProcessRegistryActivationFailureKeepsReservationAndReapsProcess(t *testing.T) {
	t.Parallel()

	canary := errors.New("sqlite failed: CANARY_LONG_TERM_TOKEN=/srv/private")
	registry := &recordingRunnerProcessRegistry{
		activateFn: func(context.Context, RunnerProcessActivation) error {
			return canary
		},
	}
	stream := newBlockingExitRunnerProcessStream()
	client := &recordingRunnerProcessClient{stream: stream}
	connection, err := mustRegistryBoundRunnerProcessTransport(t, client, registry).Start(
		context.Background(),
		registryProcessSpec(),
	)
	if connection != nil || !errors.Is(err, ErrRunnerProcessRegistryPersistence) {
		t.Fatalf("Start() = %T, %v", connection, err)
	}
	if errors.Is(err, canary) || strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("activation error leaked persistence detail: %v", err)
	}
	if got := len(registry.snapshotReservations()); got != 1 {
		t.Fatalf("reservations = %d, want 1", got)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner lifetime context error = %v", client.ctx.Err())
	}
	_, _, _, closeCalls := stream.snapshot()
	if closeCalls != 1 {
		t.Fatalf("stream close calls = %d, want 1", closeCalls)
	}
}

func TestRunnerProcessRegistryReservationFailurePreventsRunnerStart(t *testing.T) {
	t.Parallel()

	canary := errors.New("reserve failed: CANARY_LONG_TERM_TOKEN")
	registry := &recordingRunnerProcessRegistry{
		reserveFn: func(context.Context, RunnerProcessReservation) error {
			return canary
		},
	}
	client := &recordingRunnerProcessClient{stream: newBlockingExitRunnerProcessStream()}
	connection, err := mustRegistryBoundRunnerProcessTransport(t, client, registry).Start(
		context.Background(),
		registryProcessSpec(),
	)
	if connection != nil || !errors.Is(err, ErrRunnerProcessRegistryPersistence) {
		t.Fatalf("Start() = %T, %v", connection, err)
	}
	if client.callCount != 0 {
		t.Fatalf("runner start calls = %d, want 0", client.callCount)
	}
	if errors.Is(err, canary) || strings.Contains(err.Error(), "CANARY") {
		t.Fatalf("reservation error leaked persistence detail: %v", err)
	}
}

func TestRunnerProcessRegistryKeepsReservationAfterAmbiguousStartFailure(t *testing.T) {
	t.Parallel()

	registry := &recordingRunnerProcessRegistry{}
	stream := &recordingRunnerProcessStream{}
	client := &recordingRunnerProcessClient{
		stream:   stream,
		startErr: errors.New("runner start failed"),
	}
	connection, err := mustRegistryBoundRunnerProcessTransport(t, client, registry).Start(
		context.Background(),
		registryProcessSpec(),
	)
	if connection != nil || err == nil {
		t.Fatalf("Start() = %T, %v", connection, err)
	}
	if got := len(registry.snapshotReservations()); got != 1 {
		t.Fatalf("reservations = %d, want 1", got)
	}
	if got := len(registry.snapshotActivations()); got != 0 {
		t.Fatalf("activations = %d, want 0", got)
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner lifetime context error = %v", client.ctx.Err())
	}
	closeCalls := stream.snapshot().close
	if closeCalls != 1 {
		t.Fatalf("stream close calls = %d, want 1", closeCalls)
	}
}

func TestRunnerProcessRegistryKeepsReservationAfterMalformedStartResult(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		client     *recordingRunnerProcessClient
		wantClosed int
	}{
		{
			name:   "missing stream",
			client: &recordingRunnerProcessClient{},
		},
		{
			name: "invalid process id",
			client: &recordingRunnerProcessClient{
				stream:       &recordingRunnerProcessStream{},
				processID:    "process\x00id",
				processIDSet: true,
			},
			wantClosed: 1,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			registry := &recordingRunnerProcessRegistry{}
			connection, err := mustRegistryBoundRunnerProcessTransport(t, test.client, registry).Start(
				context.Background(),
				registryProcessSpec(),
			)
			if connection != nil || err == nil {
				t.Fatalf("Start() = %T, %v", connection, err)
			}
			if got := len(registry.snapshotReservations()); got != 1 {
				t.Fatalf("reservations = %d, want 1", got)
			}
			if got := len(registry.snapshotActivations()); got != 0 {
				t.Fatalf("activations = %d, want 0", got)
			}
			if !errors.Is(test.client.ctx.Err(), context.Canceled) {
				t.Fatalf("runner lifetime context error = %v", test.client.ctx.Err())
			}
			if stream, ok := test.client.stream.(*recordingRunnerProcessStream); ok {
				if got := stream.snapshot().close; got != test.wantClosed {
					t.Fatalf("stream close calls = %d, want %d", got, test.wantClosed)
				}
			}
		})
	}
}

func TestRunnerProcessRegistryCheckpointFailureIsStableAndDoesNotDeliverFrame(t *testing.T) {
	t.Parallel()

	canary := errors.New("db checkpoint failed: CANARY_TOKEN=/srv/private")
	registry := &recordingRunnerProcessRegistry{
		checkpointFn: func(context.Context, RunnerProcessCheckpoint) error {
			return canary
		},
	}
	stream := &recordingRunnerProcessStream{frames: []RunnerProcessFrame{{
		Seq: int64Pointer(1), Stdout: []byte("must-not-be-delivered"),
	}}}
	client := &recordingRunnerProcessClient{stream: stream}
	connection, err := mustRegistryBoundRunnerProcessTransport(t, client, registry).Start(
		context.Background(),
		registryProcessSpec(),
	)
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	recvResult := make(chan error, 1)
	go func() {
		frame, recvErr := connection.Recv()
		if len(frame.Stdout) != 0 {
			recvResult <- errors.New("uncheckpointed frame was delivered")
			return
		}
		recvResult <- recvErr
	}()
	select {
	case recvErr := <-recvResult:
		if !errors.Is(recvErr, ErrRunnerProcessRegistryPersistence) {
			t.Fatalf("Recv() error = %v", recvErr)
		}
		if errors.Is(recvErr, canary) || strings.Contains(recvErr.Error(), "CANARY") {
			t.Fatalf("Recv() leaked persistence detail: %v", recvErr)
		}
	case <-time.After(time.Second):
		t.Fatal("Recv() deadlocked after registry failure")
	}
	if !errors.Is(client.ctx.Err(), context.Canceled) {
		t.Fatalf("runner lifetime context error = %v", client.ctx.Err())
	}
	_ = connection.Close()
}

func registryProcessSpec() ProcessSpec {
	return ProcessSpec{
		Provider:       ProviderCodex,
		AgentSessionID: "agent-session-1",
		LaunchID:       "launch-1",
		RoomID:         "assignment-1",
		CWD:            validRunnerProcessCWD,
		Command:        []string{"agent"},
	}
}

func mustRegistryBoundRunnerProcessTransport(
	t *testing.T,
	client RunnerProcessClient,
	registry RunnerProcessLifecycleRegistry,
) RunnerBackedProcessTransport {
	t.Helper()
	transport := mustRunnerProcessTransport(t, client)
	bound, err := BindRunnerProcessRegistry(transport, registry)
	if err != nil {
		t.Fatalf("BindRunnerProcessRegistry() error = %v", err)
	}
	return bound
}

type recordingRunnerProcessRegistry struct {
	mu sync.Mutex

	reservations []RunnerProcessReservation
	activations  []RunnerProcessActivation
	checkpoints  []RunnerProcessCheckpoint
	exits        []RunnerProcessExit

	reserveFn    func(context.Context, RunnerProcessReservation) error
	activateFn   func(context.Context, RunnerProcessActivation) error
	checkpointFn func(context.Context, RunnerProcessCheckpoint) error
	exitFn       func(context.Context, RunnerProcessExit) error
}

func (r *recordingRunnerProcessRegistry) ReserveRunnerProcess(
	ctx context.Context,
	input RunnerProcessReservation,
) error {
	r.mu.Lock()
	r.reservations = append(r.reservations, input)
	fn := r.reserveFn
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return nil
}

func (r *recordingRunnerProcessRegistry) ActivateRunnerProcess(
	ctx context.Context,
	input RunnerProcessActivation,
) error {
	r.mu.Lock()
	r.activations = append(r.activations, input)
	fn := r.activateFn
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return nil
}

func (r *recordingRunnerProcessRegistry) CheckpointRunnerProcess(
	ctx context.Context,
	input RunnerProcessCheckpoint,
) error {
	r.mu.Lock()
	r.checkpoints = append(r.checkpoints, input)
	fn := r.checkpointFn
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return nil
}

func (r *recordingRunnerProcessRegistry) ExitRunnerProcess(
	ctx context.Context,
	input RunnerProcessExit,
) error {
	r.mu.Lock()
	r.exits = append(r.exits, input)
	fn := r.exitFn
	r.mu.Unlock()
	if fn != nil {
		return fn(ctx, input)
	}
	return nil
}

func (r *recordingRunnerProcessRegistry) snapshotReservations() []RunnerProcessReservation {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]RunnerProcessReservation(nil), r.reservations...)
}

func (r *recordingRunnerProcessRegistry) snapshotActivations() []RunnerProcessActivation {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]RunnerProcessActivation(nil), r.activations...)
}

func (r *recordingRunnerProcessRegistry) snapshotCheckpoints() []RunnerProcessCheckpoint {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]RunnerProcessCheckpoint(nil), r.checkpoints...)
}

func (r *recordingRunnerProcessRegistry) snapshotExits() []RunnerProcessExit {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]RunnerProcessExit(nil), r.exits...)
}

type synchronizedStringList struct {
	mu     sync.Mutex
	values []string
}

func (l *synchronizedStringList) append(value string) {
	l.mu.Lock()
	l.values = append(l.values, value)
	l.mu.Unlock()
}

func (l *synchronizedStringList) snapshot() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.values...)
}
