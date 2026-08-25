package agent

import (
	"context"
	"errors"
	"strings"

	agentsessionstore "github.com/tutti-os/tutti/packages/agent/daemon/activity"
)

// projectedSessionModel is the immutable model view allowed to cross a fixed
// assignment boundary. Runtime-advertised models are hints only; the enforced
// catalog remains authoritative for both the selected model and option list.
type projectedSessionModel struct {
	models   []AgentModelOption
	selected string
	source   string
}

func (s *Service) sessionPolicyProjectionEnabled() bool {
	if s == nil {
		return false
	}
	if s.SessionFeaturePolicy != nil {
		return true
	}
	_, enforced := enforcedAgentModelCatalog(s.ModelCatalog)
	return enforced
}

func (s *Service) configureActivitySessionPolicyProjection() {
	if !s.sessionPolicyProjectionEnabled() {
		return
	}
	projection, ok := s.SessionReader.(*ActivityProjection)
	if !ok {
		return
	}
	projection.setSessionStateProjector(s.projectActivitySessionState)
}

// ConfigureSessionPolicyProjection synchronously binds fixed-assignment
// feature/model projection to the activity persistence boundary. Composition
// roots must call it after assigning SessionReader and fixed policies, before
// the runtime can emit background activity. Service methods also call the same
// idempotent setup defensively through workspace validation.
func (s *Service) ConfigureSessionPolicyProjection() {
	if s == nil {
		return
	}
	s.configureActivitySessionPolicyProjection()
}

func (s *Service) projectSession(
	ctx context.Context,
	session Session,
) (Session, error) {
	if !s.sessionPolicyProjectionEnabled() {
		// Preserve Local pointer and collection shapes exactly. In particular,
		// do not turn nil settings/runtime context into empty objects.
		return session, nil
	}
	projected := cloneSession(session)
	if s.SessionFeaturePolicy != nil {
		settings := cloneComposerSettingsPointerValue(projected.Settings)
		settings.BrowserUse = boolPointer(false)
		settings.ComputerUse = boolPointer(false)
		projected.Settings = &settings
		projected.RuntimeContext = s.SessionFeaturePolicy.projectRuntimeContext(projected.RuntimeContext)
	}

	candidates, hasModelState := sessionModelCandidates(projected.Settings, "", projected.RuntimeContext)
	model, enforced, err := s.resolveProjectedSessionModel(ctx, projected.Provider, candidates, hasModelState)
	if err != nil {
		return Session{}, err
	}
	if enforced && hasModelState {
		if projected.Settings == nil {
			projected.Settings = &ComposerSettings{}
		}
		projected.Settings.Model = model.selected
		projected.RuntimeContext = projectRuntimeContextModel(
			projected.RuntimeContext,
			model,
			s.SessionFeaturePolicy != nil,
		)
	} else if enforced {
		projected.RuntimeContext, err = s.projectRuntimeModelCatalogSource(
			ctx,
			projected.Provider,
			projected.RuntimeContext,
		)
		if err != nil {
			return Session{}, err
		}
	}
	return projected, nil
}

func (s *Service) projectActivitySessionState(
	ctx context.Context,
	input agentsessionstore.ReportSessionStateInput,
) (agentsessionstore.ReportSessionStateInput, error) {
	if !s.sessionPolicyProjectionEnabled() {
		return input, nil
	}
	input.State.Settings = clonePayload(input.State.Settings)
	input.State.RuntimeContext = clonePayload(input.State.RuntimeContext)
	settingsHadModel := false
	if len(input.State.Settings) > 0 {
		_, settingsHadModel = input.State.Settings["model"]
	}
	hadRuntimeContext := len(input.State.RuntimeContext) > 0
	stateHadModel := strings.TrimSpace(input.State.Model) != ""
	if s.SessionFeaturePolicy != nil {
		if len(input.State.Settings) > 0 {
			input.State.Settings[string(AgentSessionFeatureBrowserUse)] = false
			input.State.Settings[string(AgentSessionFeatureComputerUse)] = false
		}
		input.State.RuntimeContext = s.SessionFeaturePolicy.projectRuntimeContext(input.State.RuntimeContext)
	}

	provider := firstNonEmptyString(input.State.Provider, input.Source.Provider)
	runtimeCandidates, runtimeHadModel := runtimeContextModelCandidates(input.State.RuntimeContext)
	candidates := make([]string, 0, len(runtimeCandidates)+2)
	if settingsHadModel {
		candidates = append(candidates, stringFromAny(input.State.Settings["model"]))
	}
	if stateHadModel {
		candidates = append(candidates, input.State.Model)
	}
	candidates = append(candidates, runtimeCandidates...)
	hasModelState := settingsHadModel || stateHadModel || runtimeHadModel
	model, enforced, err := s.resolveProjectedSessionModel(ctx, provider, candidates, hasModelState)
	if err != nil {
		return agentsessionstore.ReportSessionStateInput{}, err
	}
	if enforced && hasModelState {
		if stateHadModel {
			input.State.Model = model.selected
		}
		if settingsHadModel {
			input.State.Settings["model"] = model.selected
		}
		if runtimeHadModel {
			input.State.RuntimeContext = projectRuntimeContextModel(
				input.State.RuntimeContext,
				model,
				s.SessionFeaturePolicy != nil,
			)
		}
	}
	if enforced && !runtimeHadModel {
		input.State.RuntimeContext, err = s.projectRuntimeModelCatalogSource(
			ctx,
			provider,
			input.State.RuntimeContext,
		)
		if err != nil {
			return agentsessionstore.ReportSessionStateInput{}, err
		}
	}
	if hadRuntimeContext && len(input.State.RuntimeContext) == 0 {
		// The activity store treats an empty runtime context as "keep the old
		// value". Emit an explicit empty capability list so a report containing
		// only forbidden capabilities clears stale persisted advertisements.
		input.State.RuntimeContext = map[string]any{"capabilities": []string{}}
	}
	return input, nil
}

func (s *Service) projectStreamStatePatch(
	ctx context.Context,
	patch agentsessionstore.WorkspaceAgentStatePatch,
) (agentsessionstore.WorkspaceAgentStatePatch, error) {
	if !s.sessionPolicyProjectionEnabled() {
		return patch, nil
	}
	input, err := s.projectActivitySessionState(ctx, agentsessionstore.ReportSessionStateInput{
		AgentSessionID: patch.AgentSessionID,
		State: agentsessionstore.WorkspaceAgentSessionStateUpdate{
			Provider:       patch.Provider,
			Model:          patch.Model,
			Settings:       patch.Settings,
			RuntimeContext: patch.RuntimeContext,
		},
	})
	if err != nil {
		return agentsessionstore.WorkspaceAgentStatePatch{}, err
	}
	patch.Model = input.State.Model
	patch.Settings = input.State.Settings
	patch.RuntimeContext = input.State.RuntimeContext
	return patch, nil
}

func (s *Service) resolveProjectedSessionModel(
	ctx context.Context,
	provider string,
	candidates []string,
	hasModelState bool,
) (projectedSessionModel, bool, error) {
	catalog, enforced := enforcedAgentModelCatalog(s.ModelCatalog)
	if !enforced || !hasModelState {
		return projectedSessionModel{}, enforced, nil
	}
	provider = strings.TrimSpace(provider)
	selected := ""
	seen := make(map[string]struct{}, len(candidates))
	for _, candidate := range candidates {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" {
			continue
		}
		if _, duplicate := seen[candidate]; duplicate {
			continue
		}
		seen[candidate] = struct{}{}
		resolved, err := catalog.ResolveAllowedModel(ctx, provider, candidate)
		if err == nil {
			selected = resolved
			break
		}
		var invalid *InvalidModelError
		if !errors.As(err, &invalid) {
			return projectedSessionModel{}, true, err
		}
	}
	if selected == "" {
		resolved, err := catalog.ResolveAllowedModel(ctx, provider, "")
		if err != nil {
			return projectedSessionModel{}, true, err
		}
		selected = resolved
	}
	result, err := catalog.ListModels(ctx, provider)
	if err != nil {
		return projectedSessionModel{}, true, err
	}
	return projectedSessionModel{
		models:   cloneFixedProviderModels(result.Models),
		selected: strings.TrimSpace(selected),
		source:   strings.TrimSpace(result.Source),
	}, true, nil
}

func sessionModelCandidates(
	settings *ComposerSettings,
	model string,
	runtimeContext map[string]any,
) ([]string, bool) {
	candidates := make([]string, 0, 5)
	hasModelState := false
	if settings != nil && strings.TrimSpace(settings.Model) != "" {
		hasModelState = true
		candidates = append(candidates, settings.Model)
	}
	if strings.TrimSpace(model) != "" {
		hasModelState = true
		candidates = append(candidates, model)
	}
	runtimeCandidates, runtimeHasModel := runtimeContextModelCandidates(runtimeContext)
	return append(candidates, runtimeCandidates...), hasModelState || runtimeHasModel
}

func runtimeContextModelCandidates(runtimeContext map[string]any) ([]string, bool) {
	if len(runtimeContext) == 0 {
		return nil, false
	}
	candidates := make([]string, 0, 4)
	hasModelState := false
	if value, ok := runtimeContext["model"]; ok {
		hasModelState = true
		candidates = append(candidates, stringFromAny(value))
	}
	if rawConfig, ok := runtimeContext["config"]; ok {
		if config, mapOK := rawConfig.(map[string]any); mapOK {
			if value, modelOK := config["model"]; modelOK {
				hasModelState = true
				candidates = append(candidates, stringFromAny(value))
			}
		}
	}
	for _, option := range runtimeConfigOptionsAsMapSlice(runtimeContext["configOptions"]) {
		if normalizedRuntimeConfigOptionID(option["id"]) != "model" {
			continue
		}
		hasModelState = true
		candidates = append(
			candidates,
			stringFromAny(option["currentValue"]),
			stringFromAny(option["current_value"]),
		)
	}
	return candidates, hasModelState
}

func (s *Service) projectRuntimeModelCatalogSource(
	ctx context.Context,
	provider string,
	runtimeContext map[string]any,
) (map[string]any, error) {
	if _, present := runtimeContext["modelCatalogSource"]; !present {
		return runtimeContext, nil
	}
	catalog, enforced := enforcedAgentModelCatalog(s.ModelCatalog)
	if !enforced {
		return runtimeContext, nil
	}
	result, err := catalog.ListModels(ctx, strings.TrimSpace(provider))
	if err != nil {
		return nil, err
	}
	projected := clonePayload(runtimeContext)
	if source := strings.TrimSpace(result.Source); source != "" {
		projected["modelCatalogSource"] = source
	} else {
		delete(projected, "modelCatalogSource")
	}
	return projected, nil
}

func projectRuntimeContextModel(
	runtimeContext map[string]any,
	model projectedSessionModel,
	disableImageInput bool,
) map[string]any {
	if runtimeContext == nil {
		runtimeContext = map[string]any{}
	} else {
		runtimeContext = clonePayload(runtimeContext)
	}
	runtimeContext["model"] = model.selected
	if rawConfig, ok := runtimeContext["config"]; ok {
		config, mapOK := rawConfig.(map[string]any)
		if !mapOK {
			delete(runtimeContext, "config")
		} else {
			next := clonePayload(config)
			next["model"] = model.selected
			runtimeContext["config"] = next
		}
	}
	if rawOptions, ok := runtimeContext["configOptions"]; ok {
		options := runtimeConfigOptionsAsMapSlice(rawOptions)
		projected := make([]map[string]any, 0, len(options))
		for _, option := range options {
			if normalizedRuntimeConfigOptionID(option["id"]) != "model" {
				projected = append(projected, clonePayload(option))
				continue
			}
			projected = append(projected, map[string]any{
				"currentValue": model.selected,
				"id":           "model",
				"options":      projectedRuntimeModelOptions(model.models, disableImageInput),
			})
		}
		runtimeContext["configOptions"] = projected
	}
	if _, ok := runtimeContext["modelCatalogSource"]; ok {
		if model.source == "" {
			delete(runtimeContext, "modelCatalogSource")
		} else {
			runtimeContext["modelCatalogSource"] = model.source
		}
	}
	return runtimeContext
}

func projectedRuntimeModelOptions(models []AgentModelOption, disableImageInput bool) []map[string]any {
	options := make([]map[string]any, 0, len(models))
	seen := make(map[string]struct{}, len(models))
	for _, model := range models {
		id := strings.TrimSpace(model.ID)
		if id == "" {
			continue
		}
		if _, duplicate := seen[id]; duplicate {
			continue
		}
		seen[id] = struct{}{}
		name := strings.TrimSpace(model.DisplayName)
		if name == "" {
			name = id
		}
		option := map[string]any{"name": name, "value": id}
		if description := strings.TrimSpace(model.Description); description != "" {
			option["description"] = description
		}
		if disableImageInput {
			option["supportsImageInput"] = false
		} else if model.SupportsImageInput != nil {
			option["supportsImageInput"] = *model.SupportsImageInput
		}
		options = append(options, option)
	}
	return options
}
