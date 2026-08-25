package agentruntime

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

var (
	ErrProviderCommandResolverRequired = errors.New("provider command resolver is required")
	ErrProviderCommandRequired         = errors.New("resolved provider command is required")
)

// ProviderCommandMode controls whether default adapters may use their
// host-local command selection. The zero value preserves the Local product's
// existing behavior. ResolverRequired makes the injected resolver
// authoritative for every provider and forces Claude onto its resolver-backed
// ACP path instead of allowing host environment variables to select the SDK
// sidecar protocol.
type ProviderCommandMode string

const (
	ProviderCommandModeHostDefault      ProviderCommandMode = ""
	ProviderCommandModeResolverRequired ProviderCommandMode = "resolver-required"
)

func providerCommandResolverForMode(
	resolver ProviderCommandResolver,
	mode ProviderCommandMode,
) ProviderCommandResolver {
	if mode == ProviderCommandModeHostDefault || resolver != nil {
		return resolver
	}
	return func(context.Context, string) (ProviderCommand, error) {
		return ProviderCommand{}, ErrProviderCommandResolverRequired
	}
}

func providerCommandModeRequiresResolver(mode ProviderCommandMode) bool {
	// Unknown non-zero modes fail closed rather than silently restoring host
	// command discovery in a restricted composition.
	return mode != ProviderCommandModeHostDefault
}

func resolveProviderCommand(
	ctx context.Context,
	resolver ProviderCommandResolver,
	provider string,
	fallback []string,
) (ProviderCommand, error) {
	if resolver == nil {
		return ProviderCommand{Command: append([]string(nil), fallback...)}, nil
	}

	resolved, err := resolver(ctx, provider)
	if err != nil {
		return ProviderCommand{}, fmt.Errorf("resolve provider command %q: %w", provider, err)
	}
	if len(resolved.Command) == 0 || strings.TrimSpace(resolved.Command[0]) == "" {
		return ProviderCommand{}, fmt.Errorf("resolve provider command %q: %w", provider, ErrProviderCommandRequired)
	}
	for _, arg := range resolved.Command {
		if strings.ContainsRune(arg, '\x00') {
			return ProviderCommand{}, fmt.Errorf("resolve provider command %q: command contains NUL", provider)
		}
	}
	for _, entry := range resolved.Env {
		if strings.ContainsRune(entry, '\x00') {
			return ProviderCommand{}, fmt.Errorf("resolve provider command %q: environment contains NUL", provider)
		}
	}
	return ProviderCommand{
		Command: append([]string(nil), resolved.Command...),
		Env:     append([]string(nil), resolved.Env...),
	}, nil
}
