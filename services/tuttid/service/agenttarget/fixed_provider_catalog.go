package agenttarget

import (
	"context"
	"errors"
	"strings"
	"time"

	agentproviderbiz "github.com/tutti-os/tutti/services/tuttid/biz/agentprovider"
	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

var (
	ErrFixedProviderTargetProvidersRequired = errors.New("fixed provider target providers are required")
	ErrFixedProviderTargetProviderInvalid   = errors.New("fixed provider target provider is invalid")
	ErrFixedProviderTargetUnavailable       = errors.New("fixed provider target is unavailable")
)

// FixedProviderCatalog is the immutable AgentTarget projection for a fixed
// assignment. It is derived only from the verified provider manifest and
// never reads user-created or historical targets from the Local SQLite store.
type FixedProviderCatalog struct {
	targets []agenttargetbiz.Target
	byID    map[string]agenttargetbiz.Target
}

func NewFixedProviderCatalog(providers []string) (*FixedProviderCatalog, error) {
	if len(providers) == 0 {
		return nil, ErrFixedProviderTargetProvidersRequired
	}

	defaults := agenttargetbiz.DefaultSystemTargets(time.Now().UTC().UnixMilli())
	defaultByProvider := make(map[string]agenttargetbiz.Target, len(defaults))
	for _, target := range defaults {
		defaultByProvider[target.Provider] = target
	}

	catalog := &FixedProviderCatalog{
		targets: make([]agenttargetbiz.Target, 0, len(providers)),
		byID:    make(map[string]agenttargetbiz.Target, len(providers)),
	}
	seenProviders := make(map[string]struct{}, len(providers))
	for _, provider := range providers {
		normalized := agentproviderbiz.Normalize(provider)
		if normalized == "" {
			return nil, ErrFixedProviderTargetProviderInvalid
		}
		if _, seen := seenProviders[normalized]; seen {
			continue
		}
		seenProviders[normalized] = struct{}{}

		// The public AgentTarget contract currently represents the first
		// iteration providers only. Other configured runtimes remain visible in
		// the provider manifest but cannot be selected through a fabricated Local
		// target until that contract gains a matching launch-ref shape.
		target, supported := defaultByProvider[normalized]
		if !supported {
			continue
		}
		catalog.targets = append(catalog.targets, target)
		catalog.byID[target.ID] = target
	}
	if len(catalog.targets) == 0 {
		return nil, ErrFixedProviderTargetUnavailable
	}
	return catalog, nil
}

func (c *FixedProviderCatalog) List(ctx context.Context) ([]agenttargetbiz.Target, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c == nil {
		return nil, ErrFixedProviderTargetProvidersRequired
	}
	return append([]agenttargetbiz.Target(nil), c.targets...), nil
}

func (c *FixedProviderCatalog) GetAgentTarget(
	ctx context.Context,
	id string,
) (agenttargetbiz.Target, error) {
	if err := ctx.Err(); err != nil {
		return agenttargetbiz.Target{}, err
	}
	if c == nil {
		return agenttargetbiz.Target{}, ErrFixedProviderTargetProvidersRequired
	}
	target, ok := c.byID[strings.TrimSpace(id)]
	if !ok {
		return agenttargetbiz.Target{}, workspacedata.ErrAgentTargetNotFound
	}
	return target, nil
}
