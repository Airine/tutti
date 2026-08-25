package agent

import (
	"context"
	"strings"

	"github.com/tutti-os/tutti/services/tuttid/biz/agentprovider"
)

func composerDefaultReasoningEffort(provider string) string {
	return composerProfileFor(provider).DefaultReasoningEffort
}

func composerDefaultModel(
	ctx context.Context,
	provider string,
	catalog AgentModelCatalog,
) string {
	_, enforced := enforcedAgentModelCatalog(catalog)
	if (enforced || composerOptionsProviderUsesModelCatalog(provider)) && catalog != nil {
		result, err := catalog.ListModels(ctx, provider)
		if err == nil {
			for _, model := range result.Models {
				modelID := strings.TrimSpace(model.ID)
				if model.IsDefault && modelID != "" {
					return modelID
				}
			}
		}
		if enforced {
			// An enforced catalog is authoritative. Never fall through to
			// provider config files or an uncontrolled provider default.
			return ""
		}
	}
	switch provider {
	case agentprovider.Codex:
		return strings.TrimSpace(readCodexConfiguredDefaultModel())
	case agentprovider.ClaudeCode:
		return strings.TrimSpace(readClaudeCodeConfiguredDefaultModel())
	default:
		return ""
	}
}
