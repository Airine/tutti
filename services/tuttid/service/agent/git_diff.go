package agent

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type GitDiffStatus string

const (
	GitDiffStatusReady      GitDiffStatus = "ready"
	GitDiffStatusNotGitRepo GitDiffStatus = "not-git-repo"
	GitDiffStatusTooLarge   GitDiffStatus = "too-large"

	maxGitDiffPatchBytes      = 1 << 20
	maxGitDiffTotalPatchBytes = 2 << 20
	gitDiffCommandTimeout     = 10 * time.Second
)

var (
	ErrGitDiffResultInvalid  = errors.New("git diff result is invalid")
	errGitDiffOutputTooLarge = errors.New("git diff output is too large")
)

// GitDiffResult is a bounded snapshot of the repository rooted at Root.
// Patches contain text-only unified diffs. Untracked files are represented by
// repository-relative paths only; their contents never cross this boundary.
type GitDiffResult struct {
	Status         GitDiffStatus
	Root           string
	StagedPatch    string
	UnstagedPatch  string
	UntrackedPaths []string
}

// ReadWorkspaceGitDiff resolves the workspace root from trusted composition.
// Tutti Local does not install a SessionCWDResolver, so this new workspace-root
// read model remains unavailable there until Local gains an explicit trusted
// root binding rather than accepting a client path.
func (s *Service) ReadWorkspaceGitDiff(
	ctx context.Context,
	workspaceID string,
) (GitDiffResult, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return GitDiffResult{}, ErrInvalidArgument
	}
	if s == nil {
		return GitDiffResult{}, ErrGitExecutionBackendRequired
	}
	if err := s.validateWorkspaceAccess(workspaceID); err != nil {
		return GitDiffResult{}, err
	}
	if isNilGitExecutionDependency(s.SessionCWDResolver) {
		return emptyGitDiffResult(GitDiffStatusNotGitRepo), nil
	}
	cwd, err := s.SessionCWDResolver.ResolveSessionCWD(ctx, workspaceID, "")
	if err != nil {
		return GitDiffResult{}, err
	}
	backend, err := s.gitBackend()
	if err != nil {
		return GitDiffResult{}, err
	}
	return backend.ReadDiff(ctx, GitExecutionScope{
		WorkspaceID: workspaceID,
		CWD:         cwd,
	})
}

func readLocalGitDiff(ctx context.Context, cwd string) (GitDiffResult, error) {
	cwd = strings.TrimSpace(cwd)
	if cwd == "" {
		return emptyGitDiffResult(GitDiffStatusNotGitRepo), nil
	}
	commandCtx, cancel := context.WithTimeout(ctx, gitDiffCommandTimeout)
	defer cancel()

	rootOutput, tooLarge, err := runBoundedGitDiffCommand(
		commandCtx,
		cwd,
		maxRunnerGitPathBytes+2,
		"rev-parse",
		"--show-toplevel",
	)
	if tooLarge {
		return emptyGitDiffResult(GitDiffStatusTooLarge), nil
	}
	if err != nil {
		if commandCtx.Err() != nil {
			return GitDiffResult{}, commandCtx.Err()
		}
		return emptyGitDiffResult(GitDiffStatusNotGitRepo), nil
	}
	root, err := normalizeLocalGitDiffRoot(rootOutput)
	if err != nil {
		return GitDiffResult{}, err
	}
	if err := validateLocalGitDiffWorkspaceRoot(cwd, root); err != nil {
		return GitDiffResult{}, err
	}

	staged, tooLarge, err := runBoundedGitDiffCommand(
		commandCtx,
		root,
		maxGitDiffPatchBytes,
		"diff",
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
		"--cached",
	)
	if tooLarge {
		return emptyGitDiffResult(GitDiffStatusTooLarge), nil
	}
	if err != nil {
		return localGitDiffCommandFailure(commandCtx)
	}
	unstaged, tooLarge, err := runBoundedGitDiffCommand(
		commandCtx,
		root,
		maxGitDiffPatchBytes,
		"diff",
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
	)
	if tooLarge || len(staged)+len(unstaged) > maxGitDiffTotalPatchBytes {
		return emptyGitDiffResult(GitDiffStatusTooLarge), nil
	}
	if err != nil {
		return localGitDiffCommandFailure(commandCtx)
	}
	if !validGitDiffPatch(staged) || !validGitDiffPatch(unstaged) {
		return GitDiffResult{}, ErrGitDiffResultInvalid
	}

	untrackedOutputLimit := maxRunnerGitPaths*(maxRunnerGitPathBytes+1) + 1
	untrackedOutput, tooLarge, err := runBoundedGitDiffCommand(
		commandCtx,
		root,
		untrackedOutputLimit,
		"ls-files",
		"--others",
		"--exclude-standard",
		"-z",
	)
	if tooLarge {
		return emptyGitDiffResult(GitDiffStatusTooLarge), nil
	}
	if err != nil {
		return localGitDiffCommandFailure(commandCtx)
	}
	untrackedPaths, err := parseLocalGitDiffUntrackedPaths(untrackedOutput)
	if errors.Is(err, errGitDiffOutputTooLarge) {
		return emptyGitDiffResult(GitDiffStatusTooLarge), nil
	}
	if err != nil {
		return GitDiffResult{}, err
	}
	return GitDiffResult{
		Status:         GitDiffStatusReady,
		Root:           root,
		StagedPatch:    staged,
		UnstagedPatch:  unstaged,
		UntrackedPaths: untrackedPaths,
	}, nil
}

func localGitDiffCommandFailure(ctx context.Context) (GitDiffResult, error) {
	if ctx.Err() != nil {
		return GitDiffResult{}, ctx.Err()
	}
	return emptyGitDiffResult(GitDiffStatusNotGitRepo), nil
}

func normalizeLocalGitDiffRoot(output string) (string, error) {
	root := strings.TrimSuffix(output, "\n")
	root = strings.TrimSuffix(root, "\r")
	if root == "" || len(root) > maxRunnerGitPathBytes || !filepath.IsAbs(root) || filepath.Clean(root) != root || !validGitDiffSingleLineText(root) {
		return "", ErrGitDiffResultInvalid
	}
	return root, nil
}

func validateLocalGitDiffWorkspaceRoot(cwd string, root string) error {
	trustedRoot, err := filepath.Abs(cwd)
	if err != nil {
		return ErrGitDiffResultInvalid
	}
	trustedRoot, err = filepath.EvalSymlinks(trustedRoot)
	if err != nil || filepath.Clean(trustedRoot) != root {
		return ErrGitDiffResultInvalid
	}
	return nil
}

func parseLocalGitDiffUntrackedPaths(output string) ([]string, error) {
	if output == "" {
		return nil, nil
	}
	if output[len(output)-1] != 0 {
		return nil, ErrGitDiffResultInvalid
	}
	parts := strings.Split(output[:len(output)-1], "\x00")
	if len(parts) > maxRunnerGitPaths {
		return nil, errGitDiffOutputTooLarge
	}
	paths := make([]string, 0, len(parts))
	seen := make(map[string]struct{}, len(parts))
	for _, value := range parts {
		if !validRunnerGitResultPath(value) {
			return nil, ErrGitDiffResultInvalid
		}
		if _, duplicate := seen[value]; duplicate {
			return nil, ErrGitDiffResultInvalid
		}
		seen[value] = struct{}{}
		paths = append(paths, value)
	}
	return paths, nil
}

func validGitDiffPatch(value string) bool {
	if len(value) > maxGitDiffPatchBytes || !utf8.ValidString(value) || strings.Contains(value, "\nGIT binary patch\n") || strings.HasPrefix(value, "GIT binary patch\n") {
		return false
	}
	for _, r := range value {
		if r == '\x00' || r == '\x1b' || (unicode.IsControl(r) && r != '\t' && r != '\n' && r != '\r') {
			return false
		}
	}
	return true
}

func validGitDiffSingleLineText(value string) bool {
	if !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || r == '\x1b' {
			return false
		}
	}
	return true
}

func emptyGitDiffResult(status GitDiffStatus) GitDiffResult {
	return GitDiffResult{Status: status}
}

func validGitDiffStatus(status GitDiffStatus) bool {
	switch status {
	case GitDiffStatusReady, GitDiffStatusNotGitRepo, GitDiffStatusTooLarge:
		return true
	default:
		return false
	}
}

type boundedGitDiffOutput struct {
	buffer   bytes.Buffer
	limit    int
	overflow bool
}

func (output *boundedGitDiffOutput) Write(value []byte) (int, error) {
	remaining := output.limit - output.buffer.Len()
	if remaining < len(value) {
		output.overflow = true
		if remaining > 0 {
			_, _ = output.buffer.Write(value[:remaining])
		}
		return max(remaining, 0), errGitDiffOutputTooLarge
	}
	return output.buffer.Write(value)
}

func runBoundedGitDiffCommand(
	ctx context.Context,
	cwd string,
	limit int,
	args ...string,
) (string, bool, error) {
	commandArgs := append([]string{
		"--no-pager",
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath=/dev/null",
	}, args...)
	command := exec.CommandContext(ctx, "git", commandArgs...)
	command.Dir = cwd
	command.Env = gitDiffEnvScopedToDir()
	output := &boundedGitDiffOutput{limit: limit}
	command.Stdout = output
	command.Stderr = io.Discard
	err := command.Run()
	if output.overflow {
		return "", true, nil
	}
	if err != nil {
		return "", false, err
	}
	return output.buffer.String(), false, nil
}

// gitDiffEnvScopedToDir removes every ambient Git override. The trusted cwd
// and repository-local state must be authoritative; inherited index, object,
// config, external-diff, tracing, or transport variables must not redirect a
// snapshot or execute a helper. Non-Git environment such as PATH and HOME is
// retained so Tutti Local keeps its normal Git discovery behavior.
func gitDiffEnvScopedToDir() []string {
	environment := os.Environ()
	scoped := make([]string, 0, len(environment))
	for _, entry := range environment {
		if strings.HasPrefix(entry, "GIT_") {
			continue
		}
		scoped = append(scoped, entry)
	}
	return scoped
}
