package agent

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	executionbackend "github.com/tutti-os/tutti/packages/execution/backend"
)

func TestNewServiceInstallsLocalGitExecutionBackend(t *testing.T) {
	service := NewService(newFakeRuntime())
	backend, err := service.gitBackend()
	if err != nil {
		t.Fatalf("gitBackend() error = %v", err)
	}
	if _, ok := backend.(*LocalGitExecutionBackend); !ok {
		t.Fatalf("git backend = %T, want *LocalGitExecutionBackend", backend)
	}
}

func TestNewServiceWithGitExecutionBackendRejectsNil(t *testing.T) {
	var typedNil *recordingGitExecutionBackend
	for _, tt := range []struct {
		name    string
		backend GitExecutionBackend
	}{
		{name: "nil"},
		{name: "typed nil", backend: typedNil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), tt.backend)
			if service != nil || !errors.Is(err, ErrGitExecutionBackendRequired) {
				t.Fatalf("NewServiceWithGitExecutionBackend() = (%#v, %v), want nil, %v", service, err, ErrGitExecutionBackendRequired)
			}
		})
	}
}

func TestNewRunnerGitExecutionBackendRejectsInvalidConfiguration(t *testing.T) {
	client := &recordingRunnerGitClient{}
	var typedNilClient *recordingRunnerGitClient
	tests := []struct {
		name         string
		client       RunnerGitClient
		assignmentID string
		logicalRoot  string
		wantErr      error
	}{
		{
			name:         "nil client",
			assignmentID: "assignment-1",
			logicalRoot:  "/workspace",
			wantErr:      ErrRunnerGitClientRequired,
		},
		{
			name:         "typed nil client",
			client:       typedNilClient,
			assignmentID: "assignment-1",
			logicalRoot:  "/workspace",
			wantErr:      ErrRunnerGitClientRequired,
		},
		{
			name:        "empty assignment",
			client:      client,
			logicalRoot: "/workspace",
			wantErr:     ErrRunnerGitAssignmentRequired,
		},
		{
			name:         "empty logical root",
			client:       client,
			assignmentID: "assignment-1",
			wantErr:      ErrRunnerGitLogicalRootRequired,
		},
		{
			name:         "relative logical root",
			client:       client,
			assignmentID: "assignment-1",
			logicalRoot:  "workspace",
			wantErr:      ErrRunnerGitPathEscapesRoot,
		},
		{
			name:         "logical filesystem root",
			client:       client,
			assignmentID: "assignment-1",
			logicalRoot:  "/",
			wantErr:      ErrRunnerGitPathEscapesRoot,
		},
		{
			name:         "traversing logical root",
			client:       client,
			assignmentID: "assignment-1",
			logicalRoot:  "/workspace/../etc",
			wantErr:      ErrRunnerGitPathEscapesRoot,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backend, err := NewRunnerGitExecutionBackend(tt.client, tt.assignmentID, tt.logicalRoot)
			if backend != nil || !errors.Is(err, tt.wantErr) {
				t.Fatalf("NewRunnerGitExecutionBackend() = (%#v, %v), want nil, %v", backend, err, tt.wantErr)
			}
		})
	}
	backend, err := NewRunnerGitExecutionBackend(client, " assignment-1 ", "/assignment/workspace")
	if err != nil {
		t.Fatalf("NewRunnerGitExecutionBackend(valid) error = %v", err)
	}
	if binding := backend.RunnerGitExecutionBinding(); binding.AssignmentID != "assignment-1" || binding.LogicalRoot != "/assignment/workspace" {
		t.Fatalf("RunnerGitExecutionBinding() = %#v", binding)
	}
	if binding, ok := RunnerGitBackendBinding(backend); !ok || binding.AssignmentID != "assignment-1" || binding.LogicalRoot != "/assignment/workspace" {
		t.Fatalf("RunnerGitBackendBinding() = (%#v, %t)", binding, ok)
	}
	if _, ok := RunnerGitBackendBinding(&recordingGitExecutionBackend{}); ok {
		t.Fatal("arbitrary Git backend acquired runner provenance")
	}
}

func TestUnconfiguredServiceGitAccessorFailsClosed(t *testing.T) {
	service := &Service{}
	_, err := service.ListGitBranchesForPath(context.Background(), "workspace-1", "/workspace/repo")
	if !errors.Is(err, ErrGitExecutionBackendRequired) {
		t.Fatalf("ListGitBranchesForPath() error = %v, want %v", err, ErrGitExecutionBackendRequired)
	}
}

func TestServiceDelegatesCompleteGitUseCases(t *testing.T) {
	runtime := newFakeRuntime()
	runtime.sessions["workspace-1:session-1"] = RuntimeSession{
		ID:          "session-1",
		WorkspaceID: "workspace-1",
		Cwd:         "/workspace/session-repo",
	}
	backend := &recordingGitExecutionBackend{
		branchResult: GitBranches{Branches: []string{"main"}, CurrentBranch: "main"},
		diffResult: GitDiffResult{
			Status:         GitDiffStatusReady,
			Root:           "/workspace",
			UntrackedPaths: []string{"new.txt"},
		},
		supportResult: GitPatchSupport{
			Supported: true,
			Root:      "/workspace/repo",
		},
		applyResult: ApplyGitPatchResult{
			Status:       ApplyGitPatchStatusSuccess,
			AppliedPaths: []string{"a.txt"},
		},
	}
	service, err := NewServiceWithGitExecutionBackend(runtime, backend)
	if err != nil {
		t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
	}
	service.SessionCWDResolver = &recordingSessionCWDResolver{result: "/workspace"}

	if _, err := service.ListGitBranches(context.Background(), "workspace-1", "session-1"); err != nil {
		t.Fatalf("ListGitBranches() error = %v", err)
	}
	if _, err := service.ListGitBranchesForPath(context.Background(), "workspace-1", "/workspace/path-repo"); err != nil {
		t.Fatalf("ListGitBranchesForPath() error = %v", err)
	}
	if _, err := service.ReadWorkspaceGitDiff(context.Background(), "workspace-1"); err != nil {
		t.Fatalf("ReadWorkspaceGitDiff() error = %v", err)
	}
	if _, err := service.ResolveGitPatchSupportForPath(context.Background(), "workspace-1", "/workspace/repo"); err != nil {
		t.Fatalf("ResolveGitPatchSupportForPath() error = %v", err)
	}
	if _, err := service.ApplyGitPatchForPath(context.Background(), "workspace-1", ApplyGitPatchInput{
		Cwd:         "/workspace/repo",
		Diff:        "diff payload",
		Revert:      true,
		Atomic:      true,
		Target:      ApplyGitPatchTargetStaged,
		AllowBinary: true,
	}); err != nil {
		t.Fatalf("ApplyGitPatchForPath() error = %v", err)
	}

	wantScopes := []GitExecutionScope{
		{WorkspaceID: "workspace-1", CWD: "/workspace/session-repo"},
		{WorkspaceID: "workspace-1", CWD: "/workspace/path-repo"},
		{WorkspaceID: "workspace-1", CWD: "/workspace"},
		{WorkspaceID: "workspace-1", CWD: "/workspace/repo"},
		{WorkspaceID: "workspace-1", CWD: "/workspace/repo"},
	}
	if !slices.Equal(backend.scopes, wantScopes) {
		t.Fatalf("backend scopes = %#v, want %#v", backend.scopes, wantScopes)
	}
	if backend.applyInput != (GitPatchExecutionInput{
		Diff:        "diff payload",
		Revert:      true,
		Atomic:      true,
		Target:      ApplyGitPatchTargetStaged,
		AllowBinary: true,
	}) {
		t.Fatalf("backend apply input = %#v", backend.applyInput)
	}
}

func TestRunnerGitExecutionBackendRejectsInvalidScopesBeforeClient(t *testing.T) {
	client := &recordingRunnerGitClient{}
	backend := newRunnerGitBackendForTest(t, client)
	tests := []struct {
		name    string
		scope   GitExecutionScope
		wantErr error
	}{
		{
			name:    "workspace mismatch",
			scope:   GitExecutionScope{WorkspaceID: "assignment-2", CWD: "/workspace/repo"},
			wantErr: ErrRunnerGitWorkspaceMismatch,
		},
		{
			name:    "empty cwd",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1"},
			wantErr: ErrRunnerGitCWDRequired,
		},
		{
			name:    "parent traversal",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1", CWD: "../repo"},
			wantErr: ErrRunnerGitPathEscapesRoot,
		},
		{
			name:    "embedded parent traversal",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1", CWD: "src/../repo"},
			wantErr: ErrRunnerGitPathEscapesRoot,
		},
		{
			name:    "foreign absolute",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1", CWD: "/etc"},
			wantErr: ErrRunnerGitPathEscapesRoot,
		},
		{
			name:    "windows drive",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1", CWD: `C:\Windows`},
			wantErr: ErrRunnerGitPathEscapesRoot,
		},
		{
			name:    "unc",
			scope:   GitExecutionScope{WorkspaceID: "assignment-1", CWD: `\\server\share`},
			wantErr: ErrRunnerGitPathEscapesRoot,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := backend.ListBranches(context.Background(), tt.scope)
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("ListBranches() error = %v, want %v", err, tt.wantErr)
			}
		})
	}
	if client.callCount != 0 {
		t.Fatalf("runner client call count = %d, want 0", client.callCount)
	}
}

func TestRunnerGitExecutionBackendRejectsInvalidPatchBeforeClient(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerGitClient{}
	backend := newRunnerGitBackendForTest(t, client)
	result, err := backend.ApplyPatch(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	}, GitPatchExecutionInput{
		Diff: strings.Repeat("x", maxGitPatchInputBytes+1),
	})
	if !errors.Is(err, ErrInvalidArgument) ||
		result.Status != "" ||
		client.callCount != 0 {
		t.Fatalf("ApplyPatch() = (%#v, %v), client calls = %d", result, err, client.callCount)
	}
}

func TestRunnerGitExecutionBackendNormalizesAndClonesRequestsAndResults(t *testing.T) {
	client := &recordingRunnerGitClient{
		branchResult: GitBranches{
			Branches:      []string{"main", "feature/x"},
			CurrentBranch: "main",
		},
		applyResult: ApplyGitPatchResult{
			Status:          ApplyGitPatchStatusPartialSuccess,
			AppliedPaths:    []string{"a.txt"},
			SkippedPaths:    []string{"b.txt"},
			ConflictedPaths: []string{"c.txt"},
		},
	}
	backend := newRunnerGitBackendForTest(t, client)

	branches, err := backend.ListBranches(context.Background(), GitExecutionScope{
		WorkspaceID: " assignment-1 ",
		CWD:         "repo",
	})
	if err != nil {
		t.Fatalf("ListBranches() error = %v", err)
	}
	if client.lastScope != (RunnerGitScope{AssignmentID: "assignment-1", CWD: "/workspace/repo"}) {
		t.Fatalf("runner scope = %#v", client.lastScope)
	}
	client.branchResult.Branches[0] = "mutated"
	if !slices.Equal(branches.Branches, []string{"main", "feature/x"}) {
		t.Fatalf("branches alias client result: %#v", branches.Branches)
	}

	applyResult, err := backend.ApplyPatch(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	}, GitPatchExecutionInput{
		Diff:   "diff payload",
		Revert: true,
		Target: ApplyGitPatchTargetUnstaged,
	})
	if err != nil {
		t.Fatalf("ApplyPatch() error = %v", err)
	}
	if client.lastPatchRequest.Scope.CWD != "/workspace/repo" ||
		client.lastPatchRequest.Input.Diff != "diff payload" ||
		!client.lastPatchRequest.Input.Revert {
		t.Fatalf("runner patch request = %#v", client.lastPatchRequest)
	}
	client.applyResult.AppliedPaths[0] = "mutated"
	if !slices.Equal(applyResult.AppliedPaths, []string{"a.txt"}) {
		t.Fatalf("apply result aliases client result: %#v", applyResult.AppliedPaths)
	}
}

func TestRunnerGitExecutionBackendRejectsMismatchedResultScopes(t *testing.T) {
	t.Parallel()

	operations := []struct {
		name      string
		operation RunnerGitOperation
		setScope  func(*recordingRunnerGitClient, *RunnerGitScope)
		run       func(*RunnerGitExecutionBackend) error
	}{
		{
			name:      "list branches",
			operation: RunnerGitOperationListBranches,
			setScope: func(client *recordingRunnerGitClient, scope *RunnerGitScope) {
				client.branchScope = scope
			},
			run: func(backend *RunnerGitExecutionBackend) error {
				_, err := backend.ListBranches(context.Background(), GitExecutionScope{
					WorkspaceID: "assignment-1",
					CWD:         "/workspace",
				})
				return err
			},
		},
		{
			name:      "read diff",
			operation: RunnerGitOperationReadDiff,
			setScope: func(client *recordingRunnerGitClient, scope *RunnerGitScope) {
				client.diffScope = scope
			},
			run: func(backend *RunnerGitExecutionBackend) error {
				_, err := backend.ReadDiff(context.Background(), GitExecutionScope{
					WorkspaceID: "assignment-1",
					CWD:         "/workspace",
				})
				return err
			},
		},
		{
			name:      "patch support",
			operation: RunnerGitOperationPatchSupport,
			setScope: func(client *recordingRunnerGitClient, scope *RunnerGitScope) {
				client.supportScope = scope
			},
			run: func(backend *RunnerGitExecutionBackend) error {
				_, err := backend.ResolvePatchSupport(context.Background(), GitExecutionScope{
					WorkspaceID: "assignment-1",
					CWD:         "/workspace",
				})
				return err
			},
		},
		{
			name:      "apply patch",
			operation: RunnerGitOperationApplyPatch,
			setScope: func(client *recordingRunnerGitClient, scope *RunnerGitScope) {
				client.applyScope = scope
			},
			run: func(backend *RunnerGitExecutionBackend) error {
				_, err := backend.ApplyPatch(context.Background(), GitExecutionScope{
					WorkspaceID: "assignment-1",
					CWD:         "/workspace",
				}, GitPatchExecutionInput{Diff: "diff payload"})
				return err
			},
		},
	}
	mismatches := []struct {
		name  string
		scope RunnerGitScope
	}{
		{
			name:  "foreign assignment",
			scope: RunnerGitScope{AssignmentID: "CANARY-assignment-2", CWD: "/workspace"},
		},
		{
			name:  "foreign cwd",
			scope: RunnerGitScope{AssignmentID: "assignment-1", CWD: "/workspace/CANARY-foreign"},
		},
	}

	for _, operation := range operations {
		operation := operation
		for _, mismatch := range mismatches {
			mismatch := mismatch
			t.Run(operation.name+"/"+mismatch.name, func(t *testing.T) {
				t.Parallel()
				client := &recordingRunnerGitClient{
					diffResult: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace"},
					applyResult: ApplyGitPatchResult{
						Status: ApplyGitPatchStatusSuccess,
					},
				}
				operation.setScope(client, &mismatch.scope)
				backend := newRunnerGitBackendForTest(t, client)
				err := operation.run(backend)
				if !errors.Is(err, ErrRunnerGitResultScopeMismatch) {
					t.Fatalf("operation error = %v, want %v", err, ErrRunnerGitResultScopeMismatch)
				}
				assertSafeRunnerGitError(t, err, operation.operation)
				if strings.Contains(err.Error(), "CANARY") || strings.Contains(err.Error(), "assignment-2") {
					t.Fatalf("operation error leaked mismatched result scope: %q", err)
				}
			})
		}
	}
}

func TestRunnerGitExecutionBackendRejectsEscapingResultRoot(t *testing.T) {
	client := &recordingRunnerGitClient{
		supportResult: GitPatchSupport{Supported: true, Root: "/etc"},
	}
	backend := newRunnerGitBackendForTest(t, client)
	_, err := backend.ResolvePatchSupport(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	})
	if !errors.Is(err, ErrRunnerGitPathEscapesRoot) {
		t.Fatalf("ResolvePatchSupport() error = %v, want %v", err, ErrRunnerGitPathEscapesRoot)
	}
	if client.callCount != 1 {
		t.Fatalf("runner client call count = %d, want 1", client.callCount)
	}
}

func TestRunnerGitExecutionBackendNormalizesResultRoot(t *testing.T) {
	client := &recordingRunnerGitClient{
		supportResult: GitPatchSupport{Supported: true, Root: "repo"},
	}
	backend := newRunnerGitBackendForTest(t, client)
	result, err := backend.ResolvePatchSupport(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/source",
	})
	if err != nil {
		t.Fatalf("ResolvePatchSupport() error = %v", err)
	}
	if result.Root != "/workspace/repo" {
		t.Fatalf("ResolvePatchSupport() root = %q, want %q", result.Root, "/workspace/repo")
	}
	if client.lastScope != (RunnerGitScope{AssignmentID: "assignment-1", CWD: "/workspace/source"}) {
		t.Fatalf("runner scope = %#v", client.lastScope)
	}
}

func TestRunnerGitExecutionBackendPropagatesFailuresWithoutLocalFallback(t *testing.T) {
	runnerErr := errors.New("runner unavailable: CANARY_TOKEN=/srv/private/assignment.env")
	client := &recordingRunnerGitClient{
		branchErr: runnerErr,
		applyErr:  runnerErr,
	}
	backend := newRunnerGitBackendForTest(t, client)
	service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), backend)
	if err != nil {
		t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
	}

	_, err = service.ListGitBranchesForPath(context.Background(), "assignment-1", "/workspace/repo")
	if !errors.Is(err, runnerErr) {
		t.Fatalf("ListGitBranchesForPath() error = %v, want runner error", err)
	}
	assertSafeRunnerGitError(t, err, RunnerGitOperationListBranches)
	_, err = service.ApplyGitPatchForPath(context.Background(), "assignment-1", ApplyGitPatchInput{
		Cwd:  "/workspace/repo",
		Diff: "diff payload",
	})
	if !errors.Is(err, runnerErr) {
		t.Fatalf("ApplyGitPatchForPath() error = %v, want runner error", err)
	}
	assertSafeRunnerGitError(t, err, RunnerGitOperationApplyPatch)
	if client.callCount != 2 {
		t.Fatalf("runner client call count = %d, want 2", client.callCount)
	}
}

func TestWrapRunnerGitErrorReenvelopesUnsafeOuterContext(t *testing.T) {
	t.Parallel()

	cause := errors.New("typed runner transport cause")
	safe := WrapRunnerGitError(RunnerGitOperationReadDiff, cause)
	outer := fmt.Errorf("CANARY_TOKEN=/srv/private/assignment.env: %w", safe)
	err := WrapRunnerGitError(RunnerGitOperationApplyPatch, outer)

	if got := err.Error(); got != "runner execution operation failed: git_apply_patch" {
		t.Fatalf("Error() = %q", got)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("safe error leaked outer context: %q", err)
	}
	if !errors.Is(err, cause) || !errors.Is(err, executionbackend.ErrRunnerOperationFailed) {
		t.Fatalf("error lost typed cause or boundary sentinel: %v", err)
	}
	var boundary *RunnerGitBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != RunnerGitOperationApplyPatch {
		t.Fatalf("boundary = %#v", boundary)
	}
}

func TestRunnerGitExecutionBackendSanitizesRunnerResults(t *testing.T) {
	client := &recordingRunnerGitClient{
		branchResult: GitBranches{
			Branches:      []string{"main", "/srv/private/CANARY_TOKEN"},
			CurrentBranch: "main",
		},
		applyResult: ApplyGitPatchResult{
			Status:       ApplyGitPatchStatusSuccess,
			AppliedPaths: []string{"safe/file.txt", "docs/设计 notes.md"},
			ExecOutput: ApplyGitPatchExecOutput{
				Command: "git -C /srv/private apply /tmp/CANARY_TOKEN.patch",
				Stdout:  "CANARY_TOKEN",
				Stderr:  "read /srv/private/assignment.env",
			},
		},
	}
	backend := newRunnerGitBackendForTest(t, client)

	branches, err := backend.ListBranches(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	})
	if !errors.Is(err, ErrRunnerGitResultInvalid) || len(branches.Branches) != 0 || branches.CurrentBranch != "" {
		t.Fatalf("ListBranches() = (%#v, %v), want invalid empty result", branches, err)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("ListBranches() leaked invalid runner result: %q", err)
	}

	result, err := backend.ApplyPatch(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	}, GitPatchExecutionInput{Diff: "diff payload"})
	if err != nil {
		t.Fatalf("ApplyPatch() error = %v", err)
	}
	if result.ExecOutput != (ApplyGitPatchExecOutput{}) ||
		!slices.Equal(result.AppliedPaths, []string{"safe/file.txt", "docs/设计 notes.md"}) {
		t.Fatalf("ApplyPatch() result = %#v", result)
	}

	client.applyResult.AppliedPaths = []string{"/srv/private/CANARY_TOKEN"}
	result, err = backend.ApplyPatch(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	}, GitPatchExecutionInput{Diff: "diff payload"})
	if !errors.Is(err, ErrRunnerGitResultInvalid) || result.Status != "" || len(result.AppliedPaths) != 0 ||
		len(result.SkippedPaths) != 0 || len(result.ConflictedPaths) != 0 || result.ExecOutput != (ApplyGitPatchExecOutput{}) {
		t.Fatalf("ApplyPatch(invalid path) = (%#v, %v)", result, err)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("ApplyPatch() leaked invalid runner path: %q", err)
	}
}

func assertSafeRunnerGitError(t *testing.T, err error, operation RunnerGitOperation) {
	t.Helper()
	if !errors.Is(err, executionbackend.ErrRunnerOperationFailed) {
		t.Fatalf("error = %v, want runner boundary sentinel", err)
	}
	if strings.Contains(err.Error(), "CANARY_TOKEN") || strings.Contains(err.Error(), "/srv/private") {
		t.Fatalf("runner error leaked cause: %q", err)
	}
	var boundary *RunnerGitBoundaryError
	if !errors.As(err, &boundary) || boundary.Operation() != operation {
		t.Fatalf("boundary = %#v, want operation %q", boundary, operation)
	}
}

type recordingGitExecutionBackend struct {
	scopes        []GitExecutionScope
	applyInput    GitPatchExecutionInput
	branchResult  GitBranches
	diffResult    GitDiffResult
	supportResult GitPatchSupport
	applyResult   ApplyGitPatchResult
}

func (b *recordingGitExecutionBackend) ReadDiff(
	_ context.Context,
	scope GitExecutionScope,
) (GitDiffResult, error) {
	b.scopes = append(b.scopes, scope)
	return cloneGitDiffResult(b.diffResult), nil
}

func (b *recordingGitExecutionBackend) ListBranches(
	_ context.Context,
	scope GitExecutionScope,
) (GitBranches, error) {
	b.scopes = append(b.scopes, scope)
	return cloneGitBranches(b.branchResult), nil
}

func (b *recordingGitExecutionBackend) ResolvePatchSupport(
	_ context.Context,
	scope GitExecutionScope,
) (GitPatchSupport, error) {
	b.scopes = append(b.scopes, scope)
	return b.supportResult, nil
}

func (b *recordingGitExecutionBackend) ApplyPatch(
	_ context.Context,
	scope GitExecutionScope,
	input GitPatchExecutionInput,
) (ApplyGitPatchResult, error) {
	b.scopes = append(b.scopes, scope)
	b.applyInput = cloneGitPatchExecutionInput(input)
	return cloneApplyGitPatchResult(b.applyResult), nil
}

type recordingRunnerGitClient struct {
	callCount        int
	lastScope        RunnerGitScope
	lastPatchRequest RunnerGitPatchRequest
	branchResult     GitBranches
	diffResult       GitDiffResult
	supportResult    GitPatchSupport
	applyResult      ApplyGitPatchResult
	branchScope      *RunnerGitScope
	diffScope        *RunnerGitScope
	supportScope     *RunnerGitScope
	applyScope       *RunnerGitScope
	branchErr        error
	diffErr          error
	supportErr       error
	applyErr         error
}

func (c *recordingRunnerGitClient) ReadDiff(
	_ context.Context,
	scope RunnerGitScope,
) (RunnerGitDiffResult, error) {
	c.callCount++
	c.lastScope = scope
	return RunnerGitDiffResult{
		Scope: runnerGitTestResultScope(scope, c.diffScope),
		Diff:  cloneGitDiffResult(c.diffResult),
	}, c.diffErr
}

func (c *recordingRunnerGitClient) ListBranches(
	_ context.Context,
	scope RunnerGitScope,
) (RunnerGitBranchesResult, error) {
	c.callCount++
	c.lastScope = scope
	return RunnerGitBranchesResult{
		Scope:    runnerGitTestResultScope(scope, c.branchScope),
		Branches: cloneGitBranches(c.branchResult),
	}, c.branchErr
}

func (c *recordingRunnerGitClient) ResolvePatchSupport(
	_ context.Context,
	scope RunnerGitScope,
) (RunnerGitPatchSupportResult, error) {
	c.callCount++
	c.lastScope = scope
	return RunnerGitPatchSupportResult{
		Scope:   runnerGitTestResultScope(scope, c.supportScope),
		Support: c.supportResult,
	}, c.supportErr
}

func (c *recordingRunnerGitClient) ApplyPatch(
	_ context.Context,
	request RunnerGitPatchRequest,
) (RunnerGitApplyPatchResult, error) {
	c.callCount++
	c.lastScope = request.Scope
	c.lastPatchRequest = RunnerGitPatchRequest{
		Scope: request.Scope,
		Input: cloneGitPatchExecutionInput(request.Input),
	}
	return RunnerGitApplyPatchResult{
		Scope: runnerGitTestResultScope(request.Scope, c.applyScope),
		Patch: cloneApplyGitPatchResult(c.applyResult),
	}, c.applyErr
}

func runnerGitTestResultScope(
	request RunnerGitScope,
	override *RunnerGitScope,
) RunnerGitScope {
	if override == nil {
		return request
	}
	return *override
}

func newRunnerGitBackendForTest(
	t *testing.T,
	client RunnerGitClient,
) *RunnerGitExecutionBackend {
	t.Helper()
	backend, err := NewRunnerGitExecutionBackend(client, "assignment-1", "/workspace")
	if err != nil {
		t.Fatalf("NewRunnerGitExecutionBackend() error = %v", err)
	}
	return backend
}

var _ GitExecutionBackend = (*recordingGitExecutionBackend)(nil)
var _ RunnerGitClient = (*recordingRunnerGitClient)(nil)
