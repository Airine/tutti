package agent

import (
	"context"
)

// ReadDiff requests one bounded workspace-root snapshot from the assignment
// runner. The runner result remains untrusted until every logical path and
// text field has been validated here.
func (b *RunnerGitExecutionBackend) ReadDiff(
	ctx context.Context,
	scope GitExecutionScope,
) (GitDiffResult, error) {
	runnerScope, err := b.runnerScope(scope)
	if err != nil {
		return GitDiffResult{}, err
	}
	if runnerScope.CWD != b.logicalRoot {
		return GitDiffResult{}, ErrRunnerGitPathEscapesRoot
	}
	result, err := b.client.ReadDiff(ctx, runnerScope)
	if err != nil {
		return GitDiffResult{}, WrapRunnerGitError(
			RunnerGitOperationReadDiff,
			err,
		)
	}
	if !runnerGitResultScopeMatches(result.Scope, runnerScope) {
		return GitDiffResult{}, WrapRunnerGitError(
			RunnerGitOperationReadDiff,
			ErrRunnerGitResultScopeMismatch,
		)
	}
	sanitized, err := sanitizeRunnerGitDiffResult(result.Diff, runnerScope, b.logicalRoot)
	if err != nil {
		return GitDiffResult{}, WrapRunnerGitError(
			RunnerGitOperationReadDiff,
			err,
		)
	}
	return sanitized, nil
}

func sanitizeRunnerGitDiffResult(
	result GitDiffResult,
	requestScope RunnerGitScope,
	logicalRoot string,
) (GitDiffResult, error) {
	if !validGitDiffStatus(result.Status) {
		return GitDiffResult{}, ErrRunnerGitResultInvalid
	}
	if result.Status != GitDiffStatusReady {
		if result.Root != "" || result.StagedPatch != "" || result.UnstagedPatch != "" || len(result.UntrackedPaths) != 0 {
			return GitDiffResult{}, ErrRunnerGitResultInvalid
		}
		return emptyGitDiffResult(result.Status), nil
	}

	normalizedRoot, err := normalizeRunnerGitCWD(result.Root, logicalRoot)
	if err != nil || result.Root != normalizedRoot || normalizedRoot != requestScope.CWD {
		return GitDiffResult{}, ErrRunnerGitResultInvalid
	}
	if !validGitDiffPatch(result.StagedPatch) ||
		!validGitDiffPatch(result.UnstagedPatch) ||
		len(result.StagedPatch)+len(result.UnstagedPatch) > maxGitDiffTotalPatchBytes {
		return GitDiffResult{}, ErrRunnerGitResultInvalid
	}
	paths, err := sanitizeRunnerGitDiffPaths(result.UntrackedPaths)
	if err != nil {
		return GitDiffResult{}, err
	}
	return GitDiffResult{
		Status:         GitDiffStatusReady,
		Root:           normalizedRoot,
		StagedPatch:    result.StagedPatch,
		UnstagedPatch:  result.UnstagedPatch,
		UntrackedPaths: paths,
	}, nil
}

func sanitizeRunnerGitDiffPaths(values []string) ([]string, error) {
	if len(values) > maxRunnerGitPaths {
		return nil, ErrRunnerGitResultInvalid
	}
	result := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if !validRunnerGitResultPath(value) {
			return nil, ErrRunnerGitResultInvalid
		}
		if _, duplicate := seen[value]; duplicate {
			return nil, ErrRunnerGitResultInvalid
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result, nil
}
