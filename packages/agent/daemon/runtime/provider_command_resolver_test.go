package agentruntime

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"sync"
	"testing"
)

var errProviderProcessObserved = errors.New("provider process start observed")

type providerCommandRecordingTransport struct {
	mu    sync.Mutex
	specs []ProcessSpec
}

func (t *providerCommandRecordingTransport) Start(_ context.Context, spec ProcessSpec) (ProcessConnection, error) {
	t.mu.Lock()
	t.specs = append(t.specs, spec)
	t.mu.Unlock()
	return nil, errProviderProcessObserved
}

func (t *providerCommandRecordingTransport) snapshot() []ProcessSpec {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]ProcessSpec(nil), t.specs...)
}

func TestDefaultProvidersResolverRejectionPreventsProcessStart(t *testing.T) {
	// A restricted controller must ignore a host request for the SDK sidecar
	// and select Claude's resolver-backed ACP adapter instead.
	t.Setenv(claudeCodeRuntimeEnv, claudeCodeRuntimeSDK)

	providers := []string{
		ProviderClaudeCode,
		ProviderCodex,
		ProviderTuttiAgent,
		ProviderCursor,
		ProviderNexight,
		ProviderHermes,
		ProviderOpenClaw,
		ProviderOpenCode,
	}
	for _, provider := range providers {
		t.Run(provider, func(t *testing.T) {
			transport := &providerCommandRecordingTransport{}
			denied := errors.New("provider denied by assignment policy")
			var resolvedProviders []string
			controller := NewDefaultControllerWithOptions(nil, transport, ControllerOptions{
				HostMetadata:        LegacyHostMetadata(),
				ProviderCommandMode: ProviderCommandModeResolverRequired,
				ProviderCommandResolver: func(_ context.Context, got string) (ProviderCommand, error) {
					resolvedProviders = append(resolvedProviders, got)
					return ProviderCommand{}, denied
				},
			})

			result, err := controller.Start(context.Background(), providerCommandTestStartInput(provider))
			if err != nil {
				t.Fatalf("Start() error = %v", err)
			}
			if result.Error == nil {
				t.Fatal("Start() result error = nil, want provider resolver rejection")
			}
			if got := transport.snapshot(); len(got) != 0 {
				t.Fatalf("process starts = %#v, want none", got)
			}
			if !reflect.DeepEqual(resolvedProviders, []string{provider}) {
				t.Fatalf("resolved providers = %#v, want [%q]", resolvedProviders, provider)
			}
		})
	}
}

func TestResolverRequiredControllerDisablesHostRuntimeDiscovery(t *testing.T) {
	host := HostMetadata{ClientInfo: ClientInfo{
		Name:    "enterprise-desktop",
		Title:   "Enterprise Desktop",
		Version: "7.8.9",
	}}
	controller := NewDefaultControllerWithOptions(nil, &providerCommandRecordingTransport{}, ControllerOptions{
		HostMetadata:        host,
		ProviderCommandMode: ProviderCommandModeResolverRequired,
		ProviderCommandResolver: func(context.Context, string) (ProviderCommand, error) {
			return ProviderCommand{Command: []string{"/runner/provider"}}, nil
		},
	})

	codex, ok := controller.adapters[ProviderCodex].(*CodexAppServerAdapter)
	if !ok {
		t.Fatalf("Codex adapter = %T, want *CodexAppServerAdapter", controller.adapters[ProviderCodex])
	}
	if !codex.hostRuntimeDiscoveryDisabled {
		t.Fatal("Codex host runtime discovery is enabled in resolver-required mode")
	}
	// A cached value proves clientInfoParams did not enter resolveCLIVersion;
	// fixed mode must use trusted host metadata without executing a host CLI.
	codex.cliVersionCached = "99.99.99-host-cli"
	if got := asString(codex.clientInfoParams(nil)["version"]); got != host.ClientInfo.Version {
		t.Fatalf("Codex client version = %q, want trusted host version %q", got, host.ClientInfo.Version)
	}

	claude, ok := controller.adapters[ProviderClaudeCode].(*standardACPAdapter)
	if !ok {
		t.Fatalf("Claude adapter = %T, want *standardACPAdapter", controller.adapters[ProviderClaudeCode])
	}
	if !claude.hostRuntimeDiscoveryDisabled {
		t.Fatal("Claude host runtime discovery is enabled in resolver-required mode")
	}

	local := NewDefaultControllerWithOptions(nil, &providerCommandRecordingTransport{}, ControllerOptions{
		HostMetadata: host,
	})
	localCodex, ok := local.adapters[ProviderCodex].(*CodexAppServerAdapter)
	if !ok {
		t.Fatalf("Local Codex adapter = %T, want *CodexAppServerAdapter", local.adapters[ProviderCodex])
	}
	if localCodex.hostRuntimeDiscoveryDisabled {
		t.Fatal("Codex host runtime discovery is disabled in Local mode")
	}
}

func TestDefaultProvidersUseResolvedCommandAndEnvironment(t *testing.T) {
	t.Setenv(claudeCodeRuntimeEnv, claudeCodeRuntimeSDK)

	providers := []string{
		ProviderClaudeCode,
		ProviderCodex,
		ProviderTuttiAgent,
		ProviderCursor,
		ProviderNexight,
		ProviderHermes,
		ProviderOpenClaw,
		ProviderOpenCode,
	}
	for _, provider := range providers {
		t.Run(provider, func(t *testing.T) {
			transport := &providerCommandRecordingTransport{}
			resolvedCommand := []string{"/runner/providers/" + provider, "serve"}
			resolvedEnv := "RESOLVED_PROVIDER=" + provider
			controller := NewDefaultControllerWithOptions(nil, transport, ControllerOptions{
				HostMetadata:        LegacyHostMetadata(),
				ProviderCommandMode: ProviderCommandModeResolverRequired,
				ProviderCommandResolver: func(_ context.Context, got string) (ProviderCommand, error) {
					if got != provider {
						t.Fatalf("resolver provider = %q, want %q", got, provider)
					}
					return ProviderCommand{Command: resolvedCommand, Env: []string{resolvedEnv}}, nil
				},
			})

			result, err := controller.Start(context.Background(), providerCommandTestStartInput(provider))
			if err != nil {
				t.Fatalf("Start() error = %v", err)
			}
			if result.Error == nil {
				t.Fatal("Start() result error = nil, want recording transport error")
			}
			specs := transport.snapshot()
			if len(specs) != 1 {
				t.Fatalf("process starts = %d, want 1", len(specs))
			}
			if !slices.Equal(specs[0].Command, resolvedCommand) {
				t.Fatalf("command = %#v, want %#v", specs[0].Command, resolvedCommand)
			}
			if !slices.Contains(specs[0].Env, resolvedEnv) {
				t.Fatalf("env = %#v, want %q", specs[0].Env, resolvedEnv)
			}
		})
	}
}

func TestClaudeSDKAdapterHonorsInjectedResolver(t *testing.T) {
	t.Setenv(claudeCodeRuntimeEnv, claudeCodeRuntimeSDK)
	transport := &providerCommandRecordingTransport{}
	resolvedCommand := []string{"/runner/claude-sdk-sidecar", "serve"}
	controller := NewDefaultControllerWithOptions(nil, transport, ControllerOptions{
		HostMetadata: LegacyHostMetadata(),
		ProviderCommandResolver: func(_ context.Context, provider string) (ProviderCommand, error) {
			if provider != ProviderClaudeCode {
				t.Fatalf("resolver provider = %q", provider)
			}
			return ProviderCommand{Command: resolvedCommand, Env: []string{"CLAUDE_SDK_RESOLVED=1"}}, nil
		},
	})
	if _, ok := controller.adapters[ProviderClaudeCode].(*ClaudeCodeSDKAdapter); !ok {
		t.Fatalf("claude adapter = %T, want SDK adapter", controller.adapters[ProviderClaudeCode])
	}

	result, err := controller.Start(context.Background(), providerCommandTestStartInput(ProviderClaudeCode))
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if result.Error == nil {
		t.Fatal("Start() result error = nil, want recording transport error")
	}
	specs := transport.snapshot()
	if len(specs) != 1 {
		t.Fatalf("process starts = %d, want 1", len(specs))
	}
	if !slices.Equal(specs[0].Command, resolvedCommand) {
		t.Fatalf("command = %#v, want %#v", specs[0].Command, resolvedCommand)
	}
	if !slices.Contains(specs[0].Env, "CLAUDE_SDK_RESOLVED=1") {
		t.Fatalf("env = %#v, want resolved SDK env", specs[0].Env)
	}
}

func TestResolverRequiredModeForcesClaudeACPAndFailsClosedWithoutResolver(t *testing.T) {
	t.Setenv(claudeCodeRuntimeEnv, claudeCodeRuntimeSDK)
	transport := &providerCommandRecordingTransport{}
	controller := NewDefaultControllerWithOptions(nil, transport, ControllerOptions{
		HostMetadata:        LegacyHostMetadata(),
		ProviderCommandMode: ProviderCommandModeResolverRequired,
	})
	if _, ok := controller.adapters[ProviderClaudeCode].(*standardACPAdapter); !ok {
		t.Fatalf("claude adapter = %T, want resolver-backed ACP adapter", controller.adapters[ProviderClaudeCode])
	}

	result, err := controller.Start(context.Background(), providerCommandTestStartInput(ProviderClaudeCode))
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	if result.Error == nil {
		t.Fatal("Start() result error = nil, want missing resolver failure")
	}
	if got := transport.snapshot(); len(got) != 0 {
		t.Fatalf("process starts = %#v, want none", got)
	}
}

func TestInjectedResolverEmptyCommandFailsClosed(t *testing.T) {
	transport := &providerCommandRecordingTransport{}
	adapter := newOpenCodeAdapterWithHostMetadataAndCommandResolver(
		transport,
		LegacyHostMetadata(),
		func(context.Context, string) (ProviderCommand, error) { return ProviderCommand{}, nil },
	)
	_, err := adapter.Start(context.Background(), standardTestSession(ProviderOpenCode))
	if !errors.Is(err, ErrProviderCommandRequired) {
		t.Fatalf("Start() error = %v, want ErrProviderCommandRequired", err)
	}
	if got := transport.snapshot(); len(got) != 0 {
		t.Fatalf("process starts = %#v, want none", got)
	}
}

func providerCommandTestStartInput(provider string) StartInput {
	return StartInput{
		RoomID:         "assignment-1",
		AgentSessionID: "agent-session-" + provider,
		Provider:       provider,
		CWD:            "/workspace/assignment-1",
		Visible:        boolPtr(true),
	}
}
