package agent

import (
	"errors"
	"fmt"
	"strings"
)

type AgentSessionFeature string

const (
	AgentSessionFeatureBrowserUse                  AgentSessionFeature = "browserUse"
	AgentSessionFeatureComputerUse                 AgentSessionFeature = "computerUse"
	AgentSessionFeatureExtraSkills                 AgentSessionFeature = "extraSkills"
	AgentSessionFeatureExternalImport              AgentSessionFeature = "externalImport"
	AgentSessionFeatureExternalRolloutSourcePath   AgentSessionFeature = "externalRolloutSourcePath"
	AgentSessionFeatureImageInput                  AgentSessionFeature = "imageInput"
	AgentSessionFeaturePromptMention               AgentSessionFeature = "mention"
	AgentSessionFeaturePromptSkill                 AgentSessionFeature = "skill"
	fixedAssignmentExternalSourceRuntimeContextKey                     = "externalSourcePath"
)

var ErrAgentSessionFeatureDenied = errors.New("agent session feature is denied by policy")

// AgentSessionFeatureDeniedError is returned before any runtime, preparer, or
// host-discovery work when a request tries to enable a fixed-assignment feature.
// Feature is a stable wire-adjacent identifier matching the public setting or
// create-input field that was rejected.
type AgentSessionFeatureDeniedError struct {
	Feature AgentSessionFeature
}

func (e *AgentSessionFeatureDeniedError) Error() string {
	if e == nil || e.Feature == "" {
		return ErrAgentSessionFeatureDenied.Error()
	}
	return fmt.Sprintf("%s: %s", ErrAgentSessionFeatureDenied, e.Feature)
}

func (*AgentSessionFeatureDeniedError) Unwrap() error {
	return ErrAgentSessionFeatureDenied
}

// FixedAssignmentSessionFeaturePolicy is an immutable V1 policy. Its zero
// value denies the Local-only Agent integrations that are outside the fixed
// assignment execution boundary. A nil Service.SessionFeaturePolicy preserves
// the Local product behavior.
type FixedAssignmentSessionFeaturePolicy struct{}

func NewFixedAssignmentSessionFeaturePolicy() *FixedAssignmentSessionFeaturePolicy {
	return &FixedAssignmentSessionFeaturePolicy{}
}

func (p *FixedAssignmentSessionFeaturePolicy) validateExternalImport() error {
	if p == nil {
		return nil
	}
	return deniedAgentSessionFeature(AgentSessionFeatureExternalImport)
}

func (p *FixedAssignmentSessionFeaturePolicy) validatePromptContent(content []PromptContentBlock) error {
	if p == nil {
		return nil
	}
	for _, block := range content {
		switch strings.ToLower(strings.TrimSpace(block.Type)) {
		case "image":
			return deniedAgentSessionFeature(AgentSessionFeatureImageInput)
		case "skill":
			return deniedAgentSessionFeature(AgentSessionFeaturePromptSkill)
		case "mention":
			return deniedAgentSessionFeature(AgentSessionFeaturePromptMention)
		}
	}
	return nil
}

func (s *Service) validateExternalImport() error {
	if s == nil {
		// ScanExternalImports and ExternalImportValidProjectPaths historically
		// tolerated a nil receiver because their Local implementations carry no
		// service dependencies. Preserve that behavior while keeping the policy
		// check as the first operation for a real fixed-assignment service.
		return nil
	}
	return s.SessionFeaturePolicy.validateExternalImport()
}

func (p *FixedAssignmentSessionFeaturePolicy) applyCreateInput(
	input CreateSessionInput,
) (CreateSessionInput, error) {
	if p == nil {
		return input, nil
	}
	if boolPointerEnabled(input.BrowserUse) {
		return CreateSessionInput{}, deniedAgentSessionFeature(AgentSessionFeatureBrowserUse)
	}
	if boolPointerEnabled(input.ComputerUse) {
		return CreateSessionInput{}, deniedAgentSessionFeature(AgentSessionFeatureComputerUse)
	}
	if len(input.ExtraSkills) > 0 {
		return CreateSessionInput{}, deniedAgentSessionFeature(AgentSessionFeatureExtraSkills)
	}
	if err := p.validatePromptContent(input.InitialContent); err != nil {
		return CreateSessionInput{}, err
	}
	if strings.TrimSpace(input.ExternalRolloutSourcePath) != "" ||
		externalSourcePathEnabled(input.RuntimeContext) {
		return CreateSessionInput{}, deniedAgentSessionFeature(AgentSessionFeatureExternalRolloutSourcePath)
	}
	input.BrowserUse = boolPointer(false)
	input.ComputerUse = boolPointer(false)
	input.ExternalRolloutSourcePath = ""
	input.RuntimeContext = p.projectRuntimeContext(input.RuntimeContext)
	return input, nil
}

func (p *FixedAssignmentSessionFeaturePolicy) applySettingsPatch(
	settings ComposerSettingsPatch,
) (ComposerSettingsPatch, error) {
	if p == nil {
		return settings, nil
	}
	if boolPointerEnabled(settings.BrowserUse) {
		return ComposerSettingsPatch{}, deniedAgentSessionFeature(AgentSessionFeatureBrowserUse)
	}
	if boolPointerEnabled(settings.ComputerUse) {
		return ComposerSettingsPatch{}, deniedAgentSessionFeature(AgentSessionFeatureComputerUse)
	}
	return settings, nil
}

func (p *FixedAssignmentSessionFeaturePolicy) applyPersistedSession(
	session PersistedSession,
) (PersistedSession, error) {
	if p == nil {
		return session, nil
	}
	if boolPointerEnabled(session.Settings.BrowserUse) {
		return PersistedSession{}, deniedAgentSessionFeature(AgentSessionFeatureBrowserUse)
	}
	if boolPointerEnabled(session.Settings.ComputerUse) {
		return PersistedSession{}, deniedAgentSessionFeature(AgentSessionFeatureComputerUse)
	}
	if externalSourcePathEnabled(session.RuntimeContext) {
		return PersistedSession{}, deniedAgentSessionFeature(AgentSessionFeatureExternalRolloutSourcePath)
	}
	session.Settings.BrowserUse = boolPointer(false)
	session.Settings.ComputerUse = boolPointer(false)
	session.RuntimeContext = p.projectRuntimeContext(session.RuntimeContext)
	return session, nil
}

func (p *FixedAssignmentSessionFeaturePolicy) applyComposerSettings(
	settings ComposerSettings,
) (ComposerSettings, error) {
	if p == nil {
		return settings, nil
	}
	if boolPointerEnabled(settings.BrowserUse) {
		return ComposerSettings{}, deniedAgentSessionFeature(AgentSessionFeatureBrowserUse)
	}
	if boolPointerEnabled(settings.ComputerUse) {
		return ComposerSettings{}, deniedAgentSessionFeature(AgentSessionFeatureComputerUse)
	}
	settings.BrowserUse = boolPointer(false)
	settings.ComputerUse = boolPointer(false)
	return settings, nil
}

func (p *FixedAssignmentSessionFeaturePolicy) projectCapabilities(capabilities []string) []string {
	if p == nil {
		return append([]string(nil), capabilities...)
	}
	projected := make([]string, 0, len(capabilities))
	for _, capability := range capabilities {
		if fixedSessionFeatureAdvertisementDenied(capability) {
			continue
		}
		projected = append(projected, capability)
	}
	if len(projected) == 0 {
		return nil
	}
	return projected
}

func (p *FixedAssignmentSessionFeaturePolicy) composerCapabilities(provider string) []string {
	if p == nil {
		return composerProviderCapabilities(provider)
	}
	// Fixed assignments project from the pure provider profile rather than
	// consulting Local host browser/computer switches or readiness probes. V1
	// also removes image input until a remote asset contract exists.
	return p.projectCapabilities(composerProfileFor(provider).Capabilities)
}

func (p *FixedAssignmentSessionFeaturePolicy) prepareRuntimeFeatureFlags(
	provider string,
	input CreateSessionInput,
) (bool, bool) {
	if p != nil {
		return false, false
	}
	return clampComposerBrowserUseForProvider(provider, input.BrowserUse),
		clampComposerComputerUseForProvider(provider, input.ComputerUse)
}

func (p *FixedAssignmentSessionFeaturePolicy) projectRuntimeContext(runtimeContext map[string]any) map[string]any {
	if p == nil || len(runtimeContext) == 0 {
		return clonePayload(runtimeContext)
	}
	projected := clonePayload(runtimeContext)
	delete(projected, fixedAssignmentExternalSourceRuntimeContextKey)
	deleteFixedSessionFeatureAdvertisements(projected)
	if rawConfig, ok := projected["config"]; ok {
		config, mapOK := rawConfig.(map[string]any)
		if !mapOK {
			// Fixed mode cannot safely interpret alternate config shapes.
			delete(projected, "config")
		} else {
			next := clonePayload(config)
			deleteFixedSessionFeatureAdvertisements(next)
			delete(next, "supportsImageInput")
			if len(next) == 0 {
				delete(projected, "config")
			} else {
				projected["config"] = next
			}
		}
	}
	rawCapabilities, ok := projected["capabilities"]
	if ok {
		switch capabilities := rawCapabilities.(type) {
		case []string:
			filtered := p.projectCapabilities(capabilities)
			if len(filtered) == 0 {
				delete(projected, "capabilities")
			} else {
				projected["capabilities"] = filtered
			}
		case []any:
			filtered := make([]any, 0, len(capabilities))
			for _, capability := range capabilities {
				text, isText := capability.(string)
				if isText && fixedSessionFeatureAdvertisementDenied(text) {
					continue
				}
				filtered = append(filtered, clonePayloadValue(capability))
			}
			if len(filtered) == 0 {
				delete(projected, "capabilities")
			} else {
				projected["capabilities"] = filtered
			}
		default:
			// An unrecognized shape must not cross the fixed-assignment boundary as
			// an implicit capability advertisement.
			delete(projected, "capabilities")
		}
	}
	if rawOptions, ok := projected["configOptions"]; ok {
		projected["configOptions"] = p.projectRuntimeConfigOptions(rawOptions)
		if options, ok := projected["configOptions"].([]map[string]any); ok && len(options) == 0 {
			delete(projected, "configOptions")
		}
	}
	return projected
}

func (p *FixedAssignmentSessionFeaturePolicy) projectRuntimeConfigOptions(raw any) any {
	if p == nil {
		return clonePayloadValue(raw)
	}
	options := runtimeConfigOptionsAsMapSlice(raw)
	if len(options) == 0 {
		return []map[string]any{}
	}
	projected := make([]map[string]any, 0, len(options))
	for _, option := range options {
		next := clonePayload(option)
		switch normalizedRuntimeConfigOptionID(next["id"]) {
		case strings.ToLower(string(AgentSessionFeatureBrowserUse)),
			strings.ToLower(string(AgentSessionFeatureComputerUse)),
			strings.ToLower(string(AgentSessionFeatureImageInput)):
			continue
		}
		delete(next, "supportsImageInput")
		if normalizedRuntimeConfigOptionID(next["id"]) == "model" {
			next["options"] = projectFixedModelOptionImageSupport(next["options"])
		}
		projected = append(projected, next)
	}
	return projected
}

func normalizedRuntimeConfigOptionID(raw any) string {
	return strings.ToLower(strings.TrimSpace(stringFromAny(raw)))
}

func fixedSessionFeatureAdvertisementDenied(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case strings.ToLower(string(AgentSessionFeatureBrowserUse)),
		strings.ToLower(string(AgentSessionFeatureComputerUse)),
		strings.ToLower(string(AgentSessionFeatureImageInput)):
		return true
	default:
		return false
	}
}

func deleteFixedSessionFeatureAdvertisements(payload map[string]any) {
	for key := range payload {
		if fixedSessionFeatureAdvertisementDenied(key) {
			delete(payload, key)
		}
	}
}

func projectFixedModelOptionImageSupport(raw any) []map[string]any {
	options := runtimeConfigOptionsAsMapSlice(raw)
	if len(options) == 0 {
		return []map[string]any{}
	}
	projected := make([]map[string]any, 0, len(options))
	for _, option := range options {
		next := clonePayload(option)
		// Fixed-assignment V1 has no remote asset contract. Explicit false is
		// required because an omitted value may fall back to provider support in
		// desktop projections.
		next["supportsImageInput"] = false
		projected = append(projected, next)
	}
	return projected
}

func deniedAgentSessionFeature(feature AgentSessionFeature) error {
	return &AgentSessionFeatureDeniedError{Feature: feature}
}

func boolPointerEnabled(value *bool) bool {
	return value != nil && *value
}

func externalSourcePathEnabled(runtimeContext map[string]any) bool {
	value, ok := runtimeContext[fixedAssignmentExternalSourceRuntimeContextKey]
	if !ok {
		return false
	}
	path, ok := value.(string)
	return ok && strings.TrimSpace(path) != ""
}
