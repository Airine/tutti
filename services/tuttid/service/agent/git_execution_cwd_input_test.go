package agent

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestNormalizeGitExecutionCWD(t *testing.T) {
	t.Parallel()

	valid, err := normalizeGitExecutionCWD("  /workspace/设计 notes  ")
	if err != nil || valid != "/workspace/设计 notes" {
		t.Fatalf("normalizeGitExecutionCWD(valid) = (%q, %v)", valid, err)
	}

	invalid := []string{
		"",
		strings.Repeat("x", maxGitExecutionCWDBytes+1),
		strings.Repeat("界", maxGitExecutionCWDBytes/3+1),
		string([]byte{'/', 'w', 0xff}),
		"/workspace/repo\x00secret",
		"/workspace/repo\nsecret",
	}
	for _, value := range invalid {
		value := value
		t.Run("invalid", func(t *testing.T) {
			t.Parallel()
			if got, err := normalizeGitExecutionCWD(value); got != "" || !errors.Is(err, ErrInvalidArgument) {
				t.Fatalf("normalizeGitExecutionCWD(%q) = (%q, %v)", value, got, err)
			}
		})
	}
}

func TestServiceRejectsUnsafeGitCWDsBeforeBackend(t *testing.T) {
	t.Parallel()

	operations := []struct {
		name string
		run  func(*Service, string) error
	}{
		{
			name: "list branches",
			run: func(service *Service, cwd string) error {
				_, err := service.ListGitBranchesForPath(context.Background(), "workspace-1", cwd)
				return err
			},
		},
		{
			name: "patch support",
			run: func(service *Service, cwd string) error {
				_, err := service.ResolveGitPatchSupportForPath(context.Background(), "workspace-1", cwd)
				return err
			},
		},
		{
			name: "apply patch",
			run: func(service *Service, cwd string) error {
				_, err := service.ApplyGitPatchForPath(context.Background(), "workspace-1", ApplyGitPatchInput{
					Cwd:  cwd,
					Diff: "diff payload",
				})
				return err
			},
		},
	}
	invalid := []string{
		strings.Repeat("x", maxGitExecutionCWDBytes+1),
		strings.Repeat("界", maxGitExecutionCWDBytes/3+1),
		string([]byte{'/', 'w', 0xff}),
		"/workspace/repo\x00secret",
		"/workspace/repo\nsecret",
	}
	for _, operation := range operations {
		operation := operation
		for _, cwd := range invalid {
			cwd := cwd
			t.Run(operation.name, func(t *testing.T) {
				t.Parallel()
				backend := &recordingGitExecutionBackend{}
				service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), backend)
				if err != nil {
					t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
				}
				if err := operation.run(service, cwd); !errors.Is(err, ErrInvalidArgument) {
					t.Fatalf("operation error = %v, want %v", err, ErrInvalidArgument)
				}
				if len(backend.scopes) != 0 {
					t.Fatalf("backend scopes = %#v, want no calls", backend.scopes)
				}
			})
		}
	}
}

func TestRunnerGitExecutionBackendRejectsUnsafeCWDTextBeforeClient(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerGitClient{}
	backend := newRunnerGitBackendForTest(t, client)
	for _, cwd := range []string{
		strings.Repeat("x", maxGitExecutionCWDBytes+1),
		strings.Repeat("界", maxGitExecutionCWDBytes/3+1),
		string([]byte{'/', 'w', 0xff}),
		"/workspace/repo\x00secret",
		"/workspace/repo\nsecret",
	} {
		if _, err := backend.ListBranches(context.Background(), GitExecutionScope{
			WorkspaceID: "assignment-1",
			CWD:         cwd,
		}); !errors.Is(err, ErrRunnerGitPathEscapesRoot) {
			t.Fatalf("ListBranches(%q) error = %v, want %v", cwd, err, ErrRunnerGitPathEscapesRoot)
		}
	}
	if client.callCount != 0 {
		t.Fatalf("runner client call count = %d, want 0", client.callCount)
	}
}

func TestRunnerGitExecutionBackendRejectsUnsafeLogicalRootText(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerGitClient{}
	for _, root := range []string{
		"/" + strings.Repeat("x", maxGitExecutionCWDBytes),
		"/workspace/" + string([]byte{0xff}),
		"/workspace/repo\nsecret",
	} {
		backend, err := NewRunnerGitExecutionBackend(client, "assignment-1", root)
		if backend != nil || !errors.Is(err, ErrRunnerGitPathEscapesRoot) {
			t.Fatalf("NewRunnerGitExecutionBackend(%q) = (%#v, %v), want nil, %v", root, backend, err, ErrRunnerGitPathEscapesRoot)
		}
	}
}
