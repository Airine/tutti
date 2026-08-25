package agent

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestServiceRejectsInvalidGitPatchBeforeBackend(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		input ApplyGitPatchInput
	}{
		{
			name:  "empty diff",
			input: ApplyGitPatchInput{Cwd: "/workspace/repo", Diff: " \n\t "},
		},
		{
			name: "oversized diff",
			input: ApplyGitPatchInput{
				Cwd:  "/workspace/repo",
				Diff: strings.Repeat("x", maxGitPatchInputBytes+1),
			},
		},
		{
			name: "invalid utf8",
			input: ApplyGitPatchInput{
				Cwd:  "/workspace/repo",
				Diff: string([]byte{'d', 'i', 'f', 'f', 0xff}),
			},
		},
		{
			name:  "nul byte",
			input: ApplyGitPatchInput{Cwd: "/workspace/repo", Diff: "diff\x00payload"},
		},
		{
			name: "unknown target",
			input: ApplyGitPatchInput{
				Cwd:    "/workspace/repo",
				Diff:   "diff payload",
				Target: ApplyGitPatchTarget("CANARY-target"),
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			backend := &recordingGitExecutionBackend{}
			service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), backend)
			if err != nil {
				t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
			}
			result, err := service.ApplyGitPatchForPath(
				context.Background(),
				"workspace-1",
				test.input,
			)
			if !errors.Is(err, ErrInvalidArgument) ||
				result.Status != ApplyGitPatchStatusError ||
				len(backend.scopes) != 0 {
				t.Fatalf("ApplyGitPatchForPath() = (%#v, %v), scopes = %#v", result, err, backend.scopes)
			}
		})
	}
}

func TestServiceNormalizesDefaultGitPatchTargetBeforeBackend(t *testing.T) {
	t.Parallel()

	backend := &recordingGitExecutionBackend{applyResult: ApplyGitPatchResult{
		Status: ApplyGitPatchStatusSuccess,
	}}
	service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), backend)
	if err != nil {
		t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
	}
	_, err = service.ApplyGitPatchForPath(context.Background(), "workspace-1", ApplyGitPatchInput{
		Cwd:  "/workspace/repo",
		Diff: "diff payload",
	})
	if err != nil {
		t.Fatalf("ApplyGitPatchForPath() error = %v", err)
	}
	if backend.applyInput.Target != ApplyGitPatchTargetUnstaged {
		t.Fatalf("backend target = %q, want %q", backend.applyInput.Target, ApplyGitPatchTargetUnstaged)
	}
}
