package agentruntime

import (
	"os"
	"path/filepath"
	"testing"
)

func TestClaudeSettingsBaseURLReadsUserSettingsEnv(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	settingsDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(settingsDir, 0o700); err != nil {
		t.Fatalf("create settings dir: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(settingsDir, "settings.json"),
		[]byte(`{"env":{"ANTHROPIC_BASE_URL":"https://anthropic.user.test"}}`),
		0o600,
	); err != nil {
		t.Fatalf("write settings: %v", err)
	}

	if got := claudeSettingsBaseURL(""); got != "https://anthropic.user.test" {
		t.Fatalf("claude settings base URL = %q, want user settings URL", got)
	}
}

func TestClaudeSettingsBaseURLPrefersProjectLocalSettings(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
		t.Fatalf("create user settings dir: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(home, ".claude", "settings.json"),
		[]byte(`{"env":{"ANTHROPIC_BASE_URL":"https://anthropic.user.test"}}`),
		0o600,
	); err != nil {
		t.Fatalf("write user settings: %v", err)
	}
	project := filepath.Join(t.TempDir(), "project", "nested")
	if err := os.MkdirAll(filepath.Join(project, ".claude"), 0o700); err != nil {
		t.Fatalf("create project settings dir: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(project, ".claude", "settings.local.json"),
		[]byte(`{"env":{"ANTHROPIC_BASE_URL":"https://anthropic.project.test"}}`),
		0o600,
	); err != nil {
		t.Fatalf("write project settings: %v", err)
	}

	if got := claudeSettingsBaseURL(project); got != "https://anthropic.project.test" {
		t.Fatalf("claude settings base URL = %q, want project settings URL", got)
	}
}

func TestProviderRuntimeConfigRestrictedModeIgnoresHostEnvironment(t *testing.T) {
	t.Setenv("ANTHROPIC_BASE_URL", "https://anthropic.host.test")
	t.Setenv("OPENAI_BASE_URL", "https://openai.host.test")

	for _, test := range []struct {
		name     string
		provider string
		envKey   string
	}{
		{name: "claude", provider: ProviderClaudeCode, envKey: "ANTHROPIC_BASE_URL"},
		{name: "codex", provider: ProviderCodex, envKey: "OPENAI_BASE_URL"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := providerRuntimeConfig(Session{}, test.provider, false); got != nil {
				t.Fatalf("restricted provider runtime config = %#v, want nil", got)
			}

			assignmentURL := "https://" + test.name + ".assignment.test"
			got := providerRuntimeConfig(Session{
				Env: []string{test.envKey + "=" + assignmentURL},
			}, test.provider, false)
			if got["baseUrl"] != assignmentURL {
				t.Fatalf("restricted provider runtime config = %#v, want assignment URL %q", got, assignmentURL)
			}
		})
	}
}

func TestProviderRuntimeConfigRestrictedModeDoesNotReadHostConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")

	claudeSettingsDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(claudeSettingsDir, 0o700); err != nil {
		t.Fatalf("create Claude settings dir: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(claudeSettingsDir, "settings.json"),
		[]byte(`{"env":{"ANTHROPIC_BASE_URL":"https://anthropic.host-config.test"}}`),
		0o600,
	); err != nil {
		t.Fatalf("write Claude settings: %v", err)
	}

	codexHome := filepath.Join(home, ".codex")
	if err := os.MkdirAll(codexHome, 0o700); err != nil {
		t.Fatalf("create Codex home: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(codexHome, "config.toml"),
		[]byte("chatgpt_base_url = \"https://codex.host-config.test\"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write Codex config: %v", err)
	}

	for _, provider := range []string{ProviderClaudeCode, ProviderCodex} {
		if got := providerRuntimeConfig(Session{}, provider, false); got != nil {
			t.Fatalf("restricted %s runtime config = %#v, want nil", provider, got)
		}
		if got := providerRuntimeConfig(Session{}, provider, true); got == nil {
			t.Fatalf("Local %s runtime config = nil, want host config discovery", provider)
		}
	}
}
