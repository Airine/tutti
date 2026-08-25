package agent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	agenttargetbiz "github.com/tutti-os/tutti/services/tuttid/biz/agenttarget"
)

func TestEnforcedModelCatalogControlsCreateAndUpdate(t *testing.T) {
	t.Parallel()

	catalog := fixedClaudeModelCatalog(t)
	runtime := newFakeRuntime()
	service := newTestService(runtime)
	service.ModelCatalog = catalog

	forbidden := "claude-forbidden"
	_, err := service.Create(context.Background(), "assignment-1", CreateSessionInput{
		AgentSessionID: "forbidden-create",
		AgentTargetID:  agenttargetbiz.IDLocalClaudeCode,
		Model:          &forbidden,
	})
	var invalid *InvalidModelError
	if !errors.As(err, &invalid) || len(runtime.startCalls) != 0 {
		t.Fatalf("Create(forbidden) error = %#v, start calls = %#v", err, runtime.startCalls)
	}

	created, err := service.Create(context.Background(), "assignment-1", CreateSessionInput{
		AgentSessionID: "allowed-create",
		AgentTargetID:  agenttargetbiz.IDLocalClaudeCode,
	})
	if err != nil {
		t.Fatalf("Create(default) error = %v", err)
	}
	if created.Settings == nil || created.Settings.Model != "claude-default" ||
		len(runtime.startCalls) != 1 || runtime.startCalls[0].Model != "claude-default" {
		t.Fatalf("Create(default) session = %#v, starts = %#v", created, runtime.startCalls)
	}

	_, err = service.UpdateSettings(context.Background(), "assignment-1", created.ID, ComposerSettingsPatch{
		Model: &forbidden,
	})
	if !errors.As(err, &invalid) {
		t.Fatalf("UpdateSettings(forbidden) error = %T %[1]v", err)
	}
	unchanged, ok := runtime.Session("assignment-1", created.ID)
	if !ok || unchanged.Settings == nil || unchanged.Settings.Model != "claude-default" {
		t.Fatalf("runtime model changed after rejection: %#v", unchanged)
	}
}

func TestEnforcedModelCatalogControlsResume(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name      string
		model     string
		wantModel string
		wantErr   bool
	}{
		{name: "empty resolves default", wantModel: "claude-default"},
		{name: "allowed explicit", model: "claude-review", wantModel: "claude-review"},
		{name: "forbidden", model: "claude-forbidden", wantErr: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := newFakeRuntime()
			service := NewService(runtime)
			service.ModelCatalog = fixedClaudeModelCatalog(t)
			service.SessionReader = &fakeSessionReader{sessions: map[string]PersistedSession{
				"assignment-1:session-1": {
					ID:          "session-1",
					WorkspaceID: "assignment-1",
					Provider:    "claude-code",
					Cwd:         "/workspace",
					Settings:    ComposerSettings{Model: test.model},
					Status:      "ready",
				},
			}}

			_, err := service.ensureRuntimeSessionResult(context.Background(), "assignment-1", "session-1")
			if test.wantErr {
				var invalid *InvalidModelError
				if !errors.As(err, &invalid) || len(runtime.resumeCalls) != 0 {
					t.Fatalf("resume error = %#v, calls = %#v", err, runtime.resumeCalls)
				}
				return
			}
			if err != nil {
				t.Fatalf("resume error = %v", err)
			}
			if len(runtime.resumeCalls) != 1 || runtime.resumeCalls[0].Settings.Model != test.wantModel {
				t.Fatalf("resume calls = %#v", runtime.resumeCalls)
			}
		})
	}
}

func TestEnforcedModelCatalogReplacesClaudeDiscoveryAndHostSkillScan(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	skillDir := filepath.Join(home, ".claude", "skills", "host-only")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatalf("MkdirAll() error = %v", err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("---\nname: host-only\n---\n"), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}

	runtime := newFakeRuntime()
	service := NewService(runtime)
	service.ModelCatalog = fixedClaudeModelCatalog(t)
	options, err := service.GetComposerOptions(context.Background(), ComposerOptionsInput{
		Provider: "claude-code",
	})
	if err != nil {
		t.Fatalf("GetComposerOptions() error = %v", err)
	}
	gotModels := make([]string, 0, len(options.ModelConfig.Options))
	for _, option := range options.ModelConfig.Options {
		gotModels = append(gotModels, option.Value)
	}
	if !reflect.DeepEqual(gotModels, []string{"claude-default", "claude-review"}) ||
		options.EffectiveSettings.Model != "claude-default" {
		t.Fatalf("model policy options = %#v, effective = %#v", options.ModelConfig, options.EffectiveSettings)
	}
	if len(options.Skills) != 0 || len(runtime.startCalls) != 0 {
		t.Fatalf("fixed catalog used host discovery: skills=%#v starts=%#v", options.Skills, runtime.startCalls)
	}
}

func fixedClaudeModelCatalog(t *testing.T) *FixedProviderRuntimeCatalog {
	t.Helper()
	catalog, err := NewFixedProviderRuntimeCatalog(FixedProviderRuntimeCatalogConfig{
		Providers: []FixedProviderRuntimeConfig{{
			Provider: "claude-code",
			Command:  []string{"/opt/tutti/bin/claude-agent-acp"},
			Models: []AgentModelOption{
				{ID: "claude-default", IsDefault: true},
				{ID: "claude-review"},
			},
		}},
	})
	if err != nil {
		t.Fatalf("NewFixedProviderRuntimeCatalog() error = %v", err)
	}
	return catalog
}
