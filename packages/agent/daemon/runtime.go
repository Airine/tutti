package agentdaemon

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	agentruntime "github.com/tutti-os/tutti/packages/agent/daemon/runtime"
)

var ErrHostMetadataRequired = errors.New("agent daemon host metadata is required")
var ErrProcessTransportRequired = errors.New("agent daemon process transport is required")
var ErrResolverRequiredCustomAdapters = errors.New("resolver-required agent daemon does not allow custom adapters")
var ErrRunnerProcessTransportRequired = errors.New("resolver-required agent daemon process transport must be runner-backed")

var (
	ErrProviderCommandResolverRequired              = agentruntime.ErrProviderCommandResolverRequired
	ErrProviderCommandRequired                      = agentruntime.ErrProviderCommandRequired
	ErrRunnerProcessClientRequired                  = agentruntime.ErrRunnerProcessClientRequired
	ErrRunnerAssignmentIDRequired                   = agentruntime.ErrRunnerAssignmentIDRequired
	ErrRunnerAssignmentIDMismatch                   = agentruntime.ErrRunnerAssignmentIDMismatch
	ErrRunnerAgentSessionIDRequired                 = agentruntime.ErrRunnerAgentSessionIDRequired
	ErrRunnerProcessProviderRequired                = agentruntime.ErrRunnerProcessProviderRequired
	ErrRunnerLogicalRootRequired                    = agentruntime.ErrRunnerLogicalRootRequired
	ErrRunnerLogicalRootInvalid                     = agentruntime.ErrRunnerLogicalRootInvalid
	ErrRunnerProcessCommandRequired                 = agentruntime.ErrRunnerProcessCommandRequired
	ErrRunnerProcessCWDRequired                     = agentruntime.ErrRunnerProcessCWDRequired
	ErrRunnerProcessCWDInvalid                      = agentruntime.ErrRunnerProcessCWDInvalid
	ErrRunnerProcessPathEscapesRoot                 = agentruntime.ErrRunnerProcessPathEscapesRoot
	ErrRunnerProcessLaunchIDRequired                = agentruntime.ErrRunnerProcessLaunchIDRequired
	ErrRunnerProcessLaunchIDInvalid                 = agentruntime.ErrRunnerProcessLaunchIDInvalid
	ErrRunnerProcessLaunchIDGeneration              = agentruntime.ErrRunnerProcessLaunchIDGeneration
	ErrRunnerProcessStreamRequired                  = agentruntime.ErrRunnerProcessStreamRequired
	ErrRunnerProcessStreamLost                      = agentruntime.ErrRunnerProcessStreamLost
	ErrRunnerProcessOutputLimit                     = agentruntime.ErrRunnerProcessOutputLimit
	ErrRunnerProcessSequenceRequired                = agentruntime.ErrRunnerProcessSequenceRequired
	ErrRunnerProcessSequenceInvalid                 = agentruntime.ErrRunnerProcessSequenceInvalid
	ErrRunnerProcessSequenceRegression              = agentruntime.ErrRunnerProcessSequenceRegression
	ErrRunnerProcessRegistryRequired                = agentruntime.ErrRunnerProcessRegistryRequired
	ErrRunnerProcessRegistryPersistence             = agentruntime.ErrRunnerProcessRegistryPersistence
	ErrRunnerProcessReconciliationRegistryRequired  = agentruntime.ErrRunnerProcessReconciliationRegistryRequired
	ErrRunnerProcessReconciliationTransportRequired = agentruntime.ErrRunnerProcessReconciliationTransportRequired
	ErrRunnerProcessReconciliationRegistryFailed    = agentruntime.ErrRunnerProcessReconciliationRegistryFailed
	ErrRunnerProcessReconciliationUnresolved        = agentruntime.ErrRunnerProcessReconciliationUnresolved
	ErrRunnerProcessSettlementUnsupported           = agentruntime.ErrRunnerProcessSettlementUnsupported
	ErrRunnerProcessSettlementRecordInvalid         = agentruntime.ErrRunnerProcessSettlementRecordInvalid
	ErrRunnerProcessSettlementResultMismatch        = agentruntime.ErrRunnerProcessSettlementResultMismatch
	ErrControllerClosing                            = agentruntime.ErrControllerClosing
)

const (
	defaultLiveSessionReaperIdleAfter     = 30 * time.Minute
	defaultLiveSessionReaperSweepInterval = 5 * time.Minute

	// shutdownCloseAllLiveSessionsTimeout bounds how long Runtime.Close waits
	// for CloseAllLiveSessions to force-terminate every live provider
	// process. Each process close is already internally bounded (SIGTERM,
	// then SIGKILL after a short grace period; see localProcessConnection),
	// so this is a backstop against an unexpectedly large number of live
	// sessions, not the primary timeout mechanism.
	shutdownCloseAllLiveSessionsTimeout = 15 * time.Second
)

type ActivityReporter = agentruntime.ActivityReporter
type Adapter = agentruntime.Adapter
type ClientInfo = agentruntime.ClientInfo
type Controller = agentruntime.Controller
type HostMetadata = agentruntime.HostMetadata
type ProcessTransport = agentruntime.ProcessTransport
type AttachableProcessTransport = agentruntime.AttachableProcessTransport
type DurableProcessConnection = agentruntime.DurableProcessConnection
type DurableProcessIdentity = agentruntime.DurableProcessIdentity
type ProcessAttachSpec = agentruntime.ProcessAttachSpec
type RunnerBackedProcessTransport = agentruntime.RunnerBackedProcessTransport
type SignalingProcessConnection = agentruntime.SignalingProcessConnection
type ProviderCommand = agentruntime.ProviderCommand
type ProviderCommandResolver = agentruntime.ProviderCommandResolver
type ProviderCommandMode = agentruntime.ProviderCommandMode
type ProviderLaunchPrepareInput = agentruntime.ProviderLaunchPrepareInput
type ProviderLaunchPrepareResult = agentruntime.ProviderLaunchPrepareResult
type ProviderLaunchPreparer = agentruntime.ProviderLaunchPreparer
type ProviderLaunchPreparerAdapter = agentruntime.ProviderLaunchPreparerAdapter
type RunnerProcessClient = agentruntime.RunnerProcessClient
type RunnerProcessAttachRequest = agentruntime.RunnerProcessAttachRequest
type RunnerProcessFrame = agentruntime.RunnerProcessFrame
type RunnerProcessSignal = agentruntime.RunnerProcessSignal
type RunnerProcessStartRequest = agentruntime.RunnerProcessStartRequest
type RunnerProcessStartResult = agentruntime.RunnerProcessStartResult
type RunnerProcessStream = agentruntime.RunnerProcessStream
type RunnerProcessTransport = agentruntime.RunnerBackedProcessTransport
type RunnerProcessTransportBinding = agentruntime.RunnerProcessTransportBinding
type RunnerProcessTransportConfig = agentruntime.RunnerProcessTransportConfig
type RunnerProcessLifecycleRegistry = agentruntime.RunnerProcessLifecycleRegistry
type RunnerProcessReconciliationRegistry = agentruntime.RunnerProcessReconciliationRegistry
type RunnerProcessReconciliationConflictClassifier = agentruntime.RunnerProcessReconciliationConflictClassifier
type RunnerProcessRegistryState = agentruntime.RunnerProcessRegistryState
type RunnerProcessRegistryRecord = agentruntime.RunnerProcessRegistryRecord
type RunnerProcessReservation = agentruntime.RunnerProcessReservation
type RunnerProcessActivation = agentruntime.RunnerProcessActivation
type RunnerProcessCheckpoint = agentruntime.RunnerProcessCheckpoint
type RunnerProcessExit = agentruntime.RunnerProcessExit

const (
	ProviderCommandModeHostDefault      = agentruntime.ProviderCommandModeHostDefault
	ProviderCommandModeResolverRequired = agentruntime.ProviderCommandModeResolverRequired
)

const (
	RunnerProcessRegistryStateReserved = agentruntime.RunnerProcessRegistryStateReserved
	RunnerProcessRegistryStateActive   = agentruntime.RunnerProcessRegistryStateActive
)

const (
	RunnerProcessSignalInterrupt = agentruntime.RunnerProcessSignalInterrupt
	RunnerProcessSignalTerminate = agentruntime.RunnerProcessSignalTerminate
	RunnerProcessSignalKill      = agentruntime.RunnerProcessSignalKill
)

type Config struct {
	Reporter                ActivityReporter
	ProcessTransport        ProcessTransport
	HostMetadata            HostMetadata
	ProviderCommandResolver ProviderCommandResolver
	ProviderCommandMode     ProviderCommandMode
	ProviderLaunchPreparer  ProviderLaunchPreparer
	Adapters                []Adapter
	LiveSessionReaper       LiveSessionReaperConfig
}

type LiveSessionReaperConfig struct {
	Enabled       *bool
	IdleAfter     time.Duration
	SweepInterval time.Duration
}

type Runtime struct {
	controller *Controller
	cancel     context.CancelFunc
	done       chan struct{}
	closeOnce  sync.Once
}

func NewRuntime(config Config) (*Runtime, error) {
	restricted := config.ProviderCommandMode != ProviderCommandModeHostDefault
	if restricted {
		if len(config.Adapters) > 0 {
			return nil, ErrResolverRequiredCustomAdapters
		}
		if _, ok := config.ProcessTransport.(RunnerBackedProcessTransport); !ok {
			return nil, ErrRunnerProcessTransportRequired
		}
	}
	var controller *Controller
	if len(config.Adapters) > 0 {
		agentruntime.ApplyProviderLaunchPreparer(config.Adapters, config.ProviderLaunchPreparer)
		controller = agentruntime.NewController(config.Adapters, config.Reporter)
	} else {
		if !hasCompleteHostMetadata(config.HostMetadata) {
			return nil, ErrHostMetadataRequired
		}
		if config.ProcessTransport == nil {
			return nil, ErrProcessTransportRequired
		}
		controller = agentruntime.NewDefaultControllerWithOptions(
			config.Reporter,
			config.ProcessTransport,
			agentruntime.ControllerOptions{
				HostMetadata:            config.HostMetadata,
				ProviderCommandResolver: config.ProviderCommandResolver,
				ProviderCommandMode:     config.ProviderCommandMode,
				ProviderLaunchPreparer:  config.ProviderLaunchPreparer,
			},
		)
	}
	runtime := &Runtime{controller: controller}
	runtime.startLiveSessionReaper(config.LiveSessionReaper)
	return runtime, nil
}

func NewLocalProcessTransport() ProcessTransport {
	return agentruntime.NewLocalProcessTransport()
}

func NewRunnerProcessTransport(
	client RunnerProcessClient,
	assignmentID string,
) (RunnerProcessTransport, error) {
	return agentruntime.NewRunnerProcessTransport(client, assignmentID)
}

func NewRunnerProcessTransportWithConfig(
	client RunnerProcessClient,
	config RunnerProcessTransportConfig,
) (RunnerProcessTransport, error) {
	return agentruntime.NewRunnerProcessTransportWithConfig(client, config)
}

func RunnerProcessBinding(transport ProcessTransport) (RunnerProcessTransportBinding, bool) {
	return agentruntime.RunnerProcessBinding(transport)
}

func BindRunnerProcessRegistry(
	transport RunnerBackedProcessTransport,
	registry RunnerProcessLifecycleRegistry,
) (RunnerBackedProcessTransport, error) {
	return agentruntime.BindRunnerProcessRegistry(transport, registry)
}

func SettleRunnerProcess(
	ctx context.Context,
	transport RunnerBackedProcessTransport,
	record RunnerProcessRegistryRecord,
) error {
	return agentruntime.SettleRunnerProcess(ctx, transport, record)
}

func ReconcileRunnerProcesses(
	ctx context.Context,
	registry RunnerProcessReconciliationRegistry,
	transport RunnerBackedProcessTransport,
	assignmentID string,
) error {
	return agentruntime.ReconcileRunnerProcesses(ctx, registry, transport, assignmentID)
}

func MustRuntime(config Config) *Runtime {
	runtime, err := NewRuntime(config)
	if err != nil {
		panic(err)
	}
	return runtime
}

func (r *Runtime) Controller() *Controller {
	if r == nil {
		return nil
	}
	return r.controller
}

func (r *Runtime) Close() {
	if r == nil {
		return
	}
	r.closeOnce.Do(func() {
		r.closeAllLiveSessions()
		if r.cancel != nil {
			r.cancel()
		}
		if r.done != nil {
			<-r.done
		}
	})
}

// closeAllLiveSessions force-terminates every live provider process (Codex
// app-server, Claude Code SDK sidecar, other ACP subprocess adapters) before
// the daemon process exits. A spawned subprocess is not killed automatically
// just because tuttid exits — it is reparented to init and keeps running —
// so without this step, every daemon shutdown (or a desktop-parent-monitor
// triggered shutdown after the host app disappears) would orphan any
// in-flight provider processes, leaving them running unmanaged against the
// session's working directory indefinitely.
func (r *Runtime) closeAllLiveSessions() {
	if r == nil || r.controller == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), shutdownCloseAllLiveSessionsTimeout)
	defer cancel()
	result := r.controller.CloseAllLiveSessions(ctx)
	if result.Scanned == 0 {
		return
	}
	slog.Info("agent live session shutdown close completed",
		"event", "agent_session.shutdown_close.completed",
		"scanned", result.Scanned,
		"closed", result.Closed,
		"failed", result.Failed,
	)
}

func (r *Runtime) startLiveSessionReaper(config LiveSessionReaperConfig) {
	if r == nil || r.controller == nil || !liveSessionReaperEnabled(config) {
		return
	}
	idleAfter := config.IdleAfter
	if idleAfter <= 0 {
		idleAfter = defaultLiveSessionReaperIdleAfter
	}
	sweepInterval := config.SweepInterval
	if sweepInterval <= 0 {
		sweepInterval = defaultLiveSessionReaperSweepInterval
	}
	ctx, cancel := context.WithCancel(context.Background())
	r.cancel = cancel
	r.done = make(chan struct{})
	go func() {
		defer close(r.done)
		ticker := time.NewTicker(sweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				result := r.controller.ReleaseIdleLiveSessions(ctx, agentruntime.ReleaseIdleLiveSessionsInput{
					IdleAfter: idleAfter,
					Now:       time.Now(),
				})
				if result.Scanned == 0 {
					continue
				}
				slog.Info("agent live session reaper sweep completed",
					"event", "agent_session.live_reaper.sweep_completed",
					"scanned", result.Scanned,
					"released", result.Released,
					"skipped_fresh", result.SkippedFresh,
					"skipped_active_turn", result.SkippedActiveTurn,
					"skipped_unsupported", result.SkippedUnsupported,
					"skipped_not_live", result.SkippedNotLive,
					"skipped_busy", result.SkippedBusy,
					"failed", result.Failed,
				)
			}
		}
	}()
}

func liveSessionReaperEnabled(config LiveSessionReaperConfig) bool {
	if config.Enabled == nil {
		return true
	}
	return *config.Enabled
}

func hasCompleteHostMetadata(host HostMetadata) bool {
	return strings.TrimSpace(host.ClientInfo.Name) != "" &&
		strings.TrimSpace(host.ClientInfo.Title) != "" &&
		strings.TrimSpace(host.ClientInfo.Version) != "" &&
		strings.TrimSpace(host.WorkspaceEnvName) != "" &&
		strings.TrimSpace(host.OpenClawSessionKeyPrefix) != ""
}
