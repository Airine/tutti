package agent

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestReadWorkspaceGitDiffRequiresTrustedRootResolver(t *testing.T) {
	backend := &recordingGitExecutionBackend{
		diffResult: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace"},
	}
	service, err := NewServiceWithGitExecutionBackend(newFakeRuntime(), backend)
	if err != nil {
		t.Fatalf("NewServiceWithGitExecutionBackend() error = %v", err)
	}

	result, err := service.ReadWorkspaceGitDiff(context.Background(), "workspace-1")
	if err != nil || result.Status != GitDiffStatusNotGitRepo || !gitDiffResultHasNoContent(result) {
		t.Fatalf("ReadWorkspaceGitDiff(no resolver) = (%#v, %v)", result, err)
	}
	if len(backend.scopes) != 0 {
		t.Fatalf("backend scopes = %#v, want no untrusted-root call", backend.scopes)
	}

	resolver := &recordingSessionCWDResolver{result: "/workspace"}
	service.SessionCWDResolver = resolver
	result, err = service.ReadWorkspaceGitDiff(context.Background(), " workspace-1 ")
	if err != nil || result.Status != GitDiffStatusReady || result.Root != "/workspace" {
		t.Fatalf("ReadWorkspaceGitDiff(resolver) = (%#v, %v)", result, err)
	}
	if len(resolver.calls) != 1 || resolver.calls[0].workspaceID != "workspace-1" || resolver.calls[0].cwd != "" {
		t.Fatalf("resolver calls = %#v, want trusted empty-input root resolution", resolver.calls)
	}
	if !slices.Equal(backend.scopes, []GitExecutionScope{{WorkspaceID: "workspace-1", CWD: "/workspace"}}) {
		t.Fatalf("backend scopes = %#v", backend.scopes)
	}
}

func TestLocalGitExecutionBackendReadsBoundedWorkspaceRootDiff(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	writeGitDiffTestFile(t, dir, "tracked.txt", "before\n")
	mustRunGitDiffTest(t, dir, "add", "tracked.txt")
	mustRunGitDiffTest(t, dir, "commit", "-m", "initial")

	writeGitDiffTestFile(t, dir, "tracked.txt", "after\n")
	writeGitDiffTestFile(t, dir, "staged.txt", "staged\n")
	mustRunGitDiffTest(t, dir, "add", "staged.txt")
	writeGitDiffTestFile(t, dir, "untracked.txt", "not returned\n")

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{
		WorkspaceID: "workspace-1",
		CWD:         filepath.Join(dir, "nested", "missing"),
	})
	if err != nil || result.Status != GitDiffStatusNotGitRepo {
		t.Fatalf("ReadDiff(missing cwd) = (%#v, %v)", result, err)
	}

	result, err = NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{
		WorkspaceID: "workspace-1",
		CWD:         dir,
	})
	if err != nil {
		t.Fatalf("ReadDiff() error = %v", err)
	}
	expectedRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatalf("EvalSymlinks(repo) error = %v", err)
	}
	if result.Status != GitDiffStatusReady || result.Root != expectedRoot {
		t.Fatalf("ReadDiff() status/root = %q/%q", result.Status, result.Root)
	}
	if !strings.Contains(result.StagedPatch, "staged.txt") || !strings.Contains(result.StagedPatch, "+staged") {
		t.Fatalf("staged patch = %q", result.StagedPatch)
	}
	if !strings.Contains(result.UnstagedPatch, "tracked.txt") || !strings.Contains(result.UnstagedPatch, "+after") {
		t.Fatalf("unstaged patch = %q", result.UnstagedPatch)
	}
	if !slices.Equal(result.UntrackedPaths, []string{"untracked.txt"}) {
		t.Fatalf("untracked paths = %#v", result.UntrackedPaths)
	}
}

func TestLocalGitExecutionBackendDisablesExternalDiffAndTextconv(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	sentinel := filepath.Join(t.TempDir(), "helper-ran")
	helper := filepath.Join(t.TempDir(), "diff-helper.sh")
	script := "#!/bin/sh\ntouch " + shellQuoteGitDiffTest(sentinel) + "\ncat \"$1\" 2>/dev/null || true\n"
	if err := os.WriteFile(helper, []byte(script), 0o700); err != nil {
		t.Fatalf("write helper: %v", err)
	}
	writeGitDiffTestFile(t, dir, ".gitattributes", "external.txt diff=external\ntextconv.txt diff=textconv\n")
	writeGitDiffTestFile(t, dir, "external.txt", "before\n")
	writeGitDiffTestFile(t, dir, "textconv.txt", "before\n")
	mustRunGitDiffTest(t, dir, "config", "diff.external.command", helper)
	mustRunGitDiffTest(t, dir, "config", "diff.textconv.textconv", helper)
	mustRunGitDiffTest(t, dir, "add", ".gitattributes", "external.txt", "textconv.txt")
	mustRunGitDiffTest(t, dir, "commit", "-m", "initial")
	writeGitDiffTestFile(t, dir, "external.txt", "after\n")
	writeGitDiffTestFile(t, dir, "textconv.txt", "after\n")

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: dir})
	if err != nil || result.Status != GitDiffStatusReady {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
	if _, err := os.Stat(sentinel); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("external diff/textconv helper executed: %v", err)
	}
}

func TestLocalGitExecutionBackendDisablesRepositoryFSMonitorHook(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	writeGitDiffTestFile(t, dir, "tracked.txt", "before\n")
	mustRunGitDiffTest(t, dir, "add", "tracked.txt")
	mustRunGitDiffTest(t, dir, "commit", "-m", "initial")
	writeGitDiffTestFile(t, dir, "tracked.txt", "after\n")

	sentinel := filepath.Join(t.TempDir(), "fsmonitor-ran")
	helper := filepath.Join(t.TempDir(), "fsmonitor.sh")
	script := "#!/bin/sh\ntouch " + shellQuoteGitDiffTest(sentinel) + "\nprintf '2\\n'\n"
	if err := os.WriteFile(helper, []byte(script), 0o700); err != nil {
		t.Fatalf("write fsmonitor helper: %v", err)
	}
	mustRunGitDiffTest(t, dir, "config", "core.fsmonitor", helper)

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: dir})
	if err != nil || result.Status != GitDiffStatusReady {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
	if _, err := os.Stat(sentinel); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("repository fsmonitor hook executed: %v", err)
	}
}

func TestLocalGitExecutionBackendIgnoresAmbientGitOverrides(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	writeGitDiffTestFile(t, dir, "tracked.txt", "tracked\n")
	mustRunGitDiffTest(t, dir, "add", "tracked.txt")
	mustRunGitDiffTest(t, dir, "commit", "-m", "initial")
	writeGitDiffTestFile(t, dir, "staged.txt", "staged\n")
	mustRunGitDiffTest(t, dir, "add", "staged.txt")

	ambientRoot := t.TempDir()
	t.Setenv("GIT_INDEX_FILE", filepath.Join(ambientRoot, "foreign-index"))
	t.Setenv("GIT_OBJECT_DIRECTORY", filepath.Join(ambientRoot, "foreign-objects"))
	t.Setenv("GIT_ALTERNATE_OBJECT_DIRECTORIES", filepath.Join(ambientRoot, "alternate-objects"))
	t.Setenv("GIT_CONFIG_COUNT", "1")
	t.Setenv("GIT_CONFIG_KEY_0", "core.worktree")
	t.Setenv("GIT_CONFIG_VALUE_0", filepath.Join(ambientRoot, "foreign-worktree"))

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: dir})
	if err != nil || result.Status != GitDiffStatusReady {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
	if !strings.Contains(result.StagedPatch, "staged.txt") || !strings.Contains(result.StagedPatch, "+staged") {
		t.Fatalf("staged patch used ambient Git state: %q", result.StagedPatch)
	}
}

func TestLocalGitExecutionBackendDoesNotReturnBinaryPatch(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	writeGitDiffTestBytes(t, dir, "image.bin", []byte{'a', 0, 'b'})
	mustRunGitDiffTest(t, dir, "add", "image.bin")
	mustRunGitDiffTest(t, dir, "commit", "-m", "binary")
	writeGitDiffTestBytes(t, dir, "image.bin", []byte{'c', 0, 'd'})

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: dir})
	if err != nil || result.Status != GitDiffStatusReady {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
	if strings.Contains(result.UnstagedPatch, "GIT binary patch") || strings.ContainsRune(result.UnstagedPatch, '\x00') {
		t.Fatalf("binary patch crossed boundary: %q", result.UnstagedPatch)
	}
	if !strings.Contains(result.UnstagedPatch, "Binary files") {
		t.Fatalf("binary change marker missing: %q", result.UnstagedPatch)
	}
}

func TestLocalGitExecutionBackendClearsOversizedSnapshot(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	writeGitDiffTestFile(t, dir, "large.txt", strings.Repeat("before line\n", 100_000))
	mustRunGitDiffTest(t, dir, "add", "large.txt")
	mustRunGitDiffTest(t, dir, "commit", "-m", "large")
	writeGitDiffTestFile(t, dir, "large.txt", strings.Repeat("after line\n", 100_000))

	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: dir})
	if err != nil {
		t.Fatalf("ReadDiff() error = %v", err)
	}
	if result.Status != GitDiffStatusTooLarge || !gitDiffResultHasNoContent(result) {
		t.Fatalf("ReadDiff() = %#v, want cleared too-large result", result)
	}
}

func TestLocalGitExecutionBackendNonRepository(t *testing.T) {
	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: t.TempDir()})
	if err != nil || result.Status != GitDiffStatusNotGitRepo || !gitDiffResultHasNoContent(result) {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
}

func TestLocalGitExecutionBackendDoesNotExpandTrustedRootToParentRepository(t *testing.T) {
	dir := initGitDiffTestRepo(t)
	nested := filepath.Join(dir, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	result, err := NewLocalGitExecutionBackend().ReadDiff(context.Background(), GitExecutionScope{CWD: nested})
	if !errors.Is(err, ErrGitDiffResultInvalid) || result.Status != "" || !gitDiffResultHasNoContent(result) {
		t.Fatalf("ReadDiff(nested root) = (%#v, %v)", result, err)
	}
}

func TestBoundedGitDiffOutputStopsAtLimit(t *testing.T) {
	output := &boundedGitDiffOutput{limit: 3}
	written, err := output.Write([]byte("abcd"))
	if !errors.Is(err, errGitDiffOutputTooLarge) || written != 3 || !output.overflow || output.buffer.String() != "abc" {
		t.Fatalf("Write() = (%d, %v), overflow=%v output=%q", written, err, output.overflow, output.buffer.String())
	}
}

func TestLocalGitDiffCommandFailurePreservesCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result, err := localGitDiffCommandFailure(ctx)
	if !errors.Is(err, context.Canceled) || result.Status != "" || !gitDiffResultHasNoContent(result) {
		t.Fatalf("localGitDiffCommandFailure() = (%#v, %v)", result, err)
	}
}

func TestRunnerGitExecutionBackendReadsAndClonesDiff(t *testing.T) {
	client := &recordingRunnerGitClient{diffResult: GitDiffResult{
		Status:         GitDiffStatusReady,
		Root:           "/workspace",
		StagedPatch:    "diff --git a/a.txt b/a.txt\n",
		UnstagedPatch:  "diff --git a/b.txt b/b.txt\n",
		UntrackedPaths: []string{"new.txt"},
	}}
	backend := newRunnerGitBackendForTest(t, client)
	result, err := backend.ReadDiff(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace",
	})
	if err != nil {
		t.Fatalf("ReadDiff() error = %v", err)
	}
	if client.lastScope != (RunnerGitScope{AssignmentID: "assignment-1", CWD: "/workspace"}) {
		t.Fatalf("runner scope = %#v", client.lastScope)
	}
	client.diffResult.UntrackedPaths[0] = "mutated.txt"
	if !slices.Equal(result.UntrackedPaths, []string{"new.txt"}) {
		t.Fatalf("result aliases runner: %#v", result.UntrackedPaths)
	}
}

func TestRunnerGitExecutionBackendRequiresExactWorkspaceRootForDiff(t *testing.T) {
	client := &recordingRunnerGitClient{}
	backend := newRunnerGitBackendForTest(t, client)
	result, err := backend.ReadDiff(context.Background(), GitExecutionScope{
		WorkspaceID: "assignment-1",
		CWD:         "/workspace/repo",
	})
	if !errors.Is(err, ErrRunnerGitPathEscapesRoot) || result.Status != "" || !gitDiffResultHasNoContent(result) {
		t.Fatalf("ReadDiff(subdirectory) = (%#v, %v)", result, err)
	}
	if client.callCount != 0 {
		t.Fatalf("runner calls = %d, want root rejection before client", client.callCount)
	}
}

func TestRunnerGitExecutionBackendRejectsForgedDiffResults(t *testing.T) {
	oversizedPaths := make([]string, maxRunnerGitPaths+1)
	for index := range oversizedPaths {
		oversizedPaths[index] = "file-" + string(rune(index+1))
	}
	tests := []struct {
		name   string
		result GitDiffResult
	}{
		{name: "unknown status", result: GitDiffResult{Status: "unknown"}},
		{name: "foreign root", result: readyRunnerGitDiffResult("/etc")},
		{name: "relative root", result: readyRunnerGitDiffResult("workspace")},
		{name: "different root", result: readyRunnerGitDiffResult("/workspace/other")},
		{name: "non-ready content", result: GitDiffResult{Status: GitDiffStatusTooLarge, Root: "/workspace"}},
		{name: "absolute path", result: readyRunnerGitDiffResult("/workspace", "/secret")},
		{name: "traversing path", result: readyRunnerGitDiffResult("/workspace", "../secret")},
		{name: "control path", result: readyRunnerGitDiffResult("/workspace", "secret\x1b.txt")},
		{name: "duplicate path", result: readyRunnerGitDiffResult("/workspace", "same.txt", "same.txt")},
		{name: "oversized paths", result: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace", UntrackedPaths: oversizedPaths}},
		{name: "nul patch", result: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace", StagedPatch: "diff\x00secret"}},
		{name: "escape patch", result: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace", UnstagedPatch: "diff\x1b[31m"}},
		{name: "invalid utf8 patch", result: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace", StagedPatch: string([]byte{0xff})}},
		{name: "oversized patch", result: GitDiffResult{Status: GitDiffStatusReady, Root: "/workspace", StagedPatch: strings.Repeat("x", maxGitDiffPatchBytes+1)}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backend := newRunnerGitBackendForTest(t, &recordingRunnerGitClient{diffResult: tt.result})
			result, err := backend.ReadDiff(context.Background(), GitExecutionScope{WorkspaceID: "assignment-1", CWD: "/workspace"})
			if !errors.Is(err, ErrRunnerGitResultInvalid) || result.Status != "" || !gitDiffResultHasNoContent(result) {
				t.Fatalf("ReadDiff() = (%#v, %v), want invalid empty result", result, err)
			}
			assertSafeRunnerGitError(t, err, RunnerGitOperationReadDiff)
		})
	}
}

func TestRunnerGitExecutionBackendSanitizesDiffErrorWithoutFallback(t *testing.T) {
	runnerErr := errors.New("runner unavailable: CANARY_TOKEN=/srv/private/assignment.env")
	client := &recordingRunnerGitClient{diffErr: runnerErr}
	backend := newRunnerGitBackendForTest(t, client)
	result, err := backend.ReadDiff(context.Background(), GitExecutionScope{WorkspaceID: "assignment-1", CWD: "/workspace"})
	if result.Status != "" || !gitDiffResultHasNoContent(result) || !errors.Is(err, runnerErr) {
		t.Fatalf("ReadDiff() = (%#v, %v)", result, err)
	}
	assertSafeRunnerGitError(t, err, RunnerGitOperationReadDiff)
	if client.callCount != 1 {
		t.Fatalf("runner calls = %d, want no Local fallback", client.callCount)
	}
}

func readyRunnerGitDiffResult(root string, paths ...string) GitDiffResult {
	return GitDiffResult{Status: GitDiffStatusReady, Root: root, UntrackedPaths: paths}
}

func gitDiffResultHasNoContent(result GitDiffResult) bool {
	return result.Root == "" && result.StagedPatch == "" && result.UnstagedPatch == "" && len(result.UntrackedPaths) == 0
}

func initGitDiffTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	mustRunGitDiffTest(t, dir, "init")
	mustRunGitDiffTest(t, dir, "config", "user.email", "test@example.invalid")
	mustRunGitDiffTest(t, dir, "config", "user.name", "Tutti Test")
	return dir
}

func mustRunGitDiffTest(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	command := exec.Command("git", args...)
	command.Dir = cwd
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v: %s", strings.Join(args, " "), err, output)
	}
	return string(output)
}

func writeGitDiffTestFile(t *testing.T, root string, name string, content string) {
	t.Helper()
	writeGitDiffTestBytes(t, root, name, []byte(content))
}

func writeGitDiffTestBytes(t *testing.T, root string, name string, content []byte) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir file parent: %v", err)
	}
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}

func shellQuoteGitDiffTest(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}
