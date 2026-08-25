package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	workspaceissues "github.com/tutti-os/tutti/packages/workspace/issues"
	tuttiapi "github.com/tutti-os/tutti/services/tuttid/api"
	workspaceapi "github.com/tutti-os/tutti/services/tuttid/api/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	tuttiserver "github.com/tutti-os/tutti/services/tuttid/server"
	accountservice "github.com/tutti-os/tutti/services/tuttid/service/account"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentsidecarservice "github.com/tutti-os/tutti/services/tuttid/service/agentsidecar"
	agentstatusservice "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	agenttargetservice "github.com/tutti-os/tutti/services/tuttid/service/agenttarget"
	browsersvc "github.com/tutti-os/tutti/services/tuttid/service/browser"
	cliservice "github.com/tutti-os/tutti/services/tuttid/service/cli"
	appclicli "github.com/tutti-os/tutti/services/tuttid/service/cli/appcli"
	agentcontextcli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/agentcontext"
	browsercli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/browser"
	computercli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/computer"
	diagnosticscli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/diagnostics"
	issuemanagercli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/issuemanager"
	referencescli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/references"
	workbenchappscli "github.com/tutti-os/tutti/services/tuttid/service/cli/providers/workbenchapps"
	computersvc "github.com/tutti-os/tutti/services/tuttid/service/computer"
	eventstreamservice "github.com/tutti-os/tutti/services/tuttid/service/eventstream"
	managedcredentialsservice "github.com/tutti-os/tutti/services/tuttid/service/managedcredentials"
	managedruntime "github.com/tutti-os/tutti/services/tuttid/service/managedruntime"
	preferencesservice "github.com/tutti-os/tutti/services/tuttid/service/preferences"
	reporterservice "github.com/tutti-os/tutti/services/tuttid/service/reporter"
	userprojectservice "github.com/tutti-os/tutti/services/tuttid/service/userproject"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
	tuttitypes "github.com/tutti-os/tutti/services/tuttid/types"
)

type tuttiWiring struct {
	api                 tuttiapi.DaemonAPI
	appCenterService    *workspaceservice.AppCenterService
	workspaceStore      *workspacedata.SQLiteStore
	analyticsReporter   reporterservice.Reporter
	browserService      *browsersvc.Service
	computerService     *computersvc.Service
	agentRuntime        *agentdaemon.Runtime
	terminalService     *workspaceservice.TerminalService
	providerAuthWatcher *agentservice.ProviderAuthWatcher
	fileAdapterCloser   interface{ Close() error }
}

type analyticsDebugEventPublisher struct {
	service analyticsDebugEventStream
}

type analyticsDebugEventStream interface {
	PublishFromServer(context.Context, string, []byte) error
}

type analyticsDebugReportedPayload struct {
	Events []analyticsDebugReportedEventPayload `json:"events"`
}

type analyticsDebugReportedEventPayload struct {
	Name     string         `json:"name"`
	ClientTS int64          `json:"clientTs"`
	Params   map[string]any `json:"params"`
}

func (p analyticsDebugEventPublisher) PublishAnalyticsDebugEvents(ctx context.Context, events []reporterservice.DebugEvent) {
	if p.service == nil || len(events) == 0 {
		return
	}
	payload := analyticsDebugReportedPayload{
		Events: make([]analyticsDebugReportedEventPayload, 0, len(events)),
	}
	for _, event := range events {
		payload.Events = append(payload.Events, analyticsDebugReportedEventPayload{
			Name:     event.Name,
			ClientTS: event.ClientTS,
			Params:   event.Params,
		})
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = p.service.PublishFromServer(ctx, eventstreamservice.TopicAnalyticsDebugReported, encoded)
}

// newTuttiWiringWithComposition is the process-level injection seam for
// alternate editions. The public binary remains Local by default; private
// same-package entrypoints must provide a complete fixed composition.
func newTuttiWiringWithComposition(composition daemonComposition) (*tuttiWiring, error) {
	if err := validateDaemonComposition(composition); err != nil {
		return nil, err
	}
	wiring := &tuttiWiring{}
	if err := wiring.buildWorkspaceModuleWithComposition(context.Background(), composition); err != nil {
		_ = wiring.Close()
		return nil, err
	}

	return wiring, nil
}

func buildTuttiServer() (*http.Server, net.Listener, *tuttiWiring, error) {
	if strings.TrimSpace(os.Getenv("TUTTI_ENTERPRISE_SANDBOX")) == "1" {
		composition, err := enterpriseDaemonCompositionFromEnv()
		if err != nil {
			return nil, nil, nil, err
		}
		return buildTuttiServerWithComposition(composition)
	}
	return buildTuttiServerWithComposition(localDaemonComposition())
}

func buildTuttiServerWithComposition(
	composition daemonComposition,
) (*http.Server, net.Listener, *tuttiWiring, error) {
	wiring, err := newTuttiWiringWithComposition(composition)
	if err != nil {
		return nil, nil, nil, err
	}

	listenerSpec, err := tuttiserver.ListenerSpecFromEnv()
	if err != nil {
		_ = wiring.Close()
		return nil, nil, nil, fmt.Errorf("resolve tuttid listener spec: %w", err)
	}
	listener, err := tuttiserver.NewListener(listenerSpec)
	if err != nil {
		_ = wiring.Close()
		return nil, nil, nil, fmt.Errorf("create tuttid listener: %w", err)
	}

	if err := tuttiserver.WriteListenerInfo(listener, listenerSpec); err != nil {
		_ = listener.Close()
		_ = wiring.Close()
		return nil, nil, nil, fmt.Errorf("write tuttid listener info: %w", err)
	}

	return tuttiserver.NewHTTPServer(listenerSpec, wiring.routes()), listener, wiring, nil
}

func (w *tuttiWiring) routes() tuttiserver.Routes {
	return tuttiapi.NewRoutes(w.api)
}

func (w *tuttiWiring) buildWorkspaceModuleWithComposition(
	ctx context.Context,
	composition daemonComposition,
) error {
	if err := validateDaemonComposition(composition); err != nil {
		return err
	}
	if closer, ok := composition.fileService.Adapter.(interface{ Close() error }); ok {
		w.fileAdapterCloser = closer
	}
	workspaceStore, err := openWorkspaceStore(ctx)
	if err != nil {
		return err
	}

	w.workspaceStore = workspaceStore
	// Browser use is delivered through the daemon-owned `tutti browser` CLI;
	// the service owns a chrome-devtools-mcp subprocess per workspace.
	if !composition.fixedAssignment() && agentsidecarservice.BrowserUseDefaultEnabled() {
		w.browserService = browsersvc.NewService(workspaceStore)
	}
	// Computer use is delivered through the daemon-owned `tutti computer` CLI;
	// the service owns a cua-driver MCP subprocess per workspace.
	if !composition.fixedAssignment() && agentsidecarservice.ComputerUseDefaultEnabled() {
		w.computerService = computersvc.NewService()
	}
	api, appCenterService, agentRuntime, providerAuthWatcher, err := buildDaemonAPIWithComposition(
		ctx,
		workspaceStore,
		nil,
		w.browserService,
		w.computerService,
		composition,
	)
	if err != nil {
		return err
	}
	w.providerAuthWatcher = providerAuthWatcher

	if !composition.fixedAssignment() {
		analyticsConfig := tuttitypes.ResolveAnalyticsConfig()
		debugPublisher := resolveAnalyticsDebugPublisher(analyticsConfig, api.EventStreamService)
		analyticsReporter, err := reporterservice.New(reporterservice.Config{
			Analytics:      analyticsConfig,
			DebugPublisher: debugPublisher,
			StateDir:       tuttitypes.DefaultStateDir(),
		})
		if err != nil {
			return fmt.Errorf("create analytics reporter: %w", err)
		}
		attachAnalyticsReporter(&api, analyticsReporter)
		w.analyticsReporter = analyticsReporter
	}
	w.api = api
	w.appCenterService = appCenterService
	w.agentRuntime = agentRuntime
	if terminalService, ok := api.TerminalService.(*workspaceservice.TerminalService); ok {
		w.terminalService = terminalService
	}
	return nil
}

func resolveAnalyticsDebugPublisher(analyticsConfig tuttitypes.AnalyticsConfig, service analyticsDebugEventStream) reporterservice.DebugPublisher {
	if analyticsConfig.Disabled || service == nil {
		return nil
	}
	return analyticsDebugEventPublisher{
		service: service,
	}
}

func attachAnalyticsReporter(api *tuttiapi.DaemonAPI, analyticsReporter reporterservice.Reporter) {
	if api == nil {
		return
	}
	api.AnalyticsReporter = analyticsReporter
	if service, ok := api.AgentSessionService.(*agentservice.Service); ok {
		service.AnalyticsReporter = analyticsReporter
		if projection, ok := service.SessionReader.(*agentservice.ActivityProjection); ok {
			projection.SetAnalyticsReporter(analyticsReporter)
		}
	}
	if service, ok := api.AgentStatusService.(*agentstatusservice.Service); ok {
		service.AnalyticsReporter = analyticsReporter
	}
}

func openWorkspaceStore(ctx context.Context) (*workspacedata.SQLiteStore, error) {
	workspaceStore, err := workspacedata.OpenSQLiteStore(workspacedata.DefaultDBPath())
	if err != nil {
		return nil, fmt.Errorf("open workspace database: %w", err)
	}
	if err := workspaceStore.Migrate(ctx); err != nil {
		_ = workspaceStore.Close()
		return nil, fmt.Errorf("migrate workspace database: %w", err)
	}

	return workspaceStore, nil
}

func buildDaemonAPIWithComposition(
	ctx context.Context,
	store workspacedata.CatalogStore,
	analyticsReporter reporterservice.Reporter,
	browserService *browsersvc.Service,
	computerService *computersvc.Service,
	composition daemonComposition,
) (tuttiapi.DaemonAPI, *workspaceservice.AppCenterService, *agentdaemon.Runtime, *agentservice.ProviderAuthWatcher, error) {
	if err := validateDaemonComposition(composition); err != nil {
		return tuttiapi.DaemonAPI{}, nil, nil, nil, err
	}
	workspaceStore, _ := store.(workspacedata.WorkbenchStore)
	issueStore, _ := store.(workspaceissues.Store)
	preferencesStore, _ := store.(workspacedata.PreferencesStore)
	agentTargetStore, _ := store.(workspacedata.AgentTargetStore)
	managedCredentialsStore, _ := store.(workspacedata.ManagedCredentialsStore)
	agentActivityRepo, _ := store.(workspacedata.AgentActivityStore)
	userProjectStore, _ := store.(workspacedata.UserProjectStore)
	appStore, _ := store.(workspacedata.AppStore)
	appFactoryStore, _ := store.(workspacedata.AppFactoryStore)
	terminalRuntimeStore, _ := store.(workspacedata.TerminalRuntimeStore)
	fileService := composition.fileService
	localWorkspaceService := workspaceservice.CatalogService{
		Store:            store,
		PreferencesStore: preferencesStore,
	}
	var workspaceService workspaceapi.CatalogService = localWorkspaceService
	processTransport := composition.processTransport
	if composition.fixedAssignment() {
		fixedWorkspaceService, err := workspaceservice.NewFixedAssignmentCatalogService(
			ctx,
			store,
			workspaceservice.FixedAssignmentCatalogServiceConfig{
				AssignmentID: composition.assignmentID,
				Name:         composition.workspaceName,
			},
		)
		if err != nil {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create fixed assignment workspace catalog: %w", err)
		}
		workspaceService = fixedWorkspaceService

		agentProcessStore, ok := store.(workspacedata.AgentRunnerProcessStore)
		if !ok || isNilDaemonDependency(agentProcessStore) {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, errDaemonAgentProcessStoreRequired
		}
		runnerTransport, ok := composition.processTransport.(agentdaemon.RunnerBackedProcessTransport)
		if !ok || isNilDaemonDependency(runnerTransport) {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, errDaemonRunnerProcessRequired
		}
		if err := reconcileFixedAssignmentAgentRunnerProcesses(
			ctx,
			agentProcessStore,
			runnerTransport,
			composition.assignmentID,
		); err != nil {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, err
		}
		boundTransport, err := agentdaemon.BindRunnerProcessRegistry(
			runnerTransport,
			agentProcessStore,
		)
		if err != nil {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, errDaemonAgentProcessStoreFailed
		}
		processTransport = boundTransport
	}

	events := eventstreamservice.NewService(eventstreamservice.DefaultCatalog(), nil)
	preferences := preferencesservice.Service{
		Store:     preferencesStore,
		Publisher: eventstreamservice.DesktopPreferencesPublisher{Service: events},
	}
	localAgentTargets := agenttargetservice.Service{
		Store: agentTargetStore,
	}
	var agentTargets tuttiapi.AgentTargetService = localAgentTargets
	var sessionAgentTargetStore agentservice.AgentTargetStore = agentTargetStore
	if composition.fixedAssignment() {
		fixedAgentTargets, err := agenttargetservice.NewFixedProviderCatalog(
			composition.providerCatalog.ConfiguredProviders(),
		)
		if err != nil {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create fixed provider target catalog: %w", err)
		}
		agentTargets = fixedAgentTargets
		sessionAgentTargetStore = fixedAgentTargets
	}
	var managedCredentials *managedcredentialsservice.Service
	if !composition.fixedAssignment() {
		managedCredentials = &managedcredentialsservice.Service{
			Store: managedCredentialsStore,
		}
	}
	events.RegisterIntentHandler(
		eventstreamservice.TopicPreferencesDesktopUpdateRequested,
		eventstreamservice.NewPreferencesDesktopUpdateRequestedHandler(preferences),
	)
	agentActivityProjection := agentservice.NewActivityProjection(agentActivityRepo)
	agentActivityProjection.SetAnalyticsReporter(analyticsReporter)
	agentActivityProjection.SetPublisher(eventstreamservice.AgentActivityPublisher{Service: events})
	// Shared so a runtime auth failure (reporter side) surfaces in the status
	// probe (List side) — see agentRunOutcomeReporter.
	runOutcomes := agentstatusservice.NewRunOutcomeStore()
	managedRuntimeResolver := managedruntime.DefaultResolver{}
	localAgentStatusService := &agentstatusservice.Service{
		AnalyticsReporter:     analyticsReporter,
		ManagedRuntime:        managedRuntimeResolver,
		RunOutcomes:           runOutcomes,
		RuntimeMutationPolicy: agentstatusservice.RuntimeMutationPolicyLocal,
	}
	var agentProviderStatusService tuttiapi.AgentProviderStatusService = localAgentStatusService
	var fixedProviderStatusService *agentstatusservice.FixedProviderStatusService
	var providerCommandResolver agentdaemon.ProviderCommandResolver = func(
		ctx context.Context,
		provider string,
	) (agentdaemon.ProviderCommand, error) {
		resolved, err := localAgentStatusService.ResolveProviderCommand(ctx, provider)
		if err != nil {
			return agentdaemon.ProviderCommand{}, err
		}
		return agentdaemon.ProviderCommand{
			Command: resolved.Command,
			Env:     resolved.Env,
		}, nil
	}
	if composition.fixedAssignment() {
		statusService, statusErr := agentstatusservice.NewFixedProviderStatusService(
			agentstatusservice.FixedProviderStatusServiceConfig{
				AssignmentID: composition.assignmentID,
				Providers:    composition.providerCatalog.ConfiguredProviders(),
				Probe:        composition.providerProbe,
			},
		)
		if statusErr != nil {
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create fixed provider status service: %w", statusErr)
		}
		fixedProviderStatusService = statusService
		agentProviderStatusService = fixedProviderStatusService
		providerCommandResolver = func(
			ctx context.Context,
			provider string,
		) (agentdaemon.ProviderCommand, error) {
			resolved, err := composition.providerCatalog.ResolveProviderCommand(ctx, provider)
			if err != nil {
				return agentdaemon.ProviderCommand{}, err
			}
			return agentdaemon.ProviderCommand{
				Command: resolved.Command,
				Env:     resolved.Env,
			}, nil
		}
	}
	providerCommandMode := agentdaemon.ProviderCommandModeHostDefault
	if composition.fixedAssignment() {
		providerCommandMode = agentdaemon.ProviderCommandModeResolverRequired
	}
	var accountService *accountservice.Service
	if !composition.fixedAssignment() {
		accountService = accountservice.NewService("")
	}
	agentRuntime, err := agentdaemon.NewRuntime(agentdaemon.Config{
		Reporter: agentRunOutcomeReporter{
			inner: agentActivityProjection,
			store: runOutcomes,
		},
		ProcessTransport:        processTransport,
		ProviderCommandResolver: providerCommandResolver,
		ProviderCommandMode:     providerCommandMode,
		HostMetadata: agentdaemon.HostMetadata{
			ClientInfo: agentdaemon.ClientInfo{
				Name:    "tutti-desktop",
				Title:   "Tutti",
				Version: "0.1.0",
			},
			WorkspaceEnvName:         "TUTTI_WORKSPACE_ID",
			OpenClawSessionKeyPrefix: "agent:main:tsh-",
		},
	})
	if err != nil {
		return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create agent runtime: %w", err)
	}
	var agentSidecarPreparer *agentsidecarservice.DefaultPreparer
	if !composition.fixedAssignment() {
		agentSidecarPreparer = agentsidecarservice.NewDefaultPreparer(tuttitypes.DefaultStateDir())
	}
	var userProjectService *userprojectservice.Service
	if !composition.fixedAssignment() {
		userProjectService = &userprojectservice.Service{Store: userProjectStore}
	}
	agentSessionService, err := agentservice.NewServiceWithGitExecutionBackend(
		newAgentRuntimeAdapter(agentRuntime.Controller()),
		composition.gitBackend,
	)
	if err != nil {
		agentRuntime.Close()
		return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create agent service: %w", err)
	}
	agentSessionService.AnalyticsReporter = analyticsReporter
	var localAgentModelCatalog *agentservice.CachedAgentModelCatalog
	if composition.fixedAssignment() {
		sessionAccessPolicy, err := agentservice.NewFixedAssignmentSessionAccessPolicy(composition.assignmentID)
		if err != nil {
			agentRuntime.Close()
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create fixed assignment agent access policy: %w", err)
		}
		agentSessionService.ModelCatalog = composition.providerModelCatalog
		agentSessionService.AvailabilityChecker = agentservice.AgentStatusProviderAvailabilityChecker{
			Service: fixedProviderStatusService,
		}
		agentSessionService.CapabilityLister = composition.providerCatalog
		agentSessionService.SessionAccessPolicy = sessionAccessPolicy
		agentSessionService.SessionFeaturePolicy = agentservice.NewFixedAssignmentSessionFeaturePolicy()
	} else {
		agentModelCapabilities := agentservice.NewModelCapabilitiesService()
		localAgentModelCatalog = agentservice.NewAgentModelCatalog()
		localAgentModelCatalog.ModelCapabilities = agentModelCapabilities
		agentSessionService.ModelCatalog = localAgentModelCatalog
		agentSessionService.ModelCapabilities = agentModelCapabilities
		agentSessionService.AvailabilityChecker = agentservice.AgentStatusProviderAvailabilityChecker{
			Service: localAgentStatusService,
		}
	}
	agentSessionService.AgentTargetStore = sessionAgentTargetStore
	agentSessionService.SessionReader = agentActivityProjection
	agentSessionService.ConfigureSessionPolicyProjection()
	if userProjectService != nil {
		agentSessionService.UserProjectReader = userProjectService
	}
	agentSessionService.MessageReader = agentActivityProjection
	if !composition.fixedAssignment() {
		agentSessionService.ExternalImportStore = agentActivityRepo
	}
	agentSessionService.SessionDirectoryAllocator = agentservice.LocalSessionDirectoryAllocator{
		StateDir: tuttitypes.DefaultStateDir(),
	}
	if composition.fixedAssignment() {
		agentSessionService.SessionDirectoryAllocator = nil
		agentSessionService.SessionCWDResolver = composition.sessionCWDResolver
	}
	if !composition.fixedAssignment() {
		agentSessionService.PromptAttachmentStore = agentservice.PromptAttachmentStore{
			RootDir:       tuttitypes.DefaultStateDir(),
			SourceRootDir: filepath.Join(tuttitypes.DefaultStateDir(), "agent-prompt-assets"),
		}
	}
	agentSessionService.RuntimePreparer = agentSidecarPreparer
	if composition.fixedAssignment() {
		// The assignment image and runner own provider preparation. A nil
		// preparer is intentional: tuttid must not create host-side runtime
		// directories, install sidecars, or synthesize host PATH entries.
		agentSessionService.RuntimePreparer = nil
	}

	var issueService *workspaceservice.IssueManagerService
	if !composition.fixedAssignment() {
		issueService = &workspaceservice.IssueManagerService{
			AgentSessionReader: agentActivityProjection,
			Publisher:          eventstreamservice.WorkspaceIssuePublisher{Service: events},
			Store:              issueStore,
		}
		issueService.RunReconcileQueue = workspaceservice.NewIssueRunReconcileQueue(workspaceservice.IssueRunReconcileQueueOptions{
			Delay:     3 * time.Second,
			Interval:  15 * time.Second,
			Reconcile: issueService.ReconcileRunningRuns,
		})
	}
	var appCenterService *workspaceservice.AppCenterService
	var appFactoryService *workspaceservice.AppFactoryService
	var appCLIRegistry *appclicli.Registry
	if !composition.fixedAssignment() {
		appCenterService = &workspaceservice.AppCenterService{
			Store:                 appStore,
			AppFactoryStore:       appFactoryStore,
			WorkspaceRootResolver: fileService,
			WorkspaceStore:        store,
			PreferencesStore:      preferencesStore,
			Runner:                &workspaceservice.AppRunner{RuntimeResolver: managedRuntimeResolver},
			StateDir:              tuttitypes.DefaultStateDir(),
			HostTuttiVersion:      tuttitypes.ResolveAppVersion(),
			Publisher:             eventstreamservice.WorkspaceAppPublisher{Service: events},
		}
		go func() {
			startedAt := time.Now()
			slog.Info("managed runtime profile preload started", "event", "tutti.managed_runtime.profile_preload_started", "profile", managedruntime.NodeStaticProfile)
			if err := managedRuntimeResolver.PreloadProfile(context.Background(), managedruntime.NodeStaticProfile); err != nil {
				slog.Warn("managed runtime profile preload failed", "event", "tutti.managed_runtime.profile_preload_failed", "profile", managedruntime.NodeStaticProfile, "durationMs", time.Since(startedAt).Milliseconds(), "error", err)
				return
			}
			slog.Info("managed runtime profile preload completed", "event", "tutti.managed_runtime.profile_preload_completed", "profile", managedruntime.NodeStaticProfile, "durationMs", time.Since(startedAt).Milliseconds())
		}()
		appCLIRegistry = appclicli.NewRegistry(workspaceService, appCenterService)
		appCenterService.AppCLIRegistry = appCLIRegistry
		if err := appCenterService.InitBuiltinPackages(ctx); err != nil {
			agentRuntime.Close()
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("initialize builtin workspace apps: %w", err)
		}
		appFactoryService = &workspaceservice.AppFactoryService{
			Store:                 appFactoryStore,
			AppStore:              appStore,
			WorkspaceStore:        store,
			WorkspaceRootResolver: fileService,
			AppCenter:             appCenterService,
			AgentSessionService:   agentSessionService,
			AgentTargetStore:      agentTargetStore,
			AgentMessageReader:    agentActivityProjection,
			AgentSessionReader:    agentActivityProjection,
			AgentSessionState:     agentActivityProjection,
			Runner:                &workspaceservice.AppRunner{RuntimeResolver: managedRuntimeResolver},
			StateDir:              tuttitypes.DefaultStateDir(),
			Publisher:             eventstreamservice.WorkspaceAppFactoryPublisher{Service: events},
		}
		agentActivityProjection.SetSessionMessageObserver(appFactoryService)
		agentActivityProjection.SetSessionStateObserver(appFactoryService)
		if _, err := appFactoryService.ReconcileInterruptedJobs(ctx); err != nil {
			agentRuntime.Close()
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("reconcile interrupted app factory jobs: %w", err)
		}
	}
	if issueService != nil {
		workspaces, err := workspaceService.List(ctx)
		if err != nil {
			workspaces = nil
		}
		for _, workspace := range workspaces {
			issueService.RunReconcileQueue.Enqueue(workspace.ID)
		}
	}
	cliProviders := []cliservice.Provider{
		diagnosticscli.NewProvider(),
	}
	if !composition.fixedAssignment() {
		cliProviders = append(cliProviders, agentcontextcli.NewProviderWithLaunchPublisher(
			workspaceService,
			agentSessionService,
			eventstreamservice.AgentGUILaunchPublisher{Service: events},
			preferences,
		))
		cliProviders = append(cliProviders,
			issuemanagercli.NewProvider(workspaceService, issueService, appCenterService),
			referencescli.NewProvider(workspaceService, appCenterService, issueService),
			workbenchappscli.NewProvider(
				workspaceService,
				appCenterService,
				eventstreamservice.WorkbenchNodeLaunchPublisher{Service: events},
			),
		)
	}
	if !composition.fixedAssignment() && browserService != nil {
		cliProviders = append(cliProviders, browsercli.NewProvider(workspaceService, browserService))
	}
	if !composition.fixedAssignment() && computerService != nil {
		cliProviders = append(cliProviders, computercli.NewProvider(workspaceService, computerService))
	}
	cliRegistry, err := cliservice.NewRegistryFromProviders(cliProviders...)
	if err != nil {
		agentRuntime.Close()
		return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create cli registry: %w", err)
	}
	if appCLIRegistry != nil {
		cliRegistry.AppCommands = appCLIRegistry
	}
	if agentSidecarPreparer != nil {
		agentSidecarPreparer.CommandCatalog = cliRegistry
	}

	var terminalService *workspaceservice.TerminalService
	if composition.fixedAssignment() {
		durableTerminalBackend, ok := composition.terminalBackend.(workspaceservice.DurableTerminalExecutionBackend)
		if !ok {
			agentRuntime.Close()
			return tuttiapi.DaemonAPI{}, nil, nil, nil, errDaemonRunnerTerminalRequired
		}
		terminalService, err = workspaceservice.NewDurableTerminalService(
			ctx,
			durableTerminalBackend,
			terminalRuntimeStore,
			composition.assignmentID,
		)
	} else {
		terminalService, err = workspaceservice.NewTerminalService(composition.terminalBackend)
	}
	if err != nil {
		agentRuntime.Close()
		return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create terminal service: %w", err)
	}
	if accountService != nil {
		accountService.OnLoginCompleted = func(ctx context.Context) {
			agentsidecarservice.BootstrapTuttiAgentUserAuth(ctx)
		}
		accountService.OnLogoutCompleted = func(ctx context.Context) {
			agentsidecarservice.LogoutTuttiAgentUserAuth(ctx)
		}
		go agentsidecarservice.BootstrapTuttiAgentUserAuth(context.Background())
	}

	// External credential switchers (for example cc-switch) rewrite provider
	// auth/config files without notifying tuttid. Watch those files so cached
	// model catalogs are dropped and the GUI hears about it immediately.
	var providerAuthWatcher *agentservice.ProviderAuthWatcher
	if !composition.fixedAssignment() {
		agentModelCatalogPublisher := eventstreamservice.AgentModelCatalogPublisher{Service: events}
		providerAuthWatcher = &agentservice.ProviderAuthWatcher{
			Entries: agentservice.DefaultProviderAuthWatchEntries(),
			OnChange: func(providers []string) {
				localAgentModelCatalog.Invalidate(providers...)
				for _, provider := range providers {
					agentSessionService.InvalidateLiveComposerModels(provider)
				}
				if err := agentModelCatalogPublisher.PublishAgentModelCatalogInvalidated(context.Background(), providers); err != nil {
					slog.Warn("agent model catalog invalidation publish failed",
						"event", "agent.model_catalog.invalidation_publish_failed",
						"providers", providers,
						"error", err,
					)
					return
				}
				slog.Info("agent provider auth files changed; model catalog invalidated",
					"event", "agent.model_catalog.invalidated",
					"providers", providers,
				)
			},
		}
		providerAuthWatcher.Start()
	}
	localWorkbenchService := workspaceservice.WorkbenchService{
		Store: workspaceStore,
		SnapshotReconciler: workspaceservice.TerminalWorkbenchSnapshotReconciler{
			TerminalService: terminalService,
		},
	}
	var workbenchService workspaceapi.WorkbenchService = localWorkbenchService
	if composition.fixedAssignment() {
		fixedWorkbenchService, err := workspaceservice.NewFixedAssignmentWorkbenchService(
			composition.assignmentID,
			localWorkbenchService,
		)
		if err != nil {
			_ = terminalService.Close()
			agentRuntime.Close()
			return tuttiapi.DaemonAPI{}, nil, nil, nil, fmt.Errorf("create fixed assignment workbench service: %w", err)
		}
		workbenchService = fixedWorkbenchService
	}

	daemonAPI := tuttiapi.DaemonAPI{
		AgentTargetService:        agentTargets,
		PreferencesService:        preferences,
		ManagedCredentialsService: managedCredentials,
		EventStreamService:        events,
		WorkspaceService:          workspaceService,
		WorkbenchService:          workbenchService,
		FileService:               fileService,
		AgentSessionService:       agentSessionService,
		AgentStatusService:        agentProviderStatusService,
		TerminalService:           terminalService,
		CLIRegistry:               cliRegistry,
		AnalyticsReporter:         analyticsReporter,
	}
	if userProjectService != nil {
		daemonAPI.UserProjectService = userProjectService
	}
	if accountService != nil {
		daemonAPI.AccountService = accountService
	}
	if appCenterService != nil {
		daemonAPI.AppCenterService = appCenterService
	}
	if appFactoryService != nil {
		daemonAPI.AppFactoryService = appFactoryService
	}
	if issueService != nil {
		daemonAPI.IssueService = issueService
	}
	return daemonAPI, appCenterService, agentRuntime, providerAuthWatcher, nil
}

func (w *tuttiWiring) Close() error {
	if w == nil {
		return nil
	}
	var closeErr error

	if w.appCenterService != nil && w.appCenterService.Runner != nil {
		w.appCenterService.Runner.StopAll(context.Background())
	}
	if w.appCenterService != nil {
		w.appCenterService.StopWorkspaceAppUploadJanitor()
	}
	if w.browserService != nil {
		w.browserService.Close()
	}
	if w.computerService != nil {
		w.computerService.Close()
	}
	if w.providerAuthWatcher != nil {
		w.providerAuthWatcher.Close()
	}
	if w.terminalService != nil {
		if err := w.terminalService.Close(); err != nil {
			closeErr = errors.Join(closeErr, err)
		}
	}
	if w.agentRuntime != nil {
		w.agentRuntime.Close()
	}
	if w.analyticsReporter != nil {
		if err := w.analyticsReporter.Close(); err != nil {
			closeErr = errors.Join(closeErr, err)
		}
	}
	if w.fileAdapterCloser != nil {
		if err := w.fileAdapterCloser.Close(); err != nil {
			closeErr = errors.Join(closeErr, err)
		}
		w.fileAdapterCloser = nil
	}
	if w.workspaceStore == nil {
		return closeErr
	}
	if err := w.workspaceStore.Close(); err != nil {
		closeErr = errors.Join(closeErr, err)
	}
	return closeErr
}
