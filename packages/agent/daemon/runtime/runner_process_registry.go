package agentruntime

import (
	"context"
	"errors"
	"time"
)

var (
	ErrRunnerProcessRegistryRequired    = errors.New("runner process lifecycle registry is required")
	ErrRunnerProcessRegistryPersistence = errors.New("runner process lifecycle persistence failed")
)

type RunnerProcessRegistryState string

const (
	RunnerProcessRegistryStateReserved RunnerProcessRegistryState = "reserved"
	RunnerProcessRegistryStateActive   RunnerProcessRegistryState = "active"
)

// RunnerProcessRegistryRecord is private daemon recovery state. It must never
// be projected into Agent sessions, activity events, HTTP responses, logs, or
// crash metadata. In particular, it deliberately excludes command, env, cwd,
// prompt, output, and raw runner errors.
type RunnerProcessRegistryRecord struct {
	AssignmentID   string                     `json:"-"`
	AgentSessionID string                     `json:"-"`
	Provider       string                     `json:"-"`
	LaunchID       string                     `json:"-"`
	ProcessID      string                     `json:"-"`
	State          RunnerProcessRegistryState `json:"-"`
	LastSeq        int64                      `json:"-"`
	CreatedAt      time.Time                  `json:"-"`
	UpdatedAt      time.Time                  `json:"-"`
}

type RunnerProcessReservation struct {
	AssignmentID   string    `json:"-"`
	AgentSessionID string    `json:"-"`
	Provider       string    `json:"-"`
	LaunchID       string    `json:"-"`
	CreatedAt      time.Time `json:"-"`
}

type RunnerProcessActivation struct {
	AssignmentID   string    `json:"-"`
	AgentSessionID string    `json:"-"`
	Provider       string    `json:"-"`
	LaunchID       string    `json:"-"`
	ProcessID      string    `json:"-"`
	ActivatedAt    time.Time `json:"-"`
}

type RunnerProcessCheckpoint struct {
	AssignmentID    string    `json:"-"`
	LaunchID        string    `json:"-"`
	ProcessID       string    `json:"-"`
	ExpectedLastSeq int64     `json:"-"`
	LastSeq         int64     `json:"-"`
	UpdatedAt       time.Time `json:"-"`
}

type RunnerProcessExit struct {
	AssignmentID    string    `json:"-"`
	LaunchID        string    `json:"-"`
	ProcessID       string    `json:"-"`
	ExpectedLastSeq int64     `json:"-"`
	LastSeq         int64     `json:"-"`
	ExitedAt        time.Time `json:"-"`
}

const redactedRunnerProcessLifecycle = "runner-process-lifecycle{redacted}"

// String and GoString deliberately suppress every lifecycle identity. These
// records are trusted recovery state and must not leak launch/process IDs when
// future diagnostics accidentally pass a value to fmt, slog, or a test failure.
func (RunnerProcessRegistryRecord) String() string   { return redactedRunnerProcessLifecycle }
func (RunnerProcessRegistryRecord) GoString() string { return redactedRunnerProcessLifecycle }
func (RunnerProcessReservation) String() string      { return redactedRunnerProcessLifecycle }
func (RunnerProcessReservation) GoString() string    { return redactedRunnerProcessLifecycle }
func (RunnerProcessActivation) String() string       { return redactedRunnerProcessLifecycle }
func (RunnerProcessActivation) GoString() string     { return redactedRunnerProcessLifecycle }
func (RunnerProcessCheckpoint) String() string       { return redactedRunnerProcessLifecycle }
func (RunnerProcessCheckpoint) GoString() string     { return redactedRunnerProcessLifecycle }
func (RunnerProcessExit) String() string             { return redactedRunnerProcessLifecycle }
func (RunnerProcessExit) GoString() string           { return redactedRunnerProcessLifecycle }

// RunnerProcessLifecycleRegistry journals the runner process identity before
// the process or its frames become visible to a provider adapter. Implementors
// must use exact tuple/CAS matching and must not include raw storage errors in
// values returned across the runner boundary. Reserve must be idempotent for a
// matching assignment/session/provider/launch tuple; CreatedAt records the
// first reservation and is not part of that identity.
type RunnerProcessLifecycleRegistry interface {
	ReserveRunnerProcess(context.Context, RunnerProcessReservation) error
	ActivateRunnerProcess(context.Context, RunnerProcessActivation) error
	CheckpointRunnerProcess(context.Context, RunnerProcessCheckpoint) error
	ExitRunnerProcess(context.Context, RunnerProcessExit) error
}

// BindRunnerProcessRegistry returns a registry-bound clone of the trusted
// assignment runner transport. The package-private runner marker prevents an
// arbitrary host transport from acquiring fixed-assignment authority.
func BindRunnerProcessRegistry(
	transport RunnerBackedProcessTransport,
	registry RunnerProcessLifecycleRegistry,
) (RunnerBackedProcessTransport, error) {
	bound, ok := transport.(*runnerProcessTransport)
	if !ok || bound == nil || isNilRunnerProcessClient(bound.client) {
		return nil, ErrRunnerProcessClientRequired
	}
	if isNilRunnerProcessDependency(registry) {
		return nil, ErrRunnerProcessRegistryRequired
	}
	cloned := *bound
	cloned.registry = registry
	return &cloned, nil
}

func (t *runnerProcessTransport) registryTime() time.Time {
	if t != nil && t.now != nil {
		return t.now().UTC()
	}
	return time.Now().UTC()
}

func (t *runnerProcessTransport) reserveRunnerProcess(
	ctx context.Context,
	reservation RunnerProcessReservation,
) error {
	if t == nil || isNilRunnerProcessDependency(t.registry) {
		return nil
	}
	registryCtx, cancel := context.WithTimeout(ctx, runnerProcessRegistryTimeout)
	defer cancel()
	if err := t.registry.ReserveRunnerProcess(registryCtx, reservation); err != nil {
		return ErrRunnerProcessRegistryPersistence
	}
	return nil
}

func (t *runnerProcessTransport) activateRunnerProcess(
	ctx context.Context,
	activation RunnerProcessActivation,
) error {
	if t == nil || isNilRunnerProcessDependency(t.registry) {
		return nil
	}
	registryCtx, cancel := context.WithTimeout(ctx, runnerProcessRegistryTimeout)
	defer cancel()
	if err := t.registry.ActivateRunnerProcess(registryCtx, activation); err != nil {
		return ErrRunnerProcessRegistryPersistence
	}
	return nil
}
