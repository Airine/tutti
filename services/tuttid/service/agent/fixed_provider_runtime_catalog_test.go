package agent

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestNewFixedProviderRuntimeCatalogValidatesManifest(t *testing.T) {
	t.Parallel()

	valid := FixedProviderRuntimeConfig{
		Provider: "codex",
		Command:  []string{"/opt/tutti/bin/codex", "app-server"},
		Env:      []string{"PATH=/opt/tutti/bin"},
		Models:   []AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		ComposerCapabilityOptions: []ComposerCapabilityOption{{
			ID: "skill:review",
		}},
	}
	tests := []struct {
		name      string
		providers []FixedProviderRuntimeConfig
		want      error
	}{
		{name: "missing providers", want: ErrFixedProviderRuntimeProviderRequired},
		{name: "empty provider", providers: []FixedProviderRuntimeConfig{{Command: []string{"codex"}}}, want: ErrFixedProviderRuntimeProviderRequired},
		{name: "unknown provider", providers: []FixedProviderRuntimeConfig{{Provider: "unknown", Command: []string{"agent"}}}, want: ErrFixedProviderRuntimeProviderInvalid},
		{name: "provider nul", providers: []FixedProviderRuntimeConfig{{Provider: "codex\x00", Command: []string{"codex"}}}, want: ErrFixedProviderRuntimeValueInvalid},
		{name: "duplicate canonical provider", providers: []FixedProviderRuntimeConfig{valid, {Provider: " codex ", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt", IsDefault: true}}}}, want: ErrFixedProviderRuntimeProviderDuplicate},
		{name: "duplicate alias provider", providers: []FixedProviderRuntimeConfig{{Provider: "claude", Command: []string{"claude"}, Models: []AgentModelOption{{ID: "default", IsDefault: true}}}, {Provider: "claude-code", Command: []string{"claude"}, Models: []AgentModelOption{{ID: "default", IsDefault: true}}}}, want: ErrFixedProviderRuntimeProviderDuplicate},
		{name: "missing command", providers: []FixedProviderRuntimeConfig{{Provider: "codex"}}, want: ErrFixedProviderRuntimeCommandRequired},
		{name: "blank executable", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"  ", "app-server"}}}, want: ErrFixedProviderRuntimeCommandRequired},
		{name: "command nul", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex", "bad\x00arg"}}}, want: ErrFixedProviderRuntimeValueInvalid},
		{name: "env nul", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Env: []string{"TOKEN=bad\x00value"}}}, want: ErrFixedProviderRuntimeValueInvalid},
		{name: "missing models", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}}}, want: ErrFixedProviderRuntimeModelsRequired},
		{name: "empty model id", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{DisplayName: "missing"}}}}, want: ErrFixedProviderRuntimeModelIDRequired},
		{name: "model nul", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt", Description: "bad\x00description"}}}}, want: ErrFixedProviderRuntimeValueInvalid},
		{name: "duplicate model", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: " gpt "}, {ID: "gpt"}}}}, want: ErrFixedProviderRuntimeModelDuplicate},
		{name: "missing default model", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt"}}}}, want: ErrFixedProviderRuntimeDefaultModelRequired},
		{name: "duplicate default model", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt", IsDefault: true}, {ID: "gpt-mini", IsDefault: true}}}}, want: ErrFixedProviderRuntimeDefaultModelDuplicate},
		{name: "empty capability id", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt", IsDefault: true}}, ComposerCapabilityOptions: []ComposerCapabilityOption{{Name: "missing"}}}}, want: ErrFixedProviderRuntimeCapabilityInvalid},
		{name: "capability nul", providers: []FixedProviderRuntimeConfig{{Provider: "codex", Command: []string{"codex"}, Models: []AgentModelOption{{ID: "gpt", IsDefault: true}}, ComposerCapabilityOptions: []ComposerCapabilityOption{{ID: "skill", Path: "bad\x00path"}}}}, want: ErrFixedProviderRuntimeCapabilityInvalid},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			catalog, err := NewFixedProviderRuntimeCatalog(FixedProviderRuntimeCatalogConfig{Providers: tt.providers})
			if catalog != nil {
				t.Fatalf("catalog = %#v, want nil", catalog)
			}
			if !errors.Is(err, tt.want) {
				t.Fatalf("error = %v, want %v", err, tt.want)
			}
		})
	}
}

func TestFixedProviderRuntimeCatalogIsolatesManifestAndResultMutations(t *testing.T) {
	t.Parallel()

	supportsImage := true
	config := FixedProviderRuntimeCatalogConfig{Providers: []FixedProviderRuntimeConfig{{
		Provider: "codex",
		Command:  []string{"/opt/tutti/bin/codex", "app-server"},
		Env:      []string{"TOKEN=short-lived"},
		Models: []AgentModelOption{{
			ID:                 "gpt-fixed",
			DisplayName:        "GPT Fixed",
			IsDefault:          true,
			SupportsImageInput: &supportsImage,
		}},
		ComposerCapabilityOptions: []ComposerCapabilityOption{{
			ID:    "skill:review",
			Label: "Review",
		}},
	}}}
	catalog := mustFixedProviderRuntimeCatalog(t, config)
	providers := catalog.ConfiguredProviders()
	if !reflect.DeepEqual(providers, []string{"codex"}) {
		t.Fatalf("ConfiguredProviders() = %#v", providers)
	}
	providers[0] = "mutated"

	config.Providers[0].Command[0] = "mutated"
	config.Providers[0].Env[0] = "TOKEN=mutated"
	config.Providers[0].Models[0].ID = "mutated"
	config.Providers[0].ComposerCapabilityOptions[0].ID = "mutated"
	supportsImage = false

	command, err := catalog.ResolveProviderCommand(context.Background(), "codex")
	if err != nil {
		t.Fatalf("ResolveProviderCommand() error = %v", err)
	}
	models, err := catalog.ListModels(context.Background(), "codex")
	if err != nil {
		t.Fatalf("ListModels() error = %v", err)
	}
	capabilities, capabilityErrors := catalog.ListComposerCapabilityOptions(context.Background(), "codex", "/ignored", nil)
	if len(capabilityErrors) != 0 {
		t.Fatalf("capability errors = %#v", capabilityErrors)
	}
	if !reflect.DeepEqual(command, FixedProviderCommand{
		Command: []string{"/opt/tutti/bin/codex", "app-server"},
		Env:     []string{"TOKEN=short-lived"},
	}) {
		t.Fatalf("command = %#v", command)
	}
	if len(models.Models) != 1 || models.Models[0].ID != "gpt-fixed" ||
		models.Models[0].SupportsImageInput == nil || !*models.Models[0].SupportsImageInput {
		t.Fatalf("models = %#v", models.Models)
	}
	if len(capabilities) != 1 || capabilities[0].ID != "skill:review" {
		t.Fatalf("capabilities = %#v", capabilities)
	}

	command.Command[0] = "result-mutated"
	command.Env[0] = "TOKEN=result-mutated"
	models.Models[0].ID = "result-mutated"
	*models.Models[0].SupportsImageInput = false
	capabilities[0].ID = "result-mutated"

	secondCommand, _ := catalog.ResolveProviderCommand(context.Background(), "codex")
	secondModels, _ := catalog.ListModels(context.Background(), "codex")
	secondCapabilities, _ := catalog.ListComposerCapabilityOptions(context.Background(), "codex", "", nil)
	if secondProviders := catalog.ConfiguredProviders(); !reflect.DeepEqual(secondProviders, []string{"codex"}) {
		t.Fatalf("second configured providers = %#v", secondProviders)
	}
	if secondCommand.Command[0] != "/opt/tutti/bin/codex" || secondCommand.Env[0] != "TOKEN=short-lived" {
		t.Fatalf("second command = %#v", secondCommand)
	}
	if secondModels.Models[0].ID != "gpt-fixed" || !*secondModels.Models[0].SupportsImageInput {
		t.Fatalf("second models = %#v", secondModels.Models)
	}
	if secondCapabilities[0].ID != "skill:review" {
		t.Fatalf("second capabilities = %#v", secondCapabilities)
	}
}

func TestFixedProviderRuntimeCatalogFailsClosedForUnknownProvider(t *testing.T) {
	t.Parallel()

	catalog := mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig())
	if _, err := catalog.ResolveProviderCommand(context.Background(), "opencode"); !isFixedProviderUnavailableError(err) {
		t.Fatalf("ResolveProviderCommand() error = %v", err)
	}
	if _, err := catalog.ListModels(context.Background(), "opencode"); !isFixedProviderUnavailableError(err) {
		t.Fatalf("ListModels() error = %v", err)
	}
	capabilities, capabilityErrors := catalog.ListComposerCapabilityOptions(context.Background(), "opencode", "", nil)
	if capabilities != nil || !reflect.DeepEqual(capabilityErrors, []string{FixedProviderRuntimeUnavailableReason}) {
		t.Fatalf("capabilities = %#v, errors = %#v", capabilities, capabilityErrors)
	}
}

func TestFixedProviderRuntimeCatalogResolvesOnlyAllowedModels(t *testing.T) {
	t.Parallel()

	config := fixedProviderRuntimeTestConfig()
	config.Providers[0].Models = []AgentModelOption{
		{ID: "gpt-default", IsDefault: true},
		{ID: "gpt-review"},
	}
	catalog := mustFixedProviderRuntimeCatalog(t, config)

	model, err := catalog.ResolveAllowedModel(context.Background(), "codex", "")
	if err != nil || model != "gpt-default" {
		t.Fatalf("ResolveAllowedModel(default) = %q, %v", model, err)
	}
	model, err = catalog.ResolveAllowedModel(context.Background(), "codex", " gpt-review ")
	if err != nil || model != "gpt-review" {
		t.Fatalf("ResolveAllowedModel(explicit) = %q, %v", model, err)
	}
	model, err = catalog.ResolveAllowedModel(context.Background(), "codex", "gpt-forbidden")
	var invalid *InvalidModelError
	if model != "" || !errors.As(err, &invalid) || invalid.Provider != "codex" ||
		!reflect.DeepEqual(invalid.AvailableModels, []string{"gpt-default", "gpt-review"}) {
		t.Fatalf("ResolveAllowedModel(forbidden) = %q, %#v (%v)", model, invalid, err)
	}
}

func TestFixedProviderRuntimeCatalogHonorsCanceledContext(t *testing.T) {
	t.Parallel()

	catalog := mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := catalog.ResolveProviderCommand(ctx, "codex"); !errors.Is(err, context.Canceled) {
		t.Fatalf("ResolveProviderCommand() error = %v", err)
	}
	if _, err := catalog.ListModels(ctx, "codex"); !errors.Is(err, context.Canceled) {
		t.Fatalf("ListModels() error = %v", err)
	}
	capabilities, capabilityErrors := catalog.ListComposerCapabilityOptions(ctx, "codex", "", nil)
	if capabilities != nil || !reflect.DeepEqual(capabilityErrors, []string{context.Canceled.Error()}) {
		t.Fatalf("capabilities = %#v, errors = %#v", capabilities, capabilityErrors)
	}
}

func TestFixedProviderRuntimeCatalogListsConfiguredProvidersWithoutReadinessClaims(t *testing.T) {
	t.Parallel()

	config := fixedProviderRuntimeTestConfig()
	config.Providers = append(config.Providers, FixedProviderRuntimeConfig{
		Provider: "claude-code",
		Command:  []string{"/opt/tutti/bin/claude"},
		Models:   []AgentModelOption{{ID: "default", IsDefault: true}},
	})
	catalog := mustFixedProviderRuntimeCatalog(t, config)
	if providers := catalog.ConfiguredProviders(); !reflect.DeepEqual(providers, []string{"codex", "claude-code"}) {
		t.Fatalf("configured provider order = %#v", providers)
	}
	models, err := catalog.ListModels(context.Background(), "codex")
	if err != nil {
		t.Fatalf("ListModels() error = %v", err)
	}
	if models.Source != FixedProviderRuntimeCatalogSource || models.Provider != "codex" || models.FetchedAt.IsZero() {
		t.Fatalf("model catalog result = %#v", models)
	}
}

func isFixedProviderUnavailableError(err error) bool {
	var unavailable *ProviderUnavailableError
	return errors.Is(err, ErrProviderUnavailable) &&
		errors.As(err, &unavailable) &&
		unavailable.ReasonCode == FixedProviderRuntimeUnavailableReason
}

func mustFixedProviderRuntimeCatalog(
	t *testing.T,
	config FixedProviderRuntimeCatalogConfig,
) *FixedProviderRuntimeCatalog {
	t.Helper()
	catalog, err := NewFixedProviderRuntimeCatalog(config)
	if err != nil {
		t.Fatalf("NewFixedProviderRuntimeCatalog() error = %v", err)
	}
	return catalog
}

func fixedProviderRuntimeTestConfig() FixedProviderRuntimeCatalogConfig {
	return FixedProviderRuntimeCatalogConfig{Providers: []FixedProviderRuntimeConfig{{
		Provider: "codex",
		Command:  []string{"/opt/tutti/bin/codex", "app-server"},
		Env:      []string{"PATH=/opt/tutti/bin"},
		Models:   []AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		ComposerCapabilityOptions: []ComposerCapabilityOption{{
			ID:     "skill:review",
			Kind:   "skill",
			Status: "available",
		}},
	}}}
}

var _ AgentModelCatalog = (*FixedProviderRuntimeCatalog)(nil)
var _ EnforcedAgentModelCatalog = (*FixedProviderRuntimeCatalog)(nil)
var _ ComposerCapabilityLister = (*FixedProviderRuntimeCatalog)(nil)
