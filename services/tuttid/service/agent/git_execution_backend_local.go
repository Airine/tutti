package agent

import "context"

// LocalGitExecutionBackend preserves Tutti Local's existing host execution,
// environment, timeout, repository discovery, and graceful-degradation rules.
type LocalGitExecutionBackend struct{}

func NewLocalGitExecutionBackend() *LocalGitExecutionBackend {
	return &LocalGitExecutionBackend{}
}

func (*LocalGitExecutionBackend) ListBranches(
	ctx context.Context,
	scope GitExecutionScope,
) (GitBranches, error) {
	return listGitBranches(ctx, scope.CWD)
}

func (*LocalGitExecutionBackend) ReadDiff(
	ctx context.Context,
	scope GitExecutionScope,
) (GitDiffResult, error) {
	return readLocalGitDiff(ctx, scope.CWD)
}

func (*LocalGitExecutionBackend) ResolvePatchSupport(
	ctx context.Context,
	scope GitExecutionScope,
) (GitPatchSupport, error) {
	repo, ok := resolveGitPatchRepo(ctx, scope.CWD)
	if !ok {
		return GitPatchSupport{
			Supported: false,
			ErrorCode: ApplyGitPatchErrorNotGitRepo,
		}, nil
	}
	return GitPatchSupport{
		Supported: true,
		Root:      repo.Root,
	}, nil
}

func (*LocalGitExecutionBackend) ApplyPatch(
	ctx context.Context,
	scope GitExecutionScope,
	input GitPatchExecutionInput,
) (ApplyGitPatchResult, error) {
	input, err := normalizeGitPatchExecutionInput(input)
	if err != nil {
		return emptyApplyGitPatchResult(ApplyGitPatchStatusError), err
	}
	return applyGitPatchWithOptions(ctx, ApplyGitPatchInput{
		Cwd:         scope.CWD,
		Diff:        input.Diff,
		Revert:      input.Revert,
		Atomic:      input.Atomic,
		Target:      input.Target,
		AllowBinary: input.AllowBinary,
	}, applyGitPatchOptions{})
}

var _ GitExecutionBackend = (*LocalGitExecutionBackend)(nil)
