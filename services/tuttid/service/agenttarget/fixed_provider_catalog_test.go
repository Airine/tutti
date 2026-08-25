package agenttarget

import (
	"context"
	"errors"
	"testing"

	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func TestFixedProviderCatalogProjectsOnlyManifestTargets(t *testing.T) {
	t.Parallel()

	catalog, err := NewFixedProviderCatalog([]string{"claude", "hermes", "codex"})
	if err != nil {
		t.Fatalf("NewFixedProviderCatalog() error = %v", err)
	}
	targets, err := catalog.List(context.Background())
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(targets) != 2 ||
		targets[0].ID != agenttargetbiz.IDLocalClaudeCode ||
		targets[1].ID != agenttargetbiz.IDLocalCodex {
		t.Fatalf("List() = %#v", targets)
	}

	// Returned values cannot mutate the catalog projection.
	targets[0].Name = "mutated"
	again, err := catalog.List(context.Background())
	if err != nil {
		t.Fatalf("List() second error = %v", err)
	}
	if again[0].Name == "mutated" {
		t.Fatal("List() exposed mutable catalog state")
	}
}

func TestFixedProviderCatalogRejectsTargetsOutsideManifest(t *testing.T) {
	t.Parallel()

	catalog, err := NewFixedProviderCatalog([]string{"codex"})
	if err != nil {
		t.Fatalf("NewFixedProviderCatalog() error = %v", err)
	}
	if _, err := catalog.GetAgentTarget(context.Background(), agenttargetbiz.IDLocalCodex); err != nil {
		t.Fatalf("GetAgentTarget(codex) error = %v", err)
	}
	if _, err := catalog.GetAgentTarget(context.Background(), agenttargetbiz.IDLocalClaudeCode); !errors.Is(err, workspacedata.ErrAgentTargetNotFound) {
		t.Fatalf("GetAgentTarget(claude) error = %v, want not found", err)
	}
	if _, err := catalog.GetAgentTarget(context.Background(), "custom-codex"); !errors.Is(err, workspacedata.ErrAgentTargetNotFound) {
		t.Fatalf("GetAgentTarget(custom) error = %v, want not found", err)
	}
}

func TestFixedProviderCatalogFailsClosed(t *testing.T) {
	t.Parallel()

	if _, err := NewFixedProviderCatalog(nil); !errors.Is(err, ErrFixedProviderTargetProvidersRequired) {
		t.Fatalf("NewFixedProviderCatalog(nil) error = %v", err)
	}
	if _, err := NewFixedProviderCatalog([]string{"not-a-provider"}); !errors.Is(err, ErrFixedProviderTargetProviderInvalid) {
		t.Fatalf("NewFixedProviderCatalog(invalid) error = %v", err)
	}
	if _, err := NewFixedProviderCatalog([]string{"hermes"}); !errors.Is(err, ErrFixedProviderTargetUnavailable) {
		t.Fatalf("NewFixedProviderCatalog(unsupported only) error = %v", err)
	}
}
