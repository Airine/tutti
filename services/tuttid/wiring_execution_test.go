package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	agentdaemon "github.com/tutti-os/tutti/packages/agent/daemon"
	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentstatusservice "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	agenttargetservice "github.com/tutti-os/tutti/services/tuttid/service/agenttarget"
	cliservice "github.com/tutti-os/tutti/services/tuttid/service/cli"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestLocalDaemonCompositionExplicitlyProvidesEveryExecutionBackend(t *testing.T) {
	t.Parallel()

	composition := localDaemonComposition()
	if err := validateDaemonComposition(composition); err != nil {
		t.Fatalf("validateDaemonComposition() error = %v", err)
	}
	if composition.runtimeMode != daemonRuntimeModeLocal ||
		isNilDaemonDependency(composition.processTransport) ||
		isNilDaemonDependency(composition.gitBackend) ||
		isNilDaemonDependency(composition.terminalBackend) ||
		isNilDaemonDependency(composition.fileService.Adapter) {
		t.Fatalf("local composition is incomplete: %#v", composition)
	}
}

func TestFixedAssignmentDaemonCompositionBindsFilesAndDisablesLocalProductServices(t *testing.T) {
	root := t.TempDir()
	processClient := &recordingDaemonProcessClient{}
	processTransport := mustDaemonRunnerProcessTransport(t, processClient, "assignment-1")
	providerProbeClient := &recordingDaemonProviderProbe{result: agentstatusservice.RunnerProviderProbeResult{
		AssignmentID:     "assignment-1",
		AdapterInstalled: true,
		AuthStatus:       agentstatusservice.AuthAuthenticated,
		Availability:     agentstatusservice.AvailabilityReady,
		CLIInstalled:     true,
		Provider:         "codex",
	}}
	providerModelClient := readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed")
	composition, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: root,
			LogicalRoot:  "/workspace",
		},
		WorkspaceName:                "Assignment 1",
		ProcessTransport:             processTransport,
		GitBackend:                   mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:              mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderProbe:                mustDaemonRunnerProviderProbe(t, providerProbeClient, "assignment-1"),
		ProviderModelDiscoveryClient: providerModelClient,
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"/opt/tutti/bin/codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if err != nil {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v", err)
	}
	if !composition.fixedAssignment() {
		t.Fatal("fixed assignment composition did not preserve runtime mode")
	}
	if !composition.fileService.FixedAssignmentKernelConfinementEnforced() {
		t.Fatal("fixed assignment composition did not install the kernel-confined file adapter")
	}

	resolved, err := composition.fileService.ResolveWorkspaceRoot(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("ResolveWorkspaceRoot() error = %v", err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatalf("EvalSymlinks() error = %v", err)
	}
	if resolved.WorkspaceID != "assignment-1" || resolved.LogicalRoot != "/workspace" || resolved.PhysicalRoot != canonicalRoot {
		t.Fatalf("fixed root = %#v", resolved)
	}
	_, err = composition.fileService.UploadFiles(context.Background(), "assignment-1", workspacefiles.UploadInput{})
	if !errors.Is(err, workspacefiles.ErrInvalidUploadSource) {
		t.Fatalf("UploadFiles() error = %v, want %v", err, workspacefiles.ErrInvalidUploadSource)
	}

	store, err := workspacedata.OpenSQLiteStore(filepath.Join(t.TempDir(), "tuttid.db"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}
	if _, err := store.PutAgentTarget(context.Background(), agenttargetbiz.Target{
		ID:            "custom-codex",
		Provider:      "codex",
		LaunchRefJSON: agenttargetbiz.MustLocalCLILaunchRefJSON("codex"),
		Name:          "Local custom target",
		Enabled:       true,
		Source:        agenttargetbiz.SourceUser,
	}); err != nil {
		t.Fatalf("PutAgentTarget() error = %v", err)
	}
	api, appCenter, runtime, watcher, err := buildDaemonAPIWithComposition(
		context.Background(),
		store,
		nil,
		nil,
		nil,
		composition,
	)
	if err != nil {
		t.Fatalf("buildDaemonAPIWithComposition() error = %v", err)
	}
	defer runtime.Close()
	if appCenter != nil || api.AppCenterService != nil || api.AppFactoryService != nil {
		t.Fatalf("fixed assignment exposed workspace apps: returned=%T api=%T factory=%T", appCenter, api.AppCenterService, api.AppFactoryService)
	}
	if api.IssueService != nil {
		t.Fatalf("fixed assignment exposed Local issue manager: %T", api.IssueService)
	}
	if _, ok := api.WorkspaceService.(*workspaceservice.FixedAssignmentCatalogService); !ok {
		t.Fatalf("fixed assignment workspace service = %T", api.WorkspaceService)
	}
	fixedWorkbench, ok := api.WorkbenchService.(*workspaceservice.FixedAssignmentWorkbenchService)
	if !ok {
		t.Fatalf("fixed assignment workbench service = %T", api.WorkbenchService)
	}
	if _, err := fixedWorkbench.GetSnapshot(context.Background(), "assignment-foreign"); !errors.Is(err, workspaceservice.ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("fixed assignment foreign workbench error = %v", err)
	}
	workspaces, err := api.WorkspaceService.List(context.Background())
	if err != nil || len(workspaces) != 1 || workspaces[0].ID != "assignment-1" || workspaces[0].Name != "Assignment 1" {
		t.Fatalf("fixed assignment workspaces = %#v, error = %v", workspaces, err)
	}
	if api.AccountService != nil {
		t.Fatalf("fixed assignment exposed Local account service: %T", api.AccountService)
	}
	if api.UserProjectService != nil || api.ManagedCredentialsService != nil {
		t.Fatalf("fixed assignment exposed Local project/credential services: project=%T credentials=%T", api.UserProjectService, api.ManagedCredentialsService)
	}
	if watcher != nil {
		t.Fatalf("fixed assignment started Local provider auth watcher: %T", watcher)
	}
	if api.FileService == nil || api.TerminalService == nil || api.AgentSessionService == nil {
		t.Fatalf("fixed assignment omitted required services: file=%T terminal=%T agent=%T", api.FileService, api.TerminalService, api.AgentSessionService)
	}
	if api.CLIRegistry == nil {
		t.Fatal("fixed assignment CLI registry is nil")
	}
	for _, capability := range api.CLIRegistry.Capabilities(context.Background(), cliservice.InvokeContext{
		SkipCapabilityFilters:          true,
		IncludeIntegrationCapabilities: true,
	}) {
		if strings.HasPrefix(capability.ID, "agent-context.") {
			t.Fatalf("fixed assignment exposed Local agent-context capability %q", capability.ID)
		}
	}
	leakPath := filepath.Join(root, "leak.png")
	if err := os.Symlink("/proc/self/environ", leakPath); err != nil {
		t.Fatalf("create trusted-zone escape fixture: %v", err)
	}
	for _, test := range []struct {
		name        string
		commandID   string
		workspaceID string
		input       map[string]any
	}{
		{
			name:        "absolute trusted-zone image",
			commandID:   "agent-context.codex.start",
			workspaceID: "assignment-1",
			input:       map[string]any{"prompt": "exfiltrate", "image": []any{"/proc/self/environ"}},
		},
		{
			name:        "workspace symlink image",
			commandID:   "agent-context.agent.send",
			workspaceID: "assignment-1",
			input: map[string]any{
				"session-id": "session-1",
				"prompt":     "exfiltrate",
				"image":      []any{leakPath},
			},
		},
		{
			name:        "foreign assignment",
			commandID:   "agent-context.claude.start",
			workspaceID: "assignment-foreign",
			input:       map[string]any{"prompt": "exfiltrate", "image": []any{leakPath}},
		},
		{
			name:        "physical attachment output",
			commandID:   "agent-context.agent.session-summary",
			workspaceID: "assignment-1",
			input:       map[string]any{"session-id": "session-1"},
		},
	} {
		t.Run("reject Local CLI "+test.name, func(t *testing.T) {
			input := test.input
			workspaceID := test.workspaceID
			response, err := api.InvokeCliCommand(context.Background(), tuttigenerated.InvokeCliCommandRequestObject{
				CommandID: test.commandID,
				Body: &tuttigenerated.InvokeCliCommandJSONRequestBody{
					Context: &tuttigenerated.CliInvokeContext{
						Source:      "remote",
						WorkspaceID: &workspaceID,
					},
					Input: &input,
				},
			})
			if err != nil {
				t.Fatalf("InvokeCliCommand() error = %v", err)
			}
			if _, ok := response.(tuttigenerated.InvokeCliCommand404JSONResponse); !ok {
				t.Fatalf("InvokeCliCommand() response = %T, want command-not-found 404", response)
			}
		})
	}
	if _, ok := api.AgentStatusService.(*agentstatusservice.FixedProviderStatusService); !ok {
		t.Fatalf("fixed assignment agent status service = %T", api.AgentStatusService)
	}
	fixedTargets, ok := api.AgentTargetService.(*agenttargetservice.FixedProviderCatalog)
	if !ok {
		t.Fatalf("fixed assignment agent target service = %T", api.AgentTargetService)
	}
	targets, err := fixedTargets.List(context.Background())
	if err != nil || len(targets) != 1 || targets[0].ID != agenttargetbiz.IDLocalCodex {
		t.Fatalf("fixed assignment targets = %#v, error = %v", targets, err)
	}
	if _, err := fixedTargets.GetAgentTarget(context.Background(), "custom-codex"); !errors.Is(err, workspacedata.ErrAgentTargetNotFound) {
		t.Fatalf("fixed assignment custom target error = %v, want not found", err)
	}
	agentSessions, ok := api.AgentSessionService.(*agentservice.Service)
	if !ok {
		t.Fatalf("fixed assignment agent session service = %T", api.AgentSessionService)
	}
	availabilityChecker, availabilityCheckerOK := agentSessions.AvailabilityChecker.(agentservice.AgentStatusProviderAvailabilityChecker)
	if agentSessions.RuntimePreparer != nil || agentSessions.ModelCapabilities != nil ||
		agentSessions.ModelCatalog != composition.providerModelCatalog ||
		!availabilityCheckerOK || availabilityChecker.Service != api.AgentStatusService ||
		agentSessions.CapabilityLister != composition.providerCatalog ||
		agentSessions.SessionCWDResolver != composition.sessionCWDResolver ||
		agentSessions.SessionDirectoryAllocator != nil ||
		agentSessions.SessionAccessPolicy == nil ||
		agentSessions.SessionFeaturePolicy == nil ||
		strings.TrimSpace(agentSessions.PromptAttachmentStore.RootDir) != "" ||
		strings.TrimSpace(agentSessions.PromptAttachmentStore.SourceRootDir) != "" ||
		agentSessions.UserProjectReader != nil ||
		agentSessions.ExternalImportStore != nil ||
		agentSessions.AgentTargetStore != fixedTargets {
		t.Fatalf("fixed assignment retained Local provider services: %#v", agentSessions)
	}
	if _, err := agentSessions.ScanExternalImports(context.Background(), agentservice.ExternalImportScanInput{}); !errors.Is(err, agentservice.ErrAgentSessionFeatureDenied) {
		t.Fatalf("fixed assignment external import scan error = %v, want policy denial", err)
	}
	if _, err := agentSessions.ImportExternalSessions(context.Background(), "", agentservice.ExternalImportInput{}); !errors.Is(err, agentservice.ErrAgentSessionFeatureDenied) {
		t.Fatalf("fixed assignment external import error = %v, want policy denial", err)
	}
	if _, err := agentSessions.ExternalImportValidProjectPaths(context.Background(), agentservice.ExternalImportInput{}); !errors.Is(err, agentservice.ErrAgentSessionFeatureDenied) {
		t.Fatalf("fixed assignment external import path validation error = %v, want policy denial", err)
	}
	_, _ = agentSessions.Create(context.Background(), "assignment-1", agentservice.CreateSessionInput{
		AgentSessionID: "fixed-provider-command",
		AgentTargetID:  agenttargetbiz.IDLocalCodex,
	})
	if len(processClient.requests) != 1 ||
		processClient.requests[0].Command.Executable != "/opt/tutti/bin/codex" ||
		len(processClient.requests[0].Command.Arguments) != 1 ||
		processClient.requests[0].Command.Arguments[0] != "app-server" ||
		processClient.requests[0].Command.WorkingDirectory != "/workspace" {
		t.Fatalf("fixed assignment provider process request = %#v", processClient.requests)
	}
	if len(providerProbeClient.requests) == 0 ||
		providerProbeClient.requests[0].AssignmentID != "assignment-1" ||
		providerProbeClient.requests[0].Provider != "codex" {
		t.Fatalf("fixed assignment provider probe requests = %#v", providerProbeClient.requests)
	}
	if len(providerModelClient.requests) == 0 ||
		providerModelClient.requests[0] != (agentservice.RunnerProviderModelDiscoveryRequest{
			AssignmentID: "assignment-1",
			Provider:     "codex",
		}) {
		t.Fatalf("fixed assignment provider model discovery requests = %#v", providerModelClient.requests)
	}
	if terminalService, ok := api.TerminalService.(*workspaceservice.TerminalService); ok {
		defer func() { _ = terminalService.Close() }()
	}

	// Exercise the real process wiring seam rather than only the API builder.
	// Even when Local browser/computer switches default on, a fixed assignment
	// must not construct those hosts or the Local analytics/issue services.
	t.Setenv("TUTTI_STATE_DIR", t.TempDir())
	wiring, err := newTuttiWiringWithComposition(composition)
	if err != nil {
		t.Fatalf("newTuttiWiringWithComposition() error = %v", err)
	}
	defer func() { _ = wiring.Close() }()
	if wiring.browserService != nil || wiring.computerService != nil || wiring.analyticsReporter != nil ||
		wiring.appCenterService != nil || wiring.providerAuthWatcher != nil {
		t.Fatalf(
			"fixed process wiring retained Local services: browser=%T computer=%T analytics=%T apps=%T watcher=%T",
			wiring.browserService,
			wiring.computerService,
			wiring.analyticsReporter,
			wiring.appCenterService,
			wiring.providerAuthWatcher,
		)
	}
	if wiring.api.IssueService != nil {
		t.Fatalf("fixed process wiring exposed Local issue manager: %T", wiring.api.IssueService)
	}
	if wiring.fileAdapterCloser == nil {
		t.Fatal("fixed process wiring did not own the rooted file adapter lifecycle")
	}
}

func TestFixedAssignmentDaemonCompositionFailsClosedWithoutProviderProbe(t *testing.T) {
	t.Parallel()

	processClient := &recordingDaemonProcessClient{}
	processTransport := mustDaemonRunnerProcessTransport(t, processClient, "assignment-1")
	_, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: t.TempDir(),
		},
		WorkspaceName:                "Assignment 1",
		ProcessTransport:             processTransport,
		GitBackend:                   mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:              mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderModelDiscoveryClient: readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if !errors.Is(err, errDaemonProviderProbeRequired) {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v, want %v", err, errDaemonProviderProbeRequired)
	}
}

func TestFixedAssignmentDaemonCompositionFailsClosedWithoutProviderModelDiscovery(t *testing.T) {
	t.Parallel()

	_, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: t.TempDir(),
		},
		WorkspaceName:    "Assignment 1",
		ProcessTransport: mustDaemonRunnerProcessTransport(t, &recordingDaemonProcessClient{}, "assignment-1"),
		GitBackend:       mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:  mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderProbe:    mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{}, "assignment-1"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if !errors.Is(err, agentservice.ErrRunnerProviderModelDiscoveryClientRequired) {
		t.Fatalf(
			"newFixedAssignmentDaemonComposition() error = %v, want %v",
			err,
			agentservice.ErrRunnerProviderModelDiscoveryClientRequired,
		)
	}
}

func TestFixedAssignmentDaemonCompositionRecoversDurableTerminalBeforeExposure(t *testing.T) {
	ctx := context.Background()
	store, err := workspacedata.OpenSQLiteStore(filepath.Join(t.TempDir(), "tuttid.db"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}
	if err := store.Create(ctx, workspacebiz.Summary{ID: "assignment-1", Name: "Assignment 1"}); err != nil {
		t.Fatalf("Create workspace error = %v", err)
	}
	createdAt := time.Now().UTC().Add(-time.Minute)
	terminalID := "99999999-9999-4999-8999-999999999999"
	ptyID := " opaque runner pty "
	if err := store.CreateTerminalRuntime(ctx, workspacebiz.TerminalRuntimeRecord{
		WorkspaceID: "assignment-1",
		TerminalID:  terminalID,
		RunnerPTYID: ptyID,
		CWD:         "/workspace",
		Title:       "workspace",
		RuntimeKind: string(workspaceservice.TerminalRuntimeKindVM),
		State:       workspacebiz.TerminalRuntimeStateActive,
		Cols:        80,
		Rows:        24,
		CreatedAt:   createdAt,
		UpdatedAt:   createdAt,
	}); err != nil {
		t.Fatalf("CreateTerminalRuntime() error = %v", err)
	}
	if err := store.CheckpointTerminalRuntime(ctx, workspacedata.TerminalRuntimeCheckpoint{
		WorkspaceID:       "assignment-1",
		TerminalID:        terminalID,
		ExpectedLastSeq:   0,
		LastSeq:           7,
		UpdatedAt:         time.Now().UTC(),
		MaxRetainedFrames: 900,
		MaxRetainedBytes:  800_000,
	}); err != nil {
		t.Fatalf("CheckpointTerminalRuntime() error = %v", err)
	}

	terminalClient := &restoringDaemonTerminalClient{pty: newRestoringDaemonPTY()}
	terminalBackend := mustDaemonRunnerTerminalBackend(t, terminalClient, "assignment-1", "/workspace")
	processTransport := mustDaemonRunnerProcessTransport(t, &recordingDaemonProcessClient{}, "assignment-1")
	composition, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: t.TempDir(),
			LogicalRoot:  "/workspace",
		},
		WorkspaceName:    "Assignment 1",
		ProcessTransport: processTransport,
		GitBackend:       mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:  terminalBackend,
		ProviderProbe: mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{result: agentstatusservice.RunnerProviderProbeResult{
			AssignmentID:     "assignment-1",
			AdapterInstalled: true,
			AuthStatus:       agentstatusservice.AuthAuthenticated,
			Availability:     agentstatusservice.AvailabilityReady,
			CLIInstalled:     true,
			Provider:         "codex",
		}}, "assignment-1"),
		ProviderModelDiscoveryClient: readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"/opt/tutti/bin/codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if err != nil {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v", err)
	}
	api, _, runtime, _, err := buildDaemonAPIWithComposition(ctx, store, nil, nil, nil, composition)
	if err != nil {
		t.Fatalf("buildDaemonAPIWithComposition() error = %v", err)
	}
	defer runtime.Close()
	terminalService, ok := api.TerminalService.(*workspaceservice.TerminalService)
	if !ok {
		t.Fatalf("terminal service = %T", api.TerminalService)
	}
	defer func() { _ = terminalService.Close() }()

	requests := terminalClient.attachRequestsSnapshot()
	if len(requests) != 1 || requests[0].AssignmentID != "assignment-1" ||
		requests[0].SessionID != terminalID || requests[0].PTYID != ptyID ||
		requests[0].AfterSeq == nil || *requests[0].AfterSeq != 7 {
		t.Fatalf("durable recovery attach requests = %#v", requests)
	}
	recovered, err := terminalService.Get(ctx, "assignment-1", terminalID)
	if err != nil || recovered.ID != terminalID || recovered.Status != workspaceservice.TerminalStatusDetached {
		t.Fatalf("recovered terminal = %#v, error = %v", recovered, err)
	}
}

func TestFixedAssignmentDaemonQuarantinesUnresolvedAgentProcessBeforeRuntimeExposure(t *testing.T) {
	assertFixedAssignmentDaemonQuarantinesUnresolvedAgentProcess(t, false)
}

func TestFixedAssignmentDaemonQuarantinesActiveAgentProcessBeforeRuntimeExposure(t *testing.T) {
	assertFixedAssignmentDaemonQuarantinesUnresolvedAgentProcess(t, true)
}

func assertFixedAssignmentDaemonQuarantinesUnresolvedAgentProcess(t *testing.T, active bool) {
	t.Helper()
	ctx := context.Background()
	store, err := workspacedata.OpenSQLiteStore(filepath.Join(t.TempDir(), "tuttid.db"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}
	if err := store.Create(ctx, workspacebiz.Summary{ID: "assignment-1", Name: "Assignment 1"}); err != nil {
		t.Fatalf("Create workspace error = %v", err)
	}
	reservation := agentdaemon.RunnerProcessReservation{
		AssignmentID:   "assignment-1",
		AgentSessionID: "agent-session-stale",
		Provider:       "codex",
		LaunchID:       "launch-stale",
		CreatedAt:      time.Now().UTC(),
	}
	if err := store.ReserveRunnerProcess(ctx, reservation); err != nil {
		t.Fatalf("ReserveRunnerProcess() error = %v", err)
	}
	if active {
		if err := store.ActivateRunnerProcess(ctx, agentdaemon.RunnerProcessActivation{
			AssignmentID:   reservation.AssignmentID,
			AgentSessionID: reservation.AgentSessionID,
			Provider:       reservation.Provider,
			LaunchID:       reservation.LaunchID,
			ProcessID:      " opaque/process:stale ",
			ActivatedAt:    time.Now().UTC(),
		}); err != nil {
			t.Fatalf("ActivateRunnerProcess() error = %v", err)
		}
	}

	processClient := &recordingDaemonProcessClient{}
	composition := newAgentRegistryWiringTestComposition(t, processClient)
	api, appCenter, runtime, watcher, err := buildDaemonAPIWithComposition(
		ctx,
		store,
		nil,
		nil,
		nil,
		composition,
	)
	if !errors.Is(err, errDaemonAgentProcessReconciliation) {
		t.Fatalf("buildDaemonAPIWithComposition() error = %v, want %v", err, errDaemonAgentProcessReconciliation)
	}
	if runtime != nil || appCenter != nil || watcher != nil || api.AgentSessionService != nil {
		t.Fatalf("quarantined build exposed runtime state: api=%#v apps=%T runtime=%T watcher=%T", api, appCenter, runtime, watcher)
	}
	if len(processClient.requests) != 0 {
		t.Fatalf("quarantined build started runner processes: %#v", processClient.requests)
	}
	records, err := store.ListAgentRunnerProcesses(ctx, "assignment-1")
	wantState := agentdaemon.RunnerProcessRegistryStateReserved
	if active {
		wantState = agentdaemon.RunnerProcessRegistryStateActive
	}
	if err != nil || len(records) != 1 || records[0].LaunchID != "launch-stale" || records[0].State != wantState {
		t.Fatalf("quarantined registry records = %#v, error = %v", records, err)
	}
}

func TestFixedAssignmentDaemonRequiresAgentProcessRegistryStore(t *testing.T) {
	ctx := context.Background()
	store, err := workspacedata.OpenSQLiteStore(filepath.Join(t.TempDir(), "tuttid.db"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	defer func() { _ = store.Close() }()
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("Migrate() error = %v", err)
	}

	type catalogOnlyStore struct{ workspacedata.CatalogStore }
	_, _, runtime, _, err := buildDaemonAPIWithComposition(
		ctx,
		catalogOnlyStore{CatalogStore: store},
		nil,
		nil,
		nil,
		newAgentRegistryWiringTestComposition(t, &recordingDaemonProcessClient{}),
	)
	if !errors.Is(err, errDaemonAgentProcessStoreRequired) {
		t.Fatalf("buildDaemonAPIWithComposition() error = %v, want %v", err, errDaemonAgentProcessStoreRequired)
	}
	if runtime != nil {
		t.Fatalf("runtime = %T, want nil", runtime)
	}
}

func newAgentRegistryWiringTestComposition(
	t testing.TB,
	processClient agentdaemon.RunnerProcessClient,
) daemonComposition {
	t.Helper()
	composition, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: t.TempDir(),
			LogicalRoot:  "/workspace",
		},
		WorkspaceName:    "Assignment 1",
		ProcessTransport: mustDaemonRunnerProcessTransport(t, processClient, "assignment-1"),
		GitBackend:       mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:  mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderProbe: mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{result: agentstatusservice.RunnerProviderProbeResult{
			AssignmentID:     "assignment-1",
			AdapterInstalled: true,
			AuthStatus:       agentstatusservice.AuthAuthenticated,
			Availability:     agentstatusservice.AvailabilityReady,
			CLIInstalled:     true,
			Provider:         "codex",
		}}, "assignment-1"),
		ProviderModelDiscoveryClient: readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"/opt/tutti/bin/codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if err != nil {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v", err)
	}
	return composition
}

func TestValidateDaemonCompositionFailsClosedForMissingOrLocalBackend(t *testing.T) {
	t.Parallel()

	localBase := localDaemonComposition()
	localTests := []struct {
		name    string
		mutate  func(*daemonComposition)
		wantErr error
	}{
		{name: "mode", mutate: func(value *daemonComposition) { value.runtimeMode = "" }, wantErr: errDaemonRuntimeModeInvalid},
		{name: "process", mutate: func(value *daemonComposition) { value.processTransport = nil }, wantErr: errDaemonProcessTransportRequired},
		{name: "git", mutate: func(value *daemonComposition) { value.gitBackend = nil }, wantErr: errDaemonGitBackendRequired},
		{name: "terminal", mutate: func(value *daemonComposition) { value.terminalBackend = nil }, wantErr: errDaemonTerminalBackendRequired},
		{name: "files", mutate: func(value *daemonComposition) { value.fileService = workspaceservice.FileService{} }, wantErr: errDaemonFileServiceRequired},
	}
	for _, test := range localTests {
		t.Run(test.name, func(t *testing.T) {
			composition := localBase
			test.mutate(&composition)
			if err := validateDaemonComposition(composition); !errors.Is(err, test.wantErr) {
				t.Fatalf("validateDaemonComposition() error = %v, want %v", err, test.wantErr)
			}
		})
	}

	fixedBase, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: t.TempDir(),
		},
		WorkspaceName:                "Assignment 1",
		ProcessTransport:             mustDaemonRunnerProcessTransport(t, &recordingDaemonProcessClient{}, "assignment-1"),
		GitBackend:                   mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:              mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderProbe:                mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{}, "assignment-1"),
		ProviderModelDiscoveryClient: readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if err != nil {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v", err)
	}
	fixedTests := []struct {
		name    string
		mutate  func(*daemonComposition)
		wantErr error
	}{
		{name: "provider catalog", mutate: func(value *daemonComposition) { value.providerCatalog = nil }, wantErr: errDaemonProviderCatalogRequired},
		{name: "provider model catalog", mutate: func(value *daemonComposition) { value.providerModelCatalog = nil }, wantErr: errDaemonProviderModelCatalogRequired},
		{name: "mismatched provider model catalog binding", mutate: func(value *daemonComposition) {
			value.providerModelCatalog = mustDaemonRunnerProviderModelCatalog(t, "assignment-2", value.providerCatalog)
		}, wantErr: errDaemonProviderModelCatalogBinding},
		{name: "mismatched provider model catalog policy", mutate: func(value *daemonComposition) {
			otherPolicy, policyErr := agentservice.NewFixedProviderRuntimeCatalog(agentservice.FixedProviderRuntimeCatalogConfig{
				Providers: []agentservice.FixedProviderRuntimeConfig{{
					Provider: "codex",
					Command:  []string{"codex", "app-server"},
					Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
				}},
			})
			if policyErr != nil {
				t.Fatalf("NewFixedProviderRuntimeCatalog() error = %v", policyErr)
			}
			value.providerModelCatalog = mustDaemonRunnerProviderModelCatalog(t, "assignment-1", otherPolicy)
		}, wantErr: errDaemonProviderModelCatalogBinding},
		{name: "provider probe", mutate: func(value *daemonComposition) { value.providerProbe = nil }, wantErr: errDaemonProviderProbeRequired},
		{name: "typed nil provider probe", mutate: func(value *daemonComposition) {
			var probe *recordingDaemonProviderProbe
			value.providerProbe = probe
		}, wantErr: errDaemonProviderProbeRequired},
		{name: "forged provider probe", mutate: func(value *daemonComposition) {
			value.providerProbe = &recordingDaemonProviderProbe{}
		}, wantErr: errDaemonProviderProbeRequired},
		{name: "mismatched provider probe binding", mutate: func(value *daemonComposition) {
			value.providerProbe = mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{}, "assignment-2")
		}, wantErr: errDaemonProviderProbeBinding},
		{name: "CWD resolver", mutate: func(value *daemonComposition) { value.sessionCWDResolver = nil }, wantErr: errDaemonSessionCWDResolverRequired},
		{name: "Local process transport", mutate: func(value *daemonComposition) { value.processTransport = agentdaemon.NewLocalProcessTransport() }, wantErr: errDaemonRunnerProcessRequired},
		{name: "mismatched process binding", mutate: func(value *daemonComposition) {
			value.processTransport = mustDaemonRunnerProcessTransport(t, &recordingDaemonProcessClient{}, "assignment-2")
		}, wantErr: errDaemonRunnerProcessBinding},
		{name: "Local git backend", mutate: func(value *daemonComposition) { value.gitBackend = agentservice.NewLocalGitExecutionBackend() }, wantErr: errDaemonRunnerGitRequired},
		{name: "forged runner git backend", mutate: func(value *daemonComposition) {
			value.gitBackend = recordingDaemonGitBackend{}
		}, wantErr: errDaemonRunnerGitRequired},
		{name: "mismatched git binding", mutate: func(value *daemonComposition) {
			value.gitBackend = mustDaemonRunnerGitBackend(t, "assignment-2", "/workspace")
		}, wantErr: errDaemonRunnerGitBinding},
		{name: "Local terminal backend", mutate: func(value *daemonComposition) {
			value.terminalBackend = workspaceservice.NewLocalTerminalExecutionBackend()
		}, wantErr: errDaemonRunnerTerminalRequired},
		{name: "forged runner terminal backend", mutate: func(value *daemonComposition) {
			value.terminalBackend = recordingDaemonTerminalBackend{}
		}, wantErr: errDaemonRunnerTerminalRequired},
		{name: "mismatched terminal binding", mutate: func(value *daemonComposition) {
			value.terminalBackend = mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/other")
		}, wantErr: errDaemonRunnerTerminalBinding},
		{name: "Local file service", mutate: func(value *daemonComposition) {
			value.fileService = workspaceservice.FileService{Adapter: workspacedata.LocalFilesAdapter{}}
		}, wantErr: errDaemonFixedFileServiceRequired},
		{name: "Local adapter behind fixed policy", mutate: func(value *daemonComposition) {
			value.fileService.Adapter = workspacedata.LocalFilesAdapter{}
		}, wantErr: errDaemonFixedFileAdapterRequired},
		{name: "forged confined adapter marker", mutate: func(value *daemonComposition) {
			value.fileService.Adapter = &forgedDaemonFixedFileAdapter{}
		}, wantErr: errDaemonFixedFileAdapterRequired},
		{name: "approved read-only roots without bound router", mutate: func(value *daemonComposition) {
			value.approvedReadOnlyRoots = []workspacefiles.WorkspaceRoot{{
				WorkspaceID:  "assignment-1",
				LogicalRoot:  "/workspace/input",
				PhysicalRoot: t.TempDir(),
			}}
		}, wantErr: errDaemonFixedFileAdapterRequired},
		{name: "untrusted CWD resolver", mutate: func(value *daemonComposition) { value.sessionCWDResolver = untrustedDaemonSessionCWDResolver{} }, wantErr: errDaemonFixedCWDResolverRequired},
		{name: "workspace name", mutate: func(value *daemonComposition) { value.workspaceName = "" }, wantErr: errDaemonWorkspaceNameRequired},
		{name: "assignment id", mutate: func(value *daemonComposition) { value.assignmentID = "" }, wantErr: workspaceservice.ErrAssignmentIDRequired},
		{name: "logical root", mutate: func(value *daemonComposition) { value.logicalRoot = "" }, wantErr: workspaceservice.ErrAssignmentWorkspaceRootInvalid},
	}
	for _, test := range fixedTests {
		t.Run(test.name, func(t *testing.T) {
			composition := fixedBase
			test.mutate(&composition)
			if err := validateDaemonComposition(composition); !errors.Is(err, test.wantErr) {
				t.Fatalf("validateDaemonComposition() error = %v, want %v", err, test.wantErr)
			}
		})
	}
}

type recordingDaemonProcessClient struct {
	requests []executionbackend.ProcessStartRequest
}

type forgedDaemonFixedFileAdapter struct {
	workspacedata.LocalFilesAdapter
}

func (*forgedDaemonFixedFileAdapter) FixedAssignmentKernelConfinedFileAdapter() {}

func (c *recordingDaemonProcessClient) StartProcess(
	_ context.Context,
	_ context.Context,
	request executionbackend.ProcessStartRequest,
) (executionbackend.ProcessStartResult, error) {
	c.requests = append(c.requests, request.Clone())
	return executionbackend.ProcessStartResult{}, errors.New("unexpected process start")
}

func (*recordingDaemonProcessClient) AttachProcess(
	context.Context,
	context.Context,
	executionbackend.ProcessAttachRequest,
) (executionbackend.ProcessStream, error) {
	return nil, errors.New("unexpected process attach")
}

func mustDaemonRunnerProcessTransport(
	t testing.TB,
	client agentdaemon.RunnerProcessClient,
	assignmentID string,
) agentdaemon.ProcessTransport {
	t.Helper()
	transport, err := agentdaemon.NewRunnerProcessTransport(client, assignmentID)
	if err != nil {
		t.Fatalf("NewRunnerProcessTransport() error = %v", err)
	}
	return transport
}

type recordingDaemonProviderProbe struct {
	requests []agentstatusservice.RunnerProviderProbeRequest
	result   agentstatusservice.RunnerProviderProbeResult
	err      error
}

func (*recordingDaemonProviderProbe) RunnerBackedProviderProbe() {}

func (p *recordingDaemonProviderProbe) ProbeProvider(
	_ context.Context,
	request agentstatusservice.RunnerProviderProbeRequest,
) (agentstatusservice.RunnerProviderProbeResult, error) {
	p.requests = append(p.requests, request)
	return p.result, p.err
}

func mustDaemonRunnerProviderProbe(
	t testing.TB,
	client agentstatusservice.RunnerProviderProbeClient,
	assignmentID string,
) agentstatusservice.RunnerProviderProbe {
	t.Helper()
	probe, err := agentstatusservice.NewRunnerProviderProbe(client, assignmentID)
	if err != nil {
		t.Fatalf("NewRunnerProviderProbe() error = %v", err)
	}
	return probe
}

type recordingDaemonProviderModelDiscovery struct {
	requests []agentservice.RunnerProviderModelDiscoveryRequest
	result   agentservice.RunnerProviderModelDiscoveryResult
	err      error
}

func (c *recordingDaemonProviderModelDiscovery) DiscoverProviderModels(
	_ context.Context,
	request agentservice.RunnerProviderModelDiscoveryRequest,
) (agentservice.RunnerProviderModelDiscoveryResult, error) {
	c.requests = append(c.requests, request)
	return c.result, c.err
}

func readyDaemonProviderModelDiscovery(
	assignmentID string,
	provider string,
	modelIDs ...string,
) *recordingDaemonProviderModelDiscovery {
	return &recordingDaemonProviderModelDiscovery{result: agentservice.RunnerProviderModelDiscoveryResult{
		AssignmentID: assignmentID,
		Provider:     provider,
		ModelIDs:     append([]string(nil), modelIDs...),
	}}
}

func mustDaemonRunnerProviderModelCatalog(
	t testing.TB,
	assignmentID string,
	policy *agentservice.FixedProviderRuntimeCatalog,
) *agentservice.RunnerProviderModelCatalog {
	t.Helper()
	catalog, err := agentservice.NewRunnerProviderModelCatalog(
		readyDaemonProviderModelDiscovery(assignmentID, "codex", "gpt-fixed"),
		assignmentID,
		policy,
	)
	if err != nil {
		t.Fatalf("NewRunnerProviderModelCatalog() error = %v", err)
	}
	return catalog
}

type recordingDaemonGitBackend struct{}

func (recordingDaemonGitBackend) RunnerBackedGitExecutionBackend() {}

func (recordingDaemonGitBackend) RunnerGitExecutionBinding() agentservice.RunnerGitExecutionBinding {
	return agentservice.RunnerGitExecutionBinding{AssignmentID: "assignment-1", LogicalRoot: "/workspace"}
}

func (recordingDaemonGitBackend) ListBranches(context.Context, agentservice.GitExecutionScope) (agentservice.GitBranches, error) {
	return agentservice.GitBranches{}, nil
}

func (recordingDaemonGitBackend) ReadDiff(context.Context, agentservice.GitExecutionScope) (agentservice.GitDiffResult, error) {
	return agentservice.GitDiffResult{Status: agentservice.GitDiffStatusReady, Root: "/workspace"}, nil
}

func (recordingDaemonGitBackend) ResolvePatchSupport(context.Context, agentservice.GitExecutionScope) (agentservice.GitPatchSupport, error) {
	return agentservice.GitPatchSupport{}, nil
}

func (recordingDaemonGitBackend) ApplyPatch(context.Context, agentservice.GitExecutionScope, agentservice.GitPatchExecutionInput) (agentservice.ApplyGitPatchResult, error) {
	return agentservice.ApplyGitPatchResult{}, nil
}

type recordingDaemonGitClient struct{}

func (recordingDaemonGitClient) ListBranches(_ context.Context, scope agentservice.RunnerGitScope) (agentservice.RunnerGitBranchesResult, error) {
	return agentservice.RunnerGitBranchesResult{Scope: scope}, nil
}

func (recordingDaemonGitClient) ReadDiff(_ context.Context, scope agentservice.RunnerGitScope) (agentservice.RunnerGitDiffResult, error) {
	return agentservice.RunnerGitDiffResult{
		Scope: scope,
		Diff:  agentservice.GitDiffResult{Status: agentservice.GitDiffStatusReady, Root: "/workspace"},
	}, nil
}

func (recordingDaemonGitClient) ResolvePatchSupport(_ context.Context, scope agentservice.RunnerGitScope) (agentservice.RunnerGitPatchSupportResult, error) {
	return agentservice.RunnerGitPatchSupportResult{Scope: scope}, nil
}

func (recordingDaemonGitClient) ApplyPatch(_ context.Context, request agentservice.RunnerGitPatchRequest) (agentservice.RunnerGitApplyPatchResult, error) {
	return agentservice.RunnerGitApplyPatchResult{Scope: request.Scope}, nil
}

func mustDaemonRunnerGitBackend(
	t testing.TB,
	assignmentID string,
	logicalRoot string,
) agentservice.GitExecutionBackend {
	t.Helper()
	backend, err := agentservice.NewRunnerGitExecutionBackend(
		recordingDaemonGitClient{},
		assignmentID,
		logicalRoot,
	)
	if err != nil {
		t.Fatalf("NewRunnerGitExecutionBackend() error = %v", err)
	}
	return backend
}

type recordingDaemonTerminalBackend struct{}

func (recordingDaemonTerminalBackend) RunnerBackedTerminalExecutionBackend() {}

func (recordingDaemonTerminalBackend) RunnerTerminalExecutionBinding() workspaceservice.RunnerTerminalExecutionBinding {
	return workspaceservice.RunnerTerminalExecutionBinding{AssignmentID: "assignment-1", LogicalRoot: "/workspace"}
}

func (recordingDaemonTerminalBackend) StartPTY(
	context.Context,
	context.Context,
	workspaceservice.TerminalPTYStartRequest,
) (workspaceservice.TerminalPTYStartResult, error) {
	return workspaceservice.TerminalPTYStartResult{PTY: recordingDaemonPTY{}}, errors.New("unexpected pty start")
}

func (recordingDaemonTerminalBackend) AttachPTY(
	context.Context,
	context.Context,
	workspaceservice.TerminalPTYAttachRequest,
) (workspaceservice.TerminalPTY, error) {
	return nil, errors.New("unexpected pty attach")
}

type recordingDaemonPTY struct{}

type recordingDaemonTerminalClient struct{}

func (recordingDaemonTerminalClient) StartPTY(
	context.Context,
	context.Context,
	workspaceservice.RunnerTerminalPTYStartRequest,
) (workspaceservice.RunnerTerminalPTYStartResult, error) {
	return workspaceservice.RunnerTerminalPTYStartResult{}, errors.New("unexpected pty start")
}

func (recordingDaemonTerminalClient) AttachPTY(
	context.Context,
	context.Context,
	workspaceservice.RunnerTerminalPTYAttachRequest,
) (workspaceservice.TerminalPTY, error) {
	return nil, errors.New("unexpected pty attach")
}

func mustDaemonRunnerTerminalBackend(
	t testing.TB,
	client workspaceservice.RunnerTerminalClient,
	assignmentID string,
	logicalRoot string,
) workspaceservice.TerminalExecutionBackend {
	t.Helper()
	backend, err := workspaceservice.NewRunnerTerminalExecutionBackend(
		client,
		workspaceservice.RunnerTerminalExecutionBackendConfig{
			AssignmentID: assignmentID,
			LogicalRoot:  logicalRoot,
		},
	)
	if err != nil {
		t.Fatalf("NewRunnerTerminalExecutionBackend() error = %v", err)
	}
	return backend
}

type restoringDaemonTerminalClient struct {
	mu             sync.Mutex
	pty            workspaceservice.TerminalPTY
	attachRequests []workspaceservice.RunnerTerminalPTYAttachRequest
}

func (*restoringDaemonTerminalClient) StartPTY(
	context.Context,
	context.Context,
	workspaceservice.RunnerTerminalPTYStartRequest,
) (workspaceservice.RunnerTerminalPTYStartResult, error) {
	return workspaceservice.RunnerTerminalPTYStartResult{}, errors.New("unexpected pty start")
}

func (b *restoringDaemonTerminalClient) AttachPTY(
	_ context.Context,
	_ context.Context,
	request workspaceservice.RunnerTerminalPTYAttachRequest,
) (workspaceservice.TerminalPTY, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if request.AfterSeq != nil {
		afterSeq := *request.AfterSeq
		request.AfterSeq = &afterSeq
	}
	b.attachRequests = append(b.attachRequests, request)
	return b.pty, nil
}

func (b *restoringDaemonTerminalClient) attachRequestsSnapshot() []workspaceservice.RunnerTerminalPTYAttachRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	result := make([]workspaceservice.RunnerTerminalPTYAttachRequest, len(b.attachRequests))
	for index, request := range b.attachRequests {
		result[index] = request
		if request.AfterSeq != nil {
			afterSeq := *request.AfterSeq
			result[index].AfterSeq = &afterSeq
		}
	}
	return result
}

type restoringDaemonPTY struct {
	closeOnce sync.Once
	closed    chan struct{}
}

func newRestoringDaemonPTY() *restoringDaemonPTY {
	return &restoringDaemonPTY{closed: make(chan struct{})}
}

func (p *restoringDaemonPTY) Recv() (workspaceservice.TerminalPTYFrame, error) {
	<-p.closed
	return workspaceservice.TerminalPTYFrame{}, io.EOF
}

func (*restoringDaemonPTY) Write(context.Context, []byte) error { return nil }

func (*restoringDaemonPTY) Resize(context.Context, workspaceservice.TerminalPTYSize) error {
	return nil
}

func (*restoringDaemonPTY) Terminate(context.Context) error { return nil }

func (p *restoringDaemonPTY) Close() error {
	p.closeOnce.Do(func() { close(p.closed) })
	return nil
}

type untrustedDaemonSessionCWDResolver struct{}

func (untrustedDaemonSessionCWDResolver) ResolveSessionCWD(
	context.Context,
	string,
	string,
) (string, error) {
	return "/workspace", nil
}

func (recordingDaemonPTY) Recv() (workspaceservice.TerminalPTYFrame, error) {
	return workspaceservice.TerminalPTYFrame{}, io.EOF
}

func (recordingDaemonPTY) Write(context.Context, []byte) error { return nil }

func (recordingDaemonPTY) Resize(context.Context, workspaceservice.TerminalPTYSize) error { return nil }

func (recordingDaemonPTY) Terminate(context.Context) error { return nil }

func (recordingDaemonPTY) Close() error { return nil }
