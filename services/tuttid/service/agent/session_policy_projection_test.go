package agent

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"testing"

	agentsessionstore "github.com/tutti-os/tutti/packages/agent/daemon/activity"
	agentactivitybiz "github.com/tutti-os/tutti/services/tuttid/biz/agentactivity"
)

func TestFixedSessionPolicyProjectsLiveServiceRead(t *testing.T) {
	t.Parallel()

	runtime := newFakeRuntime()
	runtime.sessions["assignment-1:session-1"] = forbiddenFixedRuntimeSession()
	service := NewService(runtime)
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)

	session, err := service.Get(context.Background(), "assignment-1", "session-1")
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	assertFixedProjectedSettings(t, session.Settings)
	assertFixedProjectedRuntimeContext(t, session.RuntimeContext)
}

func TestFixedSessionPolicyProjectsActivityPersistencePublishAndObserver(t *testing.T) {
	t.Parallel()

	repo := &activityProjectionRepoStub{stateResult: fixedProjectionStateResult()}
	publisher := &activityUpdatePublisherStub{}
	observer := &recordingSessionStateObserver{}
	projection := NewActivityProjection(repo)
	projection.SetPublisher(publisher)
	projection.SetSessionStateObserver(observer)
	service := NewService(newFakeRuntime())
	service.SessionReader = projection
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)
	service.ConfigureSessionPolicyProjection()

	// Report directly, without any Service API call first. Fixed composition
	// must protect runtime background reports immediately at startup.
	input := forbiddenFixedStateReport()
	_, err := projection.ReportSessionState(context.Background(), input)
	if err != nil {
		t.Fatalf("ReportSessionState() error = %v", err)
	}
	if repo.stateInput.Model != "gpt-fixed" {
		t.Fatalf("persisted model = %q, want gpt-fixed", repo.stateInput.Model)
	}
	assertFixedProjectedSettingsPayload(t, repo.stateInput.Settings)
	assertFixedProjectedRuntimeContext(t, repo.stateInput.RuntimeContext)
	if len(publisher.events) != 1 || publisher.events[0].eventType != "state_patch" {
		t.Fatalf("published events = %#v", publisher.events)
	}
	payload := publisher.events[0].payload
	if payload["model"] != "gpt-fixed" {
		t.Fatalf("published model = %#v, want gpt-fixed", payload["model"])
	}
	runtimeContext, ok := payload["runtimeContext"].(map[string]any)
	if !ok {
		t.Fatalf("published runtimeContext = %#v", payload["runtimeContext"])
	}
	assertFixedProjectedRuntimeContext(t, runtimeContext)
	if len(observer.inputs) != 1 {
		t.Fatalf("observer inputs = %#v", observer.inputs)
	}
	if observer.inputs[0].State.Model != "gpt-fixed" {
		t.Fatalf("observer model = %q, want gpt-fixed", observer.inputs[0].State.Model)
	}
	assertFixedProjectedSettingsPayload(t, observer.inputs[0].State.Settings)
	assertFixedProjectedRuntimeContext(t, observer.inputs[0].State.RuntimeContext)
}

func TestFixedSessionPolicyPreservesPartialActivitySettings(t *testing.T) {
	t.Parallel()

	repo := &activityProjectionRepoStub{stateResult: fixedProjectionStateResult()}
	projection := NewActivityProjection(repo)
	service := NewService(newFakeRuntime())
	service.SessionReader = projection
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)
	service.ConfigureSessionPolicyProjection()

	_, err := projection.ReportSessionState(context.Background(), agentsessionstore.ReportSessionStateInput{
		WorkspaceID:    "assignment-1",
		AgentSessionID: "session-1",
		SessionOrigin:  agentsessionstore.WorkspaceAgentSessionOriginRuntime,
		Source:         agentsessionstore.EventSource{Provider: "codex"},
		State: agentsessionstore.WorkspaceAgentSessionStateUpdate{
			RuntimeContext: map[string]any{
				"backgroundAgents":   map[string]any{"count": 1},
				"modelCatalogSource": "provider-live",
			},
			LifecycleStatus:  "active",
			OccurredAtUnixMS: 1000,
		},
	})
	if err != nil {
		t.Fatalf("ReportSessionState() error = %v", err)
	}
	if repo.stateInput.Settings != nil {
		t.Fatalf("partial settings = %#v, want nil to preserve stored settings", repo.stateInput.Settings)
	}
	if repo.stateInput.Model != "" {
		t.Fatalf("partial model = %q, want omitted", repo.stateInput.Model)
	}
	if _, ok := repo.stateInput.RuntimeContext["model"]; ok {
		t.Fatalf("partial runtime context injected model: %#v", repo.stateInput.RuntimeContext)
	}
	if repo.stateInput.RuntimeContext["modelCatalogSource"] != FixedProviderRuntimeCatalogSource {
		t.Fatalf("partial model source = %#v", repo.stateInput.RuntimeContext)
	}
}

func TestFixedSessionPolicyDoesNotCreateRuntimeContextForModelOnlyPatch(t *testing.T) {
	t.Parallel()

	repo := &activityProjectionRepoStub{stateResult: fixedProjectionStateResult()}
	projection := NewActivityProjection(repo)
	service := NewService(newFakeRuntime())
	service.SessionReader = projection
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)
	service.ConfigureSessionPolicyProjection()

	_, err := projection.ReportSessionState(context.Background(), agentsessionstore.ReportSessionStateInput{
		WorkspaceID:    "assignment-1",
		AgentSessionID: "session-1",
		SessionOrigin:  agentsessionstore.WorkspaceAgentSessionOriginRuntime,
		Source:         agentsessionstore.EventSource{Provider: "codex"},
		State: agentsessionstore.WorkspaceAgentSessionStateUpdate{
			Model:            "gpt-forbidden",
			Settings:         forbiddenFixedSettingsPayload(),
			OccurredAtUnixMS: 1000,
		},
	})
	if err != nil {
		t.Fatalf("ReportSessionState() error = %v", err)
	}
	if repo.stateInput.Model != "gpt-fixed" {
		t.Fatalf("model-only patch model = %q, want gpt-fixed", repo.stateInput.Model)
	}
	assertFixedProjectedSettingsPayload(t, repo.stateInput.Settings)
	if repo.stateInput.RuntimeContext != nil {
		t.Fatalf("model-only patch runtimeContext = %#v, want nil", repo.stateInput.RuntimeContext)
	}
	streamPatch, err := service.projectStreamStatePatch(
		context.Background(),
		agentsessionstore.WorkspaceAgentStatePatch{
			Provider: "codex",
			Model:    "gpt-forbidden",
			Settings: forbiddenFixedSettingsPayload(),
		},
	)
	if err != nil {
		t.Fatalf("projectStreamStatePatch() error = %v", err)
	}
	if streamPatch.Model != "gpt-fixed" || streamPatch.RuntimeContext != nil {
		t.Fatalf("model-only stream patch = %#v", streamPatch)
	}
}

func TestFixedSessionPolicyProjectsLiveStreamStatePatch(t *testing.T) {
	t.Parallel()

	service := NewService(newFakeRuntime())
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)
	event, err := service.projectRuntimeStreamEvent(context.Background(), RuntimeStreamEvent{
		EventType: "state_patch",
		Data: agentsessionstore.WorkspaceAgentStatePatch{
			Provider:       "codex",
			Model:          "gpt-forbidden",
			Settings:       forbiddenFixedSettingsPayload(),
			RuntimeContext: forbiddenFixedRuntimeContext(),
		},
	})
	if err != nil {
		t.Fatalf("projectRuntimeStreamEvent() error = %v", err)
	}
	patch, ok := event.Data.(agentsessionstore.WorkspaceAgentStatePatch)
	if !ok {
		t.Fatalf("stream data = %T, want WorkspaceAgentStatePatch", event.Data)
	}
	if patch.Model != "gpt-fixed" {
		t.Fatalf("stream model = %q, want gpt-fixed", patch.Model)
	}
	assertFixedProjectedSettingsPayload(t, patch.Settings)
	assertFixedProjectedRuntimeContext(t, patch.RuntimeContext)
}

func TestFixedFeaturePolicyProjectsRuntimeConfigOptionShapes(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name    string
		options any
	}{
		{
			name: "any slice",
			options: []any{
				map[string]any{"id": "browserUse"},
				map[string]any{"id": "computerUse"},
				map[string]any{"id": "imageInput"},
				map[string]any{"id": "effort", "currentValue": "high"},
			},
		},
		{
			name: "map slice",
			options: []map[string]any{
				{"id": " BrowserUse "},
				{"id": "COMPUTERUSE"},
				{"id": "IMAGEINPUT"},
				{"id": "effort", "currentValue": "high"},
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			projected := NewFixedAssignmentSessionFeaturePolicy().projectRuntimeContext(map[string]any{
				"configOptions": test.options,
			})
			options, ok := projected["configOptions"].([]map[string]any)
			if !ok || len(options) != 1 || options[0]["id"] != "effort" {
				t.Fatalf("configOptions = %#v, want only effort", projected["configOptions"])
			}
		})
	}
}

func TestFixedComposerOptionsRejectDisallowedModelAndDisableImageMetadata(t *testing.T) {
	t.Parallel()

	service := NewService(newFakeRuntime())
	service.SessionFeaturePolicy = NewFixedAssignmentSessionFeaturePolicy()
	service.ModelCatalog = fixedCodexProjectionCatalog(t)
	options, err := service.GetComposerOptions(context.Background(), ComposerOptionsInput{Provider: "codex"})
	if err != nil {
		t.Fatalf("GetComposerOptions() error = %v", err)
	}
	if len(options.ModelConfig.Options) != 2 {
		t.Fatalf("model options = %#v", options.ModelConfig.Options)
	}
	for _, option := range options.ModelConfig.Options {
		if option.SupportsImageInput == nil || *option.SupportsImageInput {
			t.Fatalf("model option image support = %#v, want explicit false", option)
		}
	}
	if options.RuntimeContext["model"] != "gpt-fixed" ||
		options.RuntimeContext["modelCatalogSource"] != FixedProviderRuntimeCatalogSource {
		t.Fatalf("composer runtime model = %#v", options.RuntimeContext)
	}
	capabilities, ok := options.RuntimeContext["capabilities"].([]string)
	if !ok {
		t.Fatalf("composer capabilities = %#v", options.RuntimeContext["capabilities"])
	}
	for _, denied := range []string{"browserUse", "computerUse", "imageInput"} {
		if slices.Contains(capabilities, denied) {
			t.Fatalf("composer capabilities retained %s: %#v", denied, capabilities)
		}
	}
	configOptions, ok := options.RuntimeContext["configOptions"].([]map[string]any)
	if !ok || len(configOptions) == 0 || configOptions[0]["id"] != "model" {
		t.Fatalf("composer configOptions = %#v", options.RuntimeContext["configOptions"])
	}
	modelOptions, ok := configOptions[0]["options"].([]map[string]any)
	if !ok || len(modelOptions) != 2 {
		t.Fatalf("composer runtime model options = %#v", configOptions[0]["options"])
	}
	for _, option := range modelOptions {
		if option["supportsImageInput"] != false {
			t.Fatalf("composer runtime image support = %#v", option)
		}
	}

	_, err = service.GetComposerOptions(context.Background(), ComposerOptionsInput{
		Provider: "codex",
		Settings: ComposerSettings{Model: "gpt-forbidden"},
	})
	var invalid *InvalidModelError
	if !errors.As(err, &invalid) {
		t.Fatalf("GetComposerOptions(forbidden) error = %T %[1]v", err)
	}
}

func TestNilSessionPolicyPreservesLocalActivityStateShape(t *testing.T) {
	t.Parallel()

	runtime := newFakeRuntime()
	runtimeSession := RuntimeSession{
		ID:          "session-1",
		WorkspaceID: "workspace-1",
		Provider:    "codex",
		Status:      "ready",
		Visible:     true,
	}
	runtime.sessions["workspace-1:session-1"] = runtimeSession
	wantSession := serviceSession(
		runtimeSession,
		runtime.CanResume(runtimeResumeInputFromRuntimeSession(runtimeSession)),
	)
	repo := &activityProjectionRepoStub{stateResult: fixedProjectionStateResult()}
	publisher := &activityUpdatePublisherStub{}
	projection := NewActivityProjection(repo)
	projection.SetPublisher(publisher)
	service := NewService(runtime)
	service.SessionReader = projection
	if err := service.validateWorkspaceAccess("workspace-1"); err != nil {
		t.Fatalf("validateWorkspaceAccess() error = %v", err)
	}
	session, err := service.Get(context.Background(), "workspace-1", "session-1")
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	if !reflect.DeepEqual(session.Settings, wantSession.Settings) ||
		!reflect.DeepEqual(session.RuntimeContext, wantSession.RuntimeContext) {
		t.Fatalf(
			"Local live read shape changed: got settings=%#v runtime=%#v; want settings=%#v runtime=%#v",
			session.Settings,
			session.RuntimeContext,
			wantSession.Settings,
			wantSession.RuntimeContext,
		)
	}
	input := forbiddenFixedStateReport()
	input.WorkspaceID = "workspace-1"
	wantSettings := clonePayload(input.State.Settings)
	wantRuntimeContext := clonePayload(input.State.RuntimeContext)

	_, err = projection.ReportSessionState(context.Background(), input)
	if err != nil {
		t.Fatalf("ReportSessionState() error = %v", err)
	}
	if repo.stateInput.Model != "gpt-forbidden" ||
		!reflect.DeepEqual(repo.stateInput.Settings, wantSettings) ||
		!reflect.DeepEqual(repo.stateInput.RuntimeContext, wantRuntimeContext) {
		t.Fatalf("Local state changed: %#v", repo.stateInput)
	}
	if len(publisher.events) != 1 || publisher.events[0].payload["model"] != "gpt-forbidden" ||
		!reflect.DeepEqual(publisher.events[0].payload["runtimeContext"], wantRuntimeContext) {
		t.Fatalf("Local publish changed: %#v", publisher.events)
	}
}

func forbiddenFixedRuntimeSession() RuntimeSession {
	settings := composerSettingsFromPayload(forbiddenFixedSettingsPayload())
	return RuntimeSession{
		ID:             "session-1",
		WorkspaceID:    "assignment-1",
		Provider:       "codex",
		Settings:       &settings,
		Status:         "ready",
		Visible:        true,
		RuntimeContext: forbiddenFixedRuntimeContext(),
	}
}

func forbiddenFixedStateReport() agentsessionstore.ReportSessionStateInput {
	return agentsessionstore.ReportSessionStateInput{
		WorkspaceID:    "assignment-1",
		AgentSessionID: "session-1",
		SessionOrigin:  agentsessionstore.WorkspaceAgentSessionOriginRuntime,
		Source:         agentsessionstore.EventSource{Provider: "codex"},
		State: agentsessionstore.WorkspaceAgentSessionStateUpdate{
			Provider:         "codex",
			Model:            "gpt-forbidden",
			Settings:         forbiddenFixedSettingsPayload(),
			RuntimeContext:   forbiddenFixedRuntimeContext(),
			LifecycleStatus:  "active",
			OccurredAtUnixMS: 1000,
		},
	}
}

func forbiddenFixedSettingsPayload() map[string]any {
	return map[string]any{
		"model":       "gpt-forbidden",
		"browserUse":  true,
		"computerUse": true,
		"planMode":    false,
	}
}

func forbiddenFixedRuntimeContext() map[string]any {
	return map[string]any{
		"model":              "gpt-forbidden",
		"modelCatalogSource": "provider-live",
		"browserUse":         true,
		"computerUse":        true,
		"imageInput":         true,
		"capabilities":       []any{"interrupt", "imageInput", "browserUse", "computerUse"},
		"config": map[string]any{
			"model":       "gpt-forbidden",
			"browserUse":  true,
			"computerUse": true,
			"imageInput":  true,
		},
		"configOptions": []any{
			map[string]any{"id": "browserUse", "currentValue": true},
			map[string]any{"id": "computerUse", "currentValue": true},
			map[string]any{"id": "imageInput", "currentValue": true},
			map[string]any{
				"id":           "model",
				"currentValue": "gpt-forbidden",
				"options": []any{
					map[string]any{"name": "Forbidden", "value": "gpt-forbidden", "supportsImageInput": true},
					map[string]any{"name": "Fixed", "value": "gpt-fixed", "supportsImageInput": true},
				},
			},
			map[string]any{"id": "reasoning_effort", "currentValue": "high"},
		},
	}
}

func assertFixedProjectedSettings(t *testing.T, settings *ComposerSettings) {
	t.Helper()
	if settings == nil || settings.Model != "gpt-fixed" ||
		settings.BrowserUse == nil || *settings.BrowserUse ||
		settings.ComputerUse == nil || *settings.ComputerUse {
		t.Fatalf("projected settings = %#v", settings)
	}
}

func assertFixedProjectedSettingsPayload(t *testing.T, settings map[string]any) {
	t.Helper()
	if settings["model"] != "gpt-fixed" || settings["browserUse"] != false || settings["computerUse"] != false {
		t.Fatalf("projected settings payload = %#v", settings)
	}
}

func assertFixedProjectedRuntimeContext(t *testing.T, runtimeContext map[string]any) {
	t.Helper()
	if runtimeContext["model"] != "gpt-fixed" || runtimeContext["modelCatalogSource"] != FixedProviderRuntimeCatalogSource {
		t.Fatalf("projected runtime model = %#v", runtimeContext)
	}
	for _, key := range []string{"browserUse", "computerUse", "imageInput"} {
		if _, ok := runtimeContext[key]; ok {
			t.Fatalf("runtime context retained %s: %#v", key, runtimeContext)
		}
	}
	capabilities, ok := runtimeContext["capabilities"].([]any)
	if !ok || !slices.Equal(capabilities, []any{"interrupt"}) {
		t.Fatalf("runtime capabilities = %#v, want interrupt", runtimeContext["capabilities"])
	}
	config, ok := runtimeContext["config"].(map[string]any)
	if !ok || !reflect.DeepEqual(config, map[string]any{"model": "gpt-fixed"}) {
		t.Fatalf("runtime config = %#v", runtimeContext["config"])
	}
	configOptions, ok := runtimeContext["configOptions"].([]map[string]any)
	if !ok || len(configOptions) != 2 {
		t.Fatalf("runtime configOptions = %#v", runtimeContext["configOptions"])
	}
	if configOptions[0]["id"] != "model" || configOptions[0]["currentValue"] != "gpt-fixed" {
		t.Fatalf("runtime model config = %#v", configOptions[0])
	}
	modelOptions, ok := configOptions[0]["options"].([]map[string]any)
	if !ok || len(modelOptions) != 2 {
		t.Fatalf("runtime model options = %#v", configOptions[0]["options"])
	}
	values := []string{stringFromAny(modelOptions[0]["value"]), stringFromAny(modelOptions[1]["value"])}
	if !slices.Equal(values, []string{"gpt-fixed", "gpt-review"}) {
		t.Fatalf("runtime model option values = %#v", values)
	}
	for _, option := range modelOptions {
		if option["supportsImageInput"] != false {
			t.Fatalf("runtime model option image support = %#v", option)
		}
	}
	if configOptions[1]["id"] != "reasoning_effort" {
		t.Fatalf("runtime non-model config = %#v", configOptions[1])
	}
}

func fixedCodexProjectionCatalog(t *testing.T) *FixedProviderRuntimeCatalog {
	t.Helper()
	supportsImage := true
	catalog, err := NewFixedProviderRuntimeCatalog(FixedProviderRuntimeCatalogConfig{
		Providers: []FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"/opt/tutti/bin/codex"},
			Models: []AgentModelOption{
				{ID: "gpt-fixed", DisplayName: "GPT Fixed", IsDefault: true, SupportsImageInput: &supportsImage},
				{ID: "gpt-review", DisplayName: "GPT Review", SupportsImageInput: &supportsImage},
			},
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedProviderRuntimeCatalog() error = %v", err)
	}
	return catalog
}

func fixedProjectionStateResult() agentactivitybiz.StateReportResult {
	return agentactivitybiz.StateReportResult{
		Accepted:        true,
		StateApplied:    true,
		LastEventUnixMS: 1000,
	}
}

type recordingSessionStateObserver struct {
	inputs []agentsessionstore.ReportSessionStateInput
}

func (o *recordingSessionStateObserver) ObserveAgentSessionState(
	_ context.Context,
	input agentsessionstore.ReportSessionStateInput,
	_ agentsessionstore.ReportSessionStateReply,
) {
	o.inputs = append(o.inputs, input)
}
