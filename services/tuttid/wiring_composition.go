package main

import (
	"context"
	"errors"
	"reflect"
	"strings"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentstatusservice "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

var (
	errDaemonProcessTransportRequired     = errors.New("daemon process transport is required")
	errDaemonGitBackendRequired           = errors.New("daemon git execution backend is required")
	errDaemonTerminalBackendRequired      = errors.New("daemon terminal execution backend is required")
	errDaemonFileServiceRequired          = errors.New("daemon file service is required")
	errDaemonProviderCatalogRequired      = errors.New("daemon fixed provider runtime catalog is required")
	errDaemonProviderModelCatalogRequired = errors.New("daemon fixed assignment runner provider model catalog is required")
	errDaemonProviderModelCatalogBinding  = errors.New("daemon fixed assignment runner provider model catalog binding does not match workspace")
	errDaemonProviderProbeRequired        = errors.New("daemon fixed assignment runner provider probe is required")
	errDaemonProviderProbeBinding         = errors.New("daemon fixed assignment runner provider probe binding does not match workspace")
	errDaemonSessionCWDResolverRequired   = errors.New("daemon fixed assignment session CWD resolver is required")
	errDaemonWorkspaceNameRequired        = errors.New("daemon fixed assignment workspace name is required")
	errDaemonRuntimeModeInvalid           = errors.New("daemon runtime mode is invalid")
	errDaemonRunnerProcessRequired        = errors.New("daemon fixed assignment process transport must be runner-backed")
	errDaemonRunnerProcessBinding         = errors.New("daemon fixed assignment process transport binding does not match workspace")
	errDaemonAgentProcessStoreRequired    = errors.New("daemon fixed assignment agent process registry store is required")
	errDaemonAgentProcessStoreFailed      = errors.New("daemon fixed assignment agent process registry is unavailable")
	errDaemonAgentProcessReconciliation   = errors.New("daemon fixed assignment has unresolved agent runner process state")
	errDaemonRunnerGitRequired            = errors.New("daemon fixed assignment git backend must be runner-backed")
	errDaemonRunnerGitBinding             = errors.New("daemon fixed assignment git backend binding does not match workspace")
	errDaemonRunnerTerminalRequired       = errors.New("daemon fixed assignment terminal backend must be runner-backed")
	errDaemonRunnerTerminalBinding        = errors.New("daemon fixed assignment terminal backend binding does not match workspace")
	errDaemonFixedFileServiceRequired     = errors.New("daemon fixed assignment file service policy is required")
	errDaemonFixedFileAdapterRequired     = errors.New("daemon fixed assignment file adapter must be kernel-confined")
	errDaemonFixedWorkspaceBinding        = errors.New("daemon fixed assignment workspace binding does not match composition")
	errDaemonFixedCWDResolverRequired     = errors.New("daemon fixed assignment CWD resolver policy is required")
)

type daemonRuntimeMode string

const (
	daemonRuntimeModeLocal           daemonRuntimeMode = "local"
	daemonRuntimeModeFixedAssignment daemonRuntimeMode = "fixed-assignment"
)

// daemonComposition is the fail-closed composition seam used by alternate
// editions. Local construction supplies every Local backend explicitly;
// enterprise construction must supply runner-backed process, Git, and PTY
// implementations together with the validated fixed-assignment file service.
type daemonComposition struct {
	runtimeMode           daemonRuntimeMode
	processTransport      agentdaemon.ProcessTransport
	gitBackend            agentservice.GitExecutionBackend
	terminalBackend       workspaceservice.TerminalExecutionBackend
	fileService           workspaceservice.FileService
	providerCatalog       *agentservice.FixedProviderRuntimeCatalog
	providerModelCatalog  *agentservice.RunnerProviderModelCatalog
	providerProbe         agentstatusservice.RunnerProviderProbe
	sessionCWDResolver    agentservice.SessionCWDResolver
	workspaceName         string
	assignmentID          string
	logicalRoot           string
	approvedReadOnlyRoots []workspacefiles.WorkspaceRoot
}

func localDaemonComposition() daemonComposition {
	return daemonComposition{
		runtimeMode:      daemonRuntimeModeLocal,
		processTransport: agentdaemon.NewLocalProcessTransport(),
		gitBackend:       agentservice.NewLocalGitExecutionBackend(),
		terminalBackend:  workspaceservice.NewLocalTerminalExecutionBackend(),
		fileService: workspaceservice.FileService{
			Adapter: workspacedata.LocalFilesAdapter{},
		},
	}
}

type fixedAssignmentDaemonCompositionInput struct {
	Workspace                    workspaceservice.FixedAssignmentWorkspaceResolverConfig
	WorkspaceName                string
	ProcessTransport             agentdaemon.ProcessTransport
	GitBackend                   agentservice.GitExecutionBackend
	TerminalBackend              workspaceservice.TerminalExecutionBackend
	ProviderRuntimes             agentservice.FixedProviderRuntimeCatalogConfig
	ProviderModelDiscoveryClient agentservice.RunnerProviderModelDiscoveryClient
	ProviderProbe                agentstatusservice.RunnerProviderProbe
}

func newFixedAssignmentDaemonComposition(
	input fixedAssignmentDaemonCompositionInput,
) (daemonComposition, error) {
	resolver, err := workspaceservice.NewFixedAssignmentWorkspaceResolver(input.Workspace)
	if err != nil {
		return daemonComposition{}, err
	}
	resolvedRoot, err := resolver.ResolveWorkspaceRoot(context.Background(), input.Workspace.AssignmentID)
	if err != nil {
		return daemonComposition{}, err
	}
	approvedReadOnlyRoots := resolver.ApprovedReadOnlyRoots()
	var fileAdapter workspacefiles.FileAdapter
	if len(approvedReadOnlyRoots) == 0 {
		fileAdapter, err = workspacedata.NewFixedAssignmentFilesAdapter(resolvedRoot)
	} else {
		fileAdapter, err = workspacedata.NewFixedAssignmentFilesAdapterWithReadOnlyRoots(
			resolvedRoot,
			approvedReadOnlyRoots,
		)
	}
	if err != nil {
		return daemonComposition{}, err
	}
	fileService, err := workspaceservice.NewFixedAssignmentFileService(
		fileAdapter,
		resolver,
		resolver,
	)
	if err != nil {
		closeDaemonFileAdapter(fileAdapter)
		return daemonComposition{}, err
	}
	providerCatalog, err := agentservice.NewFixedProviderRuntimeCatalog(input.ProviderRuntimes)
	if err != nil {
		closeDaemonFileAdapter(fileAdapter)
		return daemonComposition{}, err
	}
	providerModelCatalog, err := agentservice.NewRunnerProviderModelCatalog(
		input.ProviderModelDiscoveryClient,
		input.Workspace.AssignmentID,
		providerCatalog,
	)
	if err != nil {
		closeDaemonFileAdapter(fileAdapter)
		return daemonComposition{}, err
	}
	composition := daemonComposition{
		runtimeMode:           daemonRuntimeModeFixedAssignment,
		processTransport:      input.ProcessTransport,
		gitBackend:            input.GitBackend,
		terminalBackend:       input.TerminalBackend,
		fileService:           fileService,
		providerCatalog:       providerCatalog,
		providerModelCatalog:  providerModelCatalog,
		providerProbe:         input.ProviderProbe,
		sessionCWDResolver:    resolver,
		workspaceName:         strings.TrimSpace(input.WorkspaceName),
		assignmentID:          strings.TrimSpace(input.Workspace.AssignmentID),
		logicalRoot:           resolvedRoot.LogicalRoot,
		approvedReadOnlyRoots: approvedReadOnlyRoots,
	}
	if err := validateDaemonComposition(composition); err != nil {
		closeDaemonFileAdapter(fileAdapter)
		return daemonComposition{}, err
	}
	return composition, nil
}

func validateDaemonComposition(composition daemonComposition) error {
	if composition.runtimeMode != daemonRuntimeModeLocal &&
		composition.runtimeMode != daemonRuntimeModeFixedAssignment {
		return errDaemonRuntimeModeInvalid
	}
	if isNilDaemonDependency(composition.processTransport) {
		return errDaemonProcessTransportRequired
	}
	if isNilDaemonDependency(composition.gitBackend) {
		return errDaemonGitBackendRequired
	}
	if isNilDaemonDependency(composition.terminalBackend) {
		return errDaemonTerminalBackendRequired
	}
	if isNilDaemonDependency(composition.fileService.Adapter) {
		return errDaemonFileServiceRequired
	}
	if composition.fixedAssignment() && isNilDaemonDependency(composition.providerCatalog) {
		return errDaemonProviderCatalogRequired
	}
	if composition.fixedAssignment() && isNilDaemonDependency(composition.providerModelCatalog) {
		return errDaemonProviderModelCatalogRequired
	}
	if composition.fixedAssignment() && isNilDaemonDependency(composition.providerProbe) {
		return errDaemonProviderProbeRequired
	}
	if composition.fixedAssignment() && isNilDaemonDependency(composition.sessionCWDResolver) {
		return errDaemonSessionCWDResolverRequired
	}
	if composition.fixedAssignment() && strings.TrimSpace(composition.workspaceName) == "" {
		return errDaemonWorkspaceNameRequired
	}
	if composition.fixedAssignment() && strings.TrimSpace(composition.assignmentID) == "" {
		return workspaceservice.ErrAssignmentIDRequired
	}
	if composition.fixedAssignment() && strings.TrimSpace(composition.logicalRoot) == "" {
		return workspaceservice.ErrAssignmentWorkspaceRootInvalid
	}
	if composition.fixedAssignment() {
		providerModelBinding, ok := agentservice.RunnerProviderModelCatalogRuntimeBinding(
			composition.providerModelCatalog,
		)
		if !ok {
			return errDaemonProviderModelCatalogRequired
		}
		if providerModelBinding.AssignmentID != composition.assignmentID ||
			providerModelBinding.Policy != composition.providerCatalog {
			return errDaemonProviderModelCatalogBinding
		}
		providerProbeBinding, ok := agentstatusservice.RunnerProviderProbeRuntimeBinding(composition.providerProbe)
		if !ok {
			return errDaemonProviderProbeRequired
		}
		if providerProbeBinding.AssignmentID != composition.assignmentID {
			return errDaemonProviderProbeBinding
		}
		if _, ok := composition.processTransport.(agentdaemon.RunnerBackedProcessTransport); !ok {
			return errDaemonRunnerProcessRequired
		}
		processBinding, ok := agentdaemon.RunnerProcessBinding(composition.processTransport)
		if !ok || processBinding.AssignmentID != composition.assignmentID || processBinding.LogicalRoot != composition.logicalRoot {
			return errDaemonRunnerProcessBinding
		}
		gitBinding, ok := agentservice.RunnerGitBackendBinding(composition.gitBackend)
		if !ok {
			return errDaemonRunnerGitRequired
		}
		if gitBinding.AssignmentID != composition.assignmentID || gitBinding.LogicalRoot != composition.logicalRoot {
			return errDaemonRunnerGitBinding
		}
		terminalBinding, ok := workspaceservice.RunnerTerminalBackendBinding(composition.terminalBackend)
		if !ok {
			return errDaemonRunnerTerminalRequired
		}
		if terminalBinding.AssignmentID != composition.assignmentID || terminalBinding.LogicalRoot != composition.logicalRoot {
			return errDaemonRunnerTerminalBinding
		}
		if !composition.fileService.FixedAssignmentPolicyEnforced() {
			return errDaemonFixedFileServiceRequired
		}
		if !composition.fileService.FixedAssignmentKernelConfinementEnforced() {
			return errDaemonFixedFileAdapterRequired
		}
		if len(composition.approvedReadOnlyRoots) == 0 {
			if _, ok := composition.fileService.Adapter.(*workspacedata.FixedAssignmentFilesAdapter); !ok {
				return errDaemonFixedFileAdapterRequired
			}
		} else {
			adapter, ok := composition.fileService.Adapter.(*workspacedata.FixedAssignmentFilesRouter)
			if !ok || !reflect.DeepEqual(
				adapter.ApprovedReadOnlyRoots(),
				composition.approvedReadOnlyRoots,
			) {
				return errDaemonFixedFileAdapterRequired
			}
		}
		workspaceRoot, err := composition.fileService.ResolveWorkspaceRoot(context.Background(), composition.assignmentID)
		if err != nil || workspaceRoot.WorkspaceID != composition.assignmentID || workspaceRoot.LogicalRoot != composition.logicalRoot {
			return errDaemonFixedWorkspaceBinding
		}
		if _, ok := composition.sessionCWDResolver.(agentservice.FixedAssignmentSessionCWDResolver); !ok {
			return errDaemonFixedCWDResolverRequired
		}
	}
	return nil
}

func closeDaemonFileAdapter(adapter workspacefiles.FileAdapter) {
	if closer, ok := adapter.(interface{ Close() error }); ok {
		_ = closer.Close()
	}
}

func (composition daemonComposition) fixedAssignment() bool {
	return composition.runtimeMode == daemonRuntimeModeFixedAssignment
}

func isNilDaemonDependency(value any) bool {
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
