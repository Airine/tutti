package agent

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"unicode"
	"unicode/utf8"
)

var ErrGitExecutionBackendRequired = errors.New("agent git execution backend is required")

const (
	maxGitExecutionCWDBytes = 4096
	maxGitPatchInputBytes   = 2 << 20
)

// GitExecutionScope identifies one workspace-scoped Git working directory.
// Remote implementations interpret WorkspaceID as the fixed assignment ID and
// CWD as a client-safe logical path, never as a daemon-host path.
type GitExecutionScope struct {
	WorkspaceID string
	CWD         string
}

type GitPatchExecutionInput struct {
	Diff        string
	Revert      bool
	Atomic      bool
	Target      ApplyGitPatchTarget
	AllowBinary bool
}

func normalizeGitExecutionCWD(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > maxGitExecutionCWDBytes ||
		!utf8.ValidString(value) || strings.ContainsRune(value, '\x00') {
		return "", ErrInvalidArgument
	}
	for _, r := range value {
		if unicode.IsControl(r) {
			return "", ErrInvalidArgument
		}
	}
	return value, nil
}

func normalizeGitPatchExecutionInput(
	input GitPatchExecutionInput,
) (GitPatchExecutionInput, error) {
	if strings.TrimSpace(input.Diff) == "" ||
		len(input.Diff) > maxGitPatchInputBytes ||
		!utf8.ValidString(input.Diff) ||
		strings.ContainsRune(input.Diff, '\x00') {
		return GitPatchExecutionInput{}, ErrInvalidArgument
	}
	if input.Target == "" {
		input.Target = ApplyGitPatchTargetUnstaged
	}
	switch input.Target {
	case ApplyGitPatchTargetUnstaged,
		ApplyGitPatchTargetStaged,
		ApplyGitPatchTargetStagedAndUnstaged:
		return input, nil
	default:
		return GitPatchExecutionInput{}, ErrInvalidArgument
	}
}

// GitExecutionBackend owns complete Git use cases rather than individual
// subprocess calls. Applying a patch also needs repository discovery,
// temporary-index management, and fallback file operations in the same
// execution domain as Git itself.
type GitExecutionBackend interface {
	ListBranches(context.Context, GitExecutionScope) (GitBranches, error)
	ReadDiff(context.Context, GitExecutionScope) (GitDiffResult, error)
	ResolvePatchSupport(context.Context, GitExecutionScope) (GitPatchSupport, error)
	ApplyPatch(context.Context, GitExecutionScope, GitPatchExecutionInput) (ApplyGitPatchResult, error)
}

// RunnerBackedGitExecutionBackend describes Git implementations that claim to
// execute the complete use case in the assignment runner. It is not a trust
// marker: fixed composition verifies the package-owned concrete adapter through
// RunnerGitBackendBinding.
type RunnerBackedGitExecutionBackend interface {
	GitExecutionBackend
	RunnerBackedGitExecutionBackend()
}

type RunnerGitExecutionBinding struct {
	AssignmentID string
	LogicalRoot  string
}

type AssignmentBoundRunnerGitExecutionBackend interface {
	RunnerBackedGitExecutionBackend
	RunnerGitExecutionBinding() RunnerGitExecutionBinding
}

// NewService is the Local product constructor. It intentionally installs the
// Local Git backend rather than relying on a nil-backend fallback at call time.
func NewService(runtime RuntimeController) *Service {
	service, err := NewServiceWithGitExecutionBackend(runtime, NewLocalGitExecutionBackend())
	if err != nil {
		panic(err)
	}
	return service
}

func NewServiceWithGitExecutionBackend(
	runtime RuntimeController,
	backend GitExecutionBackend,
) (*Service, error) {
	if runtime == nil {
		panic("agent service requires a runtime")
	}
	if isNilGitExecutionDependency(backend) {
		return nil, ErrGitExecutionBackendRequired
	}
	return &Service{
		Runtime:                   runtime,
		gitExecutionBackend:       backend,
		skillOptionsCache:         newComposerSkillOptionsCache(),
		providerAvailabilityCache: newProviderAvailabilityCache(),
		capabilityCatalogCache:    newComposerCapabilityCatalogCache(),
		liveModelCache:            newComposerLiveModelCache(),
		claudeStartupLock:         newClaudeStartupSerializer(),
	}, nil
}

func (s *Service) gitBackend() (GitExecutionBackend, error) {
	if s == nil || isNilGitExecutionDependency(s.gitExecutionBackend) {
		return nil, ErrGitExecutionBackendRequired
	}
	return s.gitExecutionBackend, nil
}

func isNilGitExecutionDependency(value any) bool {
	if value == nil {
		return true
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return reflected.IsNil()
	default:
		return false
	}
}

func cloneGitBranches(value GitBranches) GitBranches {
	return GitBranches{
		Branches:      append([]string(nil), value.Branches...),
		CurrentBranch: value.CurrentBranch,
	}
}

func cloneGitDiffResult(value GitDiffResult) GitDiffResult {
	value.UntrackedPaths = append([]string(nil), value.UntrackedPaths...)
	return value
}

func cloneApplyGitPatchResult(value ApplyGitPatchResult) ApplyGitPatchResult {
	value.AppliedPaths = append([]string(nil), value.AppliedPaths...)
	value.SkippedPaths = append([]string(nil), value.SkippedPaths...)
	value.ConflictedPaths = append([]string(nil), value.ConflictedPaths...)
	return value
}
