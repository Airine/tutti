package agent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
	agentsidecarservice "github.com/tutti-os/tutti/services/tuttid/service/agentsidecar"
)

func TestFixedAssignmentSessionFeaturePolicyRejectsCreateBeforeSideEffects(t *testing.T) {
	t.Parallel()

	enabled := true
	tests := []struct {
		name    string
		feature AgentSessionFeature
		mutate  func(*CreateSessionInput)
	}{
		{
			name:    "browser use",
			feature: AgentSessionFeatureBrowserUse,
			mutate:  func(input *CreateSessionInput) { input.BrowserUse = &enabled },
		},
		{
			name:    "computer use",
			feature: AgentSessionFeatureComputerUse,
			mutate:  func(input *CreateSessionInput) { input.ComputerUse = &enabled },
		},
		{
			name:    "extra skills",
			feature: AgentSessionFeatureExtraSkills,
			mutate: func(input *CreateSessionInput) {
				input.ExtraSkills = []SessionSkillBundle{{Name: "host-skill"}}
			},
		},
		{
			name:    "inline prompt image",
			feature: AgentSessionFeatureImageInput,
			mutate: func(input *CreateSessionInput) {
				input.InitialContent = []PromptContentBlock{{
					Type:     "image",
					MimeType: "image/png",
					Data:     "aW1hZ2U=",
				}}
			},
		},
		{
			name:    "path-backed prompt image",
			feature: AgentSessionFeatureImageInput,
			mutate: func(input *CreateSessionInput) {
				input.InitialContent = []PromptContentBlock{{
					Type:     "image",
					MimeType: "image/png",
					Path:     "/daemon/host/prompt.png",
				}}
			},
		},
		{
			name:    "stored prompt image reference",
			feature: AgentSessionFeatureImageInput,
			mutate: func(input *CreateSessionInput) {
				input.InitialContent = []PromptContentBlock{{
					Type:         "image",
					MimeType:     "image/png",
					AttachmentID: "attachment-1",
				}}
			},
		},
		{
			name:    "prompt skill item",
			feature: AgentSessionFeaturePromptSkill,
			mutate: func(input *CreateSessionInput) {
				input.InitialContent = []PromptContentBlock{{
					Type: "skill",
					Name: "host-skill",
					Path: "/daemon/host/SKILL.md",
				}}
			},
		},
		{
			name:    "prompt mention item",
			feature: AgentSessionFeaturePromptMention,
			mutate: func(input *CreateSessionInput) {
				input.InitialContent = []PromptContentBlock{{
					Type: "mention",
					Name: "host-connector",
					Path: "file:///daemon/host/connector",
				}}
			},
		},
		{
			name:    "external rollout source",
			feature: AgentSessionFeatureExternalRolloutSourcePath,
			mutate: func(input *CreateSessionInput) {
				input.ExternalRolloutSourcePath = "/host/provider/rollout.jsonl"
			},
		},
		{
			name:    "external rollout source in runtime context",
			feature: AgentSessionFeatureExternalRolloutSourcePath,
			mutate: func(input *CreateSessionInput) {
				input.RuntimeContext = map[string]any{"externalSourcePath": "/host/provider/rollout.jsonl"}
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
			targets := &featurePolicyTargetStore{}
			preparer := &featurePolicyPreparer{}
			service := NewService(runtime)
			service.AgentTargetStore = targets
			service.RuntimePreparer = preparer
			service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
			input := CreateSessionInput{AgentTargetID: agenttargetbiz.IDLocalCodex}
			test.mutate(&input)

			_, err := service.Create(context.Background(), "assignment-1", input)
			assertDeniedSessionFeature(t, err, test.feature)
			if targets.calls != 0 || preparer.prepareCalls != 0 ||
				len(runtime.startCalls) != 0 || runtime.sessionCalls != 0 {
				t.Fatalf(
					"rejected create reached side effects: targets=%d prepare=%d start=%d session=%d",
					targets.calls,
					preparer.prepareCalls,
					len(runtime.startCalls),
					runtime.sessionCalls,
				)
			}
		})
	}
}

func TestFixedAssignmentSessionFeaturePolicyRejectsSendPromptItemsBeforeRuntimeResume(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name    string
		feature AgentSessionFeature
		content PromptContentBlock
	}{
		{
			name:    "inline image",
			feature: AgentSessionFeatureImageInput,
			content: PromptContentBlock{Type: "image", MimeType: "image/png", Data: "aW1hZ2U="},
		},
		{
			name:    "path-backed image",
			feature: AgentSessionFeatureImageInput,
			content: PromptContentBlock{Type: "image", MimeType: "image/png", Path: "/host/image.png"},
		},
		{
			name:    "stored image reference",
			feature: AgentSessionFeatureImageInput,
			content: PromptContentBlock{Type: "image", MimeType: "image/png", AttachmentID: "attachment-1"},
		},
		{
			name:    "mixed-case image",
			feature: AgentSessionFeatureImageInput,
			content: PromptContentBlock{Type: " IMAGE ", MimeType: "image/png", Data: "aW1hZ2U="},
		},
		{
			name:    "skill",
			feature: AgentSessionFeaturePromptSkill,
			content: PromptContentBlock{Type: "skill", Name: "host-skill", Path: "/host/SKILL.md"},
		},
		{
			name:    "mention",
			feature: AgentSessionFeaturePromptMention,
			content: PromptContentBlock{Type: "mention", Name: "host-connector", Path: "file:///host/connector"},
		},
		{
			name:    "mixed-case skill",
			feature: AgentSessionFeaturePromptSkill,
			content: PromptContentBlock{Type: " Skill ", Name: "host-skill", Path: "/host/SKILL.md"},
		},
		{
			name:    "mixed-case mention",
			feature: AgentSessionFeaturePromptMention,
			content: PromptContentBlock{Type: " Mention ", Name: "host-connector", Path: "file:///host/connector"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
			service := NewService(runtime)
			service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()

			_, err := service.SendInput(context.Background(), "assignment-1", "session-1", SendInput{
				Content: []PromptContentBlock{test.content},
			})
			assertDeniedSessionFeature(t, err, test.feature)
			if runtime.sessionCalls != 0 || len(runtime.resumeCalls) != 0 ||
				len(runtime.validateCalls) != 0 || len(runtime.execCalls) != 0 {
				t.Fatalf(
					"rejected send reached runtime: session=%d resume=%d validate=%d exec=%d",
					runtime.sessionCalls,
					len(runtime.resumeCalls),
					len(runtime.validateCalls),
					len(runtime.execCalls),
				)
			}
		})
	}
}

func TestFixedAssignmentSessionFeaturePolicyClampsAllowedCreate(t *testing.T) {
	t.Parallel()

	runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
	preparer := &featurePolicyPreparer{}
	service := newTestService(runtime)
	service.RuntimePreparer = preparer
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	created, err := service.Create(context.Background(), "assignment-1", CreateSessionInput{
		AgentSessionID: "session-1",
		AgentTargetID:  agenttargetbiz.IDLocalCodex,
		RuntimeContext: map[string]any{
			"browserUse":         true,
			"computerUse":        true,
			"externalSourcePath": "   ",
			"capabilities":       []any{"imageInput", "browserUse", "computerUse"},
		},
	})
	if err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	if created.ID != "session-1" || preparer.prepareCalls != 1 || len(runtime.startCalls) != 1 {
		t.Fatalf("create result = %#v, prepare=%d, starts=%#v", created, preparer.prepareCalls, runtime.startCalls)
	}
	if preparer.lastInput.BrowserUse || preparer.lastInput.ComputerUse {
		t.Fatalf("preparer feature flags = browser:%v computer:%v", preparer.lastInput.BrowserUse, preparer.lastInput.ComputerUse)
	}
	started := runtime.startCalls[0]
	if started.BrowserUse == nil || *started.BrowserUse || started.ComputerUse == nil || *started.ComputerUse {
		t.Fatalf("runtime start feature flags = browser:%v computer:%v", started.BrowserUse, started.ComputerUse)
	}
	if _, ok := started.RuntimeContext["externalSourcePath"]; ok {
		t.Fatalf("runtime context retained externalSourcePath: %#v", started.RuntimeContext)
	}
	if _, ok := started.RuntimeContext["browserUse"]; ok {
		t.Fatalf("runtime context retained browserUse: %#v", started.RuntimeContext)
	}
	if capabilities, ok := started.RuntimeContext["capabilities"]; ok {
		t.Fatalf("runtime context capabilities = %#v, want omitted", capabilities)
	}
}

func TestFixedAssignmentSessionFeaturePolicyRejectsSettingsBeforeRuntimeLookup(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name    string
		feature AgentSessionFeature
		patch   ComposerSettingsPatch
	}{
		{
			name:    "browser use",
			feature: AgentSessionFeatureBrowserUse,
			patch:   ComposerSettingsPatch{BrowserUse: boolPointer(true)},
		},
		{
			name:    "computer use",
			feature: AgentSessionFeatureComputerUse,
			patch:   ComposerSettingsPatch{ComputerUse: boolPointer(true)},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
			service := NewService(runtime)
			service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()

			_, err := service.UpdateSettings(context.Background(), "assignment-1", "session-1", test.patch)
			assertDeniedSessionFeature(t, err, test.feature)
			if runtime.sessionCalls != 0 || runtime.updateSettingsCalls != 0 {
				t.Fatalf("rejected settings reached runtime: session=%d update=%d", runtime.sessionCalls, runtime.updateSettingsCalls)
			}
		})
	}
}

func TestFixedAssignmentSessionFeaturePolicyAllowsDisabledSettings(t *testing.T) {
	t.Parallel()

	runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
	runtime.sessions["assignment-1:session-1"] = RuntimeSession{
		ID:          "session-1",
		WorkspaceID: "assignment-1",
		Provider:    "codex",
		Settings:    &ComposerSettings{},
	}
	service := NewService(runtime)
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	disabled := false

	if _, err := service.UpdateSettings(context.Background(), "assignment-1", "session-1", ComposerSettingsPatch{
		BrowserUse:  &disabled,
		ComputerUse: &disabled,
	}); err != nil {
		t.Fatalf("UpdateSettings(false) error = %v", err)
	}
	if runtime.updateSettingsCalls != 1 || runtime.lastSettings.BrowserUse == nil || *runtime.lastSettings.BrowserUse ||
		runtime.lastSettings.ComputerUse == nil || *runtime.lastSettings.ComputerUse {
		t.Fatalf("runtime settings patch = %#v", runtime.lastSettings)
	}
}

func TestFixedAssignmentSessionFeaturePolicyRejectsPersistedResumeBeforePreparation(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name    string
		feature AgentSessionFeature
		mutate  func(*PersistedSession)
	}{
		{
			name:    "browser use",
			feature: AgentSessionFeatureBrowserUse,
			mutate:  func(session *PersistedSession) { session.Settings.BrowserUse = boolPointer(true) },
		},
		{
			name:    "computer use",
			feature: AgentSessionFeatureComputerUse,
			mutate:  func(session *PersistedSession) { session.Settings.ComputerUse = boolPointer(true) },
		},
		{
			name:    "external rollout source",
			feature: AgentSessionFeatureExternalRolloutSourcePath,
			mutate: func(session *PersistedSession) {
				session.RuntimeContext = map[string]any{"externalSourcePath": "/host/provider/rollout.jsonl"}
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
			preparer := &featurePolicyPreparer{}
			cwdResolver := &featurePolicyCWDResolver{}
			persisted := PersistedSession{
				ID:          "session-1",
				WorkspaceID: "assignment-1",
				Provider:    "codex",
				Cwd:         "/workspace",
				Status:      "ready",
			}
			test.mutate(&persisted)
			service := NewService(runtime)
			service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
			service.RuntimePreparer = preparer
			service.SessionCWDResolver = cwdResolver
			service.SessionReader = &fakeSessionReader{sessions: map[string]PersistedSession{
				"assignment-1:session-1": persisted,
			}}

			_, err := service.ensureRuntimeSessionResult(context.Background(), "assignment-1", "session-1")
			assertDeniedSessionFeature(t, err, test.feature)
			if cwdResolver.calls != 0 || preparer.prepareCalls != 0 || len(runtime.resumeCalls) != 0 {
				t.Fatalf(
					"rejected resume reached side effects: cwd=%d prepare=%d resume=%d",
					cwdResolver.calls,
					preparer.prepareCalls,
					len(runtime.resumeCalls),
				)
			}
		})
	}
}

func TestFixedAssignmentSessionFeaturePolicyClampsPersistedResume(t *testing.T) {
	t.Parallel()

	runtime := &featurePolicyRuntime{fakeRuntime: newFakeRuntime()}
	preparer := &featurePolicyPreparer{}
	service := NewService(runtime)
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.RuntimePreparer = preparer
	service.SessionReader = &fakeSessionReader{sessions: map[string]PersistedSession{
		"assignment-1:session-1": {
			ID:          "session-1",
			WorkspaceID: "assignment-1",
			Provider:    "codex",
			Cwd:         "/workspace",
			Status:      "ready",
			RuntimeContext: map[string]any{
				"externalSourcePath": " ",
				"capabilities":       []string{"interrupt", "browserUse", "computerUse"},
			},
		},
	}}

	_, err := service.ensureRuntimeSessionResult(context.Background(), "assignment-1", "session-1")
	if err != nil {
		t.Fatalf("resume error = %v", err)
	}
	if preparer.prepareCalls != 1 || preparer.lastInput.BrowserUse || preparer.lastInput.ComputerUse || len(runtime.resumeCalls) != 1 {
		t.Fatalf("prepare=%d input=%#v resumes=%#v", preparer.prepareCalls, preparer.lastInput, runtime.resumeCalls)
	}
	resumed := runtime.resumeCalls[0]
	if resumed.Settings.BrowserUse == nil || *resumed.Settings.BrowserUse ||
		resumed.Settings.ComputerUse == nil || *resumed.Settings.ComputerUse {
		t.Fatalf("resumed settings = %#v", resumed.Settings)
	}
	capabilities, ok := resumed.RuntimeContext["capabilities"].([]string)
	if !ok || !slices.Equal(capabilities, []string{"interrupt"}) {
		t.Fatalf("resumed runtime context = %#v", resumed.RuntimeContext)
	}
	if _, ok := resumed.RuntimeContext["externalSourcePath"]; ok {
		t.Fatalf("resumed runtime context retained external path: %#v", resumed.RuntimeContext)
	}
}

func TestFixedAssignmentSessionFeaturePolicyProjectsComposerCapabilities(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("TUTTI_BROWSER_USE", "1")
	t.Setenv("TUTTI_COMPUTER_USE", "1")
	marker := filepath.Join(t.TempDir(), "computer-probed")
	driver := filepath.Join(t.TempDir(), "cua-driver")
	script := "#!/bin/sh\nprintf probed > \"" + marker + "\"\nprintf '{\"accessibility\":true,\"screen_recording\":true,\"screen_recording_capturable\":true}\\n'\n"
	if err := os.WriteFile(driver, []byte(script), 0o755); err != nil {
		t.Fatalf("WriteFile(cua-driver) error = %v", err)
	}
	t.Setenv("TUTTI_COMPUTER_MCP_COMMAND", driver)

	service := NewService(newFakeRuntime())
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	options, err := service.GetComposerOptions(context.Background(), ComposerOptionsInput{Provider: "codex"})
	if err != nil {
		t.Fatalf("GetComposerOptions() error = %v", err)
	}
	capabilities, ok := options.RuntimeContext["capabilities"].([]string)
	if !ok || slices.Contains(capabilities, "browserUse") || slices.Contains(capabilities, "computerUse") ||
		slices.Contains(capabilities, string(AgentSessionFeatureImageInput)) {
		t.Fatalf("composer capabilities = %#v", options.RuntimeContext["capabilities"])
	}
	if options.EffectiveSettings.BrowserUse == nil || *options.EffectiveSettings.BrowserUse ||
		options.EffectiveSettings.ComputerUse == nil || *options.EffectiveSettings.ComputerUse {
		t.Fatalf("effective settings = %#v", options.EffectiveSettings)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fixed composer consulted host computer readiness: stat error = %v", err)
	}

	_, err = service.GetComposerOptions(context.Background(), ComposerOptionsInput{
		Provider: "codex",
		Settings: ComposerSettings{BrowserUse: boolPointer(true)},
	})
	assertDeniedSessionFeature(t, err, AgentSessionFeatureBrowserUse)
}

func TestFixedAssignmentSessionFeaturePolicyRejectsExternalImportBeforeHostDiscovery(t *testing.T) {
	codexHome := filepath.Join(t.TempDir(), "private-codex-home")
	if err := os.MkdirAll(codexHome, 0o755); err != nil {
		t.Fatalf("MkdirAll(CODEX_HOME) error = %v", err)
	}
	t.Setenv("CODEX_HOME", codexHome)

	local := NewService(newFakeRuntime())
	localScan, err := local.ScanExternalImports(context.Background(), ExternalImportScanInput{
		Providers: []string{"codex"},
	})
	if err != nil {
		t.Fatalf("Local ScanExternalImports() error = %v", err)
	}
	if len(localScan.Providers) != 1 || localScan.Providers[0].Root != codexHome {
		t.Fatalf("Local scan providers = %#v, want host CODEX_HOME %q", localScan.Providers, codexHome)
	}

	fixed := NewService(newFakeRuntime())
	fixed.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()

	scan, err := fixed.ScanExternalImports(context.Background(), ExternalImportScanInput{
		Providers: []string{"codex"},
	})
	assertDeniedSessionFeature(t, err, AgentSessionFeatureExternalImport)
	if len(scan.Providers) != 0 || len(scan.Projects) != 0 || len(scan.Sessions) != 0 ||
		len(scan.Errors) != 0 || scan.ScannedSessions != 0 || scan.ScannedMessages != 0 ||
		scan.SkippedSessions != 0 {
		t.Fatalf("fixed scan leaked host discovery result: %#v", scan)
	}

	// Invalid input and an unavailable store would normally fail first. The
	// fixed policy must reject before either validation or any Local scan/store
	// path so callers cannot turn these methods into host-discovery oracles.
	_, err = fixed.ImportExternalSessions(context.Background(), "", ExternalImportInput{})
	assertDeniedSessionFeature(t, err, AgentSessionFeatureExternalImport)

	paths, err := fixed.ExternalImportValidProjectPaths(context.Background(), ExternalImportInput{})
	assertDeniedSessionFeature(t, err, AgentSessionFeatureExternalImport)
	if paths != nil {
		t.Fatalf("fixed valid project paths = %#v, want nil", paths)
	}
}

func TestNilSessionFeaturePolicyPreservesLocalDefaults(t *testing.T) {
	t.Setenv("TUTTI_BROWSER_USE", "1")
	t.Setenv("TUTTI_COMPUTER_USE", "0")
	runtime := newFakeRuntime()
	preparer := &featurePolicyPreparer{}
	service := newTestService(runtime)
	service.RuntimePreparer = preparer

	if _, err := service.Create(context.Background(), "ws-1", CreateSessionInput{
		AgentSessionID: "session-1",
		AgentTargetID:  agenttargetbiz.IDLocalCodex,
	}); err != nil {
		t.Fatalf("Create() error = %v", err)
	}
	if preparer.prepareCalls != 1 || !preparer.lastInput.BrowserUse {
		t.Fatalf("Local nil-policy browser default = %#v", preparer.lastInput)
	}
	options, err := service.GetComposerOptions(context.Background(), ComposerOptionsInput{Provider: "codex"})
	if err != nil {
		t.Fatalf("GetComposerOptions() error = %v", err)
	}
	capabilities, ok := options.RuntimeContext["capabilities"].([]string)
	if !ok || !slices.Contains(capabilities, "browserUse") {
		t.Fatalf("Local nil-policy capabilities = %#v", options.RuntimeContext["capabilities"])
	}
}

func assertDeniedSessionFeature(t *testing.T, err error, want AgentSessionFeature) {
	t.Helper()
	if !errors.Is(err, ErrAgentSessionFeatureDenied) {
		t.Fatalf("error = %T %[1]v, want ErrAgentSessionFeatureDenied", err)
	}
	var denied *AgentSessionFeatureDeniedError
	if !errors.As(err, &denied) || denied.Feature != want {
		t.Fatalf("error = %T %[1]v, want feature %q", err, want)
	}
}

type featurePolicyRuntime struct {
	*fakeRuntime
	sessionCalls        int
	updateSettingsCalls int
	lastSettings        ComposerSettingsPatch
}

func (r *featurePolicyRuntime) Session(workspaceID string, agentSessionID string) (RuntimeSession, bool) {
	r.sessionCalls++
	return r.fakeRuntime.Session(workspaceID, agentSessionID)
}

func (r *featurePolicyRuntime) UpdateSettings(ctx context.Context, input RuntimeUpdateSettingsInput) error {
	r.updateSettingsCalls++
	r.lastSettings = input.Settings
	return r.fakeRuntime.UpdateSettings(ctx, input)
}

type featurePolicyPreparer struct {
	prepareCalls int
	lastInput    agentsidecarservice.PrepareInput
}

func (p *featurePolicyPreparer) Prepare(
	_ context.Context,
	input agentsidecarservice.PrepareInput,
) (agentsidecarservice.PreparedRuntime, error) {
	p.prepareCalls++
	p.lastInput = input
	return agentsidecarservice.PreparedRuntime{Cwd: input.Cwd}, nil
}

func (*featurePolicyPreparer) Cleanup(context.Context, agentsidecarservice.CleanupInput) error {
	return nil
}

type featurePolicyTargetStore struct {
	calls int
}

func (s *featurePolicyTargetStore) GetAgentTarget(context.Context, string) (agenttargetbiz.Target, error) {
	s.calls++
	return agenttargetbiz.Target{}, errors.New("target lookup should not run")
}

type featurePolicyCWDResolver struct {
	calls int
}

func (r *featurePolicyCWDResolver) ResolveSessionCWD(context.Context, string, string) (string, error) {
	r.calls++
	return "", errors.New("cwd resolution should not run")
}
