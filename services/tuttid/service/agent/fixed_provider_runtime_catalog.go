package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tutti-os/tutti/services/tuttid/biz/agentprovider"
)

const (
	FixedProviderRuntimeCatalogSource     = "fixed-provider-runtime-manifest"
	FixedProviderRuntimeUnavailableReason = "fixed_provider_runtime_not_configured"
)

var (
	ErrFixedProviderRuntimeProviderRequired      = errors.New("fixed provider runtime provider is required")
	ErrFixedProviderRuntimeProviderInvalid       = errors.New("fixed provider runtime provider is invalid")
	ErrFixedProviderRuntimeProviderDuplicate     = errors.New("fixed provider runtime provider is duplicated")
	ErrFixedProviderRuntimeCommandRequired       = errors.New("fixed provider runtime command executable is required")
	ErrFixedProviderRuntimeValueInvalid          = errors.New("fixed provider runtime value is invalid")
	ErrFixedProviderRuntimeModelsRequired        = errors.New("fixed provider runtime models are required")
	ErrFixedProviderRuntimeModelIDRequired       = errors.New("fixed provider runtime model id is required")
	ErrFixedProviderRuntimeModelDuplicate        = errors.New("fixed provider runtime model is duplicated")
	ErrFixedProviderRuntimeDefaultModelRequired  = errors.New("fixed provider runtime default model is required")
	ErrFixedProviderRuntimeDefaultModelDuplicate = errors.New("fixed provider runtime default model is duplicated")
	ErrFixedProviderRuntimeCapabilityInvalid     = errors.New("fixed provider runtime capability is invalid")
)

type FixedProviderRuntimeCatalogConfig struct {
	Providers []FixedProviderRuntimeConfig
}

type FixedProviderRuntimeConfig struct {
	Provider                  string
	Command                   []string
	Env                       []string
	Models                    []AgentModelOption
	ComposerCapabilityOptions []ComposerCapabilityOption
}

// FixedProviderCommand is a fully specified, manifest-verified provider
// command. Callers must not merge it with the tuttid host environment.
type FixedProviderCommand struct {
	Command []string
	Env     []string
}

// FixedProviderRuntimeCatalog is an immutable, in-memory provider manifest.
// It performs no executable discovery, HOME/config scan, network access, or
// runtime installation.
type FixedProviderRuntimeCatalog struct {
	capturedAt    time.Time
	providerOrder []string
	providers     map[string]fixedProviderRuntimeEntry
}

type fixedProviderRuntimeEntry struct {
	command      FixedProviderCommand
	models       []AgentModelOption
	capabilities []ComposerCapabilityOption
}

func NewFixedProviderRuntimeCatalog(config FixedProviderRuntimeCatalogConfig) (*FixedProviderRuntimeCatalog, error) {
	if len(config.Providers) == 0 {
		return nil, ErrFixedProviderRuntimeProviderRequired
	}
	catalog := &FixedProviderRuntimeCatalog{
		capturedAt:    time.Now().UTC(),
		providerOrder: make([]string, 0, len(config.Providers)),
		providers:     make(map[string]fixedProviderRuntimeEntry, len(config.Providers)),
	}
	for index, configured := range config.Providers {
		provider, entry, err := validateAndCloneFixedProviderRuntime(configured)
		if err != nil {
			return nil, fmt.Errorf("provider manifest entry %d: %w", index, err)
		}
		if _, exists := catalog.providers[provider]; exists {
			return nil, fmt.Errorf("%w: %s", ErrFixedProviderRuntimeProviderDuplicate, provider)
		}
		catalog.providerOrder = append(catalog.providerOrder, provider)
		catalog.providers[provider] = entry
	}
	return catalog, nil
}

// ConfiguredProviders returns the manifest provider order without exposing the
// catalog's mutable backing slice. Composition roots use this projection to
// derive other fixed-assignment read models without consulting Local stores.
func (c *FixedProviderRuntimeCatalog) ConfiguredProviders() []string {
	if c == nil || len(c.providerOrder) == 0 {
		return nil
	}
	return append([]string(nil), c.providerOrder...)
}

func (c *FixedProviderRuntimeCatalog) ResolveProviderCommand(
	ctx context.Context,
	provider string,
) (FixedProviderCommand, error) {
	if err := ctx.Err(); err != nil {
		return FixedProviderCommand{}, err
	}
	_, entry, ok := c.lookup(provider)
	if !ok {
		return FixedProviderCommand{}, fixedProviderRuntimeUnavailableError(provider)
	}
	return cloneFixedProviderCommand(entry.command), nil
}

func (c *FixedProviderRuntimeCatalog) ListModels(
	ctx context.Context,
	provider string,
) (AgentModelCatalogResult, error) {
	if err := ctx.Err(); err != nil {
		return AgentModelCatalogResult{}, err
	}
	normalized, entry, ok := c.lookup(provider)
	if !ok {
		return AgentModelCatalogResult{}, fixedProviderRuntimeUnavailableError(provider)
	}
	return AgentModelCatalogResult{
		Provider:  normalized,
		Source:    FixedProviderRuntimeCatalogSource,
		FetchedAt: c.captureTime(),
		Models:    cloneFixedProviderModels(entry.models),
	}, nil
}

// ResolveAllowedModel applies the assignment's exact model allowlist. An
// empty request resolves to the single manifest default instead of consulting
// provider config files or accepting an uncontrolled provider default.
func (c *FixedProviderRuntimeCatalog) ResolveAllowedModel(
	ctx context.Context,
	provider string,
	requested string,
) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	normalized, entry, ok := c.lookup(provider)
	if !ok {
		return "", fixedProviderRuntimeUnavailableError(provider)
	}
	requested = strings.TrimSpace(requested)
	available := make([]string, 0, len(entry.models))
	defaultModel := ""
	for _, model := range entry.models {
		modelID := strings.TrimSpace(model.ID)
		available = append(available, modelID)
		if model.IsDefault {
			defaultModel = modelID
		}
		if requested != "" && requested == modelID {
			return modelID, nil
		}
	}
	if requested == "" && defaultModel != "" {
		return defaultModel, nil
	}
	return "", &InvalidModelError{
		Provider:        normalized,
		Model:           requested,
		AvailableModels: available,
	}
}

func (c *FixedProviderRuntimeCatalog) ListComposerCapabilityOptions(
	ctx context.Context,
	provider string,
	_ string,
	_ []ComposerSkillOption,
) ([]ComposerCapabilityOption, []string) {
	if err := ctx.Err(); err != nil {
		return nil, []string{err.Error()}
	}
	_, entry, ok := c.lookup(provider)
	if !ok {
		return nil, []string{FixedProviderRuntimeUnavailableReason}
	}
	return cloneFixedProviderCapabilities(entry.capabilities), nil
}

func (c *FixedProviderRuntimeCatalog) lookup(provider string) (string, fixedProviderRuntimeEntry, bool) {
	if c == nil {
		return "", fixedProviderRuntimeEntry{}, false
	}
	normalized := agentprovider.Normalize(provider)
	if normalized == "" {
		return "", fixedProviderRuntimeEntry{}, false
	}
	entry, ok := c.providers[normalized]
	return normalized, entry, ok
}

func (c *FixedProviderRuntimeCatalog) captureTime() time.Time {
	if c == nil {
		return time.Time{}
	}
	return c.capturedAt
}

func validateAndCloneFixedProviderRuntime(
	configured FixedProviderRuntimeConfig,
) (string, fixedProviderRuntimeEntry, error) {
	rawProvider := strings.TrimSpace(configured.Provider)
	if rawProvider == "" {
		return "", fixedProviderRuntimeEntry{}, ErrFixedProviderRuntimeProviderRequired
	}
	if containsFixedProviderRuntimeNUL(rawProvider) {
		return "", fixedProviderRuntimeEntry{}, ErrFixedProviderRuntimeValueInvalid
	}
	provider := agentprovider.Normalize(rawProvider)
	if provider == "" {
		return "", fixedProviderRuntimeEntry{}, fmt.Errorf(
			"%w: %s",
			ErrFixedProviderRuntimeProviderInvalid,
			rawProvider,
		)
	}
	command, err := validateAndCloneFixedProviderCommand(configured.Command, configured.Env)
	if err != nil {
		return "", fixedProviderRuntimeEntry{}, err
	}
	models, err := validateAndCloneFixedProviderModels(configured.Models)
	if err != nil {
		return "", fixedProviderRuntimeEntry{}, err
	}
	capabilities, err := validateAndCloneFixedProviderCapabilities(configured.ComposerCapabilityOptions)
	if err != nil {
		return "", fixedProviderRuntimeEntry{}, err
	}
	return provider, fixedProviderRuntimeEntry{
		command:      command,
		models:       models,
		capabilities: capabilities,
	}, nil
}

func validateAndCloneFixedProviderCommand(command []string, env []string) (FixedProviderCommand, error) {
	if len(command) == 0 || strings.TrimSpace(command[0]) == "" {
		return FixedProviderCommand{}, ErrFixedProviderRuntimeCommandRequired
	}
	clonedCommand := append([]string(nil), command...)
	clonedCommand[0] = strings.TrimSpace(clonedCommand[0])
	for _, value := range clonedCommand {
		if containsFixedProviderRuntimeNUL(value) {
			return FixedProviderCommand{}, ErrFixedProviderRuntimeValueInvalid
		}
	}
	clonedEnv := append([]string(nil), env...)
	for _, value := range clonedEnv {
		if containsFixedProviderRuntimeNUL(value) {
			return FixedProviderCommand{}, ErrFixedProviderRuntimeValueInvalid
		}
	}
	return FixedProviderCommand{Command: clonedCommand, Env: clonedEnv}, nil
}

func validateAndCloneFixedProviderModels(models []AgentModelOption) ([]AgentModelOption, error) {
	if len(models) == 0 {
		return nil, ErrFixedProviderRuntimeModelsRequired
	}
	result := make([]AgentModelOption, 0, len(models))
	seen := make(map[string]struct{}, len(models))
	defaultCount := 0
	for _, model := range models {
		model.ID = strings.TrimSpace(model.ID)
		if model.ID == "" {
			return nil, ErrFixedProviderRuntimeModelIDRequired
		}
		if fixedProviderModelContainsNUL(model) {
			return nil, ErrFixedProviderRuntimeValueInvalid
		}
		if _, exists := seen[model.ID]; exists {
			return nil, fmt.Errorf("%w: %s", ErrFixedProviderRuntimeModelDuplicate, model.ID)
		}
		seen[model.ID] = struct{}{}
		if model.IsDefault {
			defaultCount++
			if defaultCount > 1 {
				return nil, ErrFixedProviderRuntimeDefaultModelDuplicate
			}
		}
		model.SupportsImageInput = cloneFixedProviderBoolPointer(model.SupportsImageInput)
		result = append(result, model)
	}
	if defaultCount == 0 {
		return nil, ErrFixedProviderRuntimeDefaultModelRequired
	}
	return result, nil
}

func validateAndCloneFixedProviderCapabilities(
	capabilities []ComposerCapabilityOption,
) ([]ComposerCapabilityOption, error) {
	if len(capabilities) == 0 {
		return nil, nil
	}
	result := make([]ComposerCapabilityOption, 0, len(capabilities))
	seen := make(map[string]struct{}, len(capabilities))
	for _, capability := range capabilities {
		capability.ID = strings.TrimSpace(capability.ID)
		if capability.ID == "" || fixedProviderCapabilityContainsNUL(capability) {
			return nil, ErrFixedProviderRuntimeCapabilityInvalid
		}
		if _, exists := seen[capability.ID]; exists {
			return nil, fmt.Errorf("%w: duplicated capability %s", ErrFixedProviderRuntimeCapabilityInvalid, capability.ID)
		}
		seen[capability.ID] = struct{}{}
		result = append(result, capability)
	}
	return result, nil
}

func cloneFixedProviderCommand(command FixedProviderCommand) FixedProviderCommand {
	return FixedProviderCommand{
		Command: append([]string(nil), command.Command...),
		Env:     append([]string(nil), command.Env...),
	}
}

func cloneFixedProviderModels(models []AgentModelOption) []AgentModelOption {
	if len(models) == 0 {
		return nil
	}
	result := make([]AgentModelOption, len(models))
	for index, model := range models {
		result[index] = model
		result[index].SupportsImageInput = cloneFixedProviderBoolPointer(model.SupportsImageInput)
	}
	return result
}

func cloneFixedProviderCapabilities(capabilities []ComposerCapabilityOption) []ComposerCapabilityOption {
	return append([]ComposerCapabilityOption(nil), capabilities...)
}

func cloneFixedProviderBoolPointer(value *bool) *bool {
	if value == nil {
		return nil
	}
	cloned := *value
	return &cloned
}

func fixedProviderRuntimeUnavailableError(provider string) error {
	return &ProviderUnavailableError{
		Provider:   fixedProviderRuntimeDisplayProvider(provider),
		ReasonCode: FixedProviderRuntimeUnavailableReason,
		Message:    "provider is not configured in the fixed runtime manifest",
	}
}

func fixedProviderRuntimeDisplayProvider(provider string) string {
	if normalized := agentprovider.Normalize(provider); normalized != "" {
		return normalized
	}
	return strings.TrimSpace(strings.ToLower(provider))
}

func fixedProviderModelContainsNUL(model AgentModelOption) bool {
	return containsFixedProviderRuntimeNUL(model.ID) ||
		containsFixedProviderRuntimeNUL(model.DisplayName) ||
		containsFixedProviderRuntimeNUL(model.Description)
}

func fixedProviderCapabilityContainsNUL(capability ComposerCapabilityOption) bool {
	return containsFixedProviderRuntimeNUL(capability.ID) ||
		containsFixedProviderRuntimeNUL(capability.Kind) ||
		containsFixedProviderRuntimeNUL(capability.Name) ||
		containsFixedProviderRuntimeNUL(capability.Label) ||
		containsFixedProviderRuntimeNUL(capability.Description) ||
		containsFixedProviderRuntimeNUL(capability.Status) ||
		containsFixedProviderRuntimeNUL(capability.Source) ||
		containsFixedProviderRuntimeNUL(capability.PluginName) ||
		containsFixedProviderRuntimeNUL(capability.ServerName) ||
		containsFixedProviderRuntimeNUL(capability.ToolName) ||
		containsFixedProviderRuntimeNUL(capability.Trigger) ||
		containsFixedProviderRuntimeNUL(capability.Path) ||
		containsFixedProviderRuntimeNUL(capability.Invocation)
}

func containsFixedProviderRuntimeNUL(value string) bool {
	return strings.ContainsRune(value, '\x00')
}

var _ AgentModelCatalog = (*FixedProviderRuntimeCatalog)(nil)
var _ EnforcedAgentModelCatalog = (*FixedProviderRuntimeCatalog)(nil)
var _ ComposerCapabilityLister = (*FixedProviderRuntimeCatalog)(nil)
