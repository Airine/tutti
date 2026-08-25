package workspace

import (
	"context"
	"errors"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

type fixedAssignmentSearchSource struct {
	adapter    *FixedAssignmentFilesAdapter
	input      workspacefiles.SearchInput
	pathPolicy fixedAssignmentSearchPathPolicy
	root       workspacefiles.WorkspaceRoot
}

func (a *FixedAssignmentFilesRouter) searchAcrossFixedAssignmentRoots(
	ctx context.Context,
	searchPath workspacefiles.LogicalPath,
	input workspacefiles.SearchInput,
) (workspacefiles.SearchResult, error) {
	start := time.Now()
	logicalRoot := workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot)
	if err := ctx.Err(); err != nil {
		logWorkspaceFileSearch(start, a.baseRoot, input, nil, searchWalkStats{}, 0, err)
		return workspacefiles.SearchResult{}, err
	}
	if !input.Deadline.IsZero() && time.Now().After(input.Deadline) {
		stats := searchWalkStats{deadlineExceeded: true}
		entries := buildFixedAssignmentSearchEntries(logicalRoot, input, nil)
		logWorkspaceFileSearch(start, a.baseRoot, input, nil, stats, len(entries), nil)
		return workspacefiles.SearchResult{
			WorkspaceID: a.baseRoot.WorkspaceID,
			Root:        logicalRoot,
			Entries:     entries,
		}, nil
	}
	sources, err := a.fixedAssignmentSearchSources(ctx, searchPath, input)
	if err != nil {
		logWorkspaceFileSearch(start, a.baseRoot, input, nil, searchWalkStats{}, 0, err)
		return workspacefiles.SearchResult{}, err
	}

	allCandidates := make([]workspacefiles.SearchCandidate, 0, input.Limit)
	seenPaths := make(map[string]struct{})
	var combinedStats searchWalkStats
	for _, source := range sources {
		if err := ctx.Err(); err != nil {
			logWorkspaceFileSearch(start, a.baseRoot, input, allCandidates, combinedStats, 0, err)
			return workspacefiles.SearchResult{}, err
		}
		if !input.Deadline.IsZero() && time.Now().After(input.Deadline) {
			combinedStats.deadlineExceeded = true
			break
		}

		candidates, stats, walkErr := source.adapter.fixedSearchCandidates(
			ctx,
			source.root,
			source.input,
			source.pathPolicy,
		)
		mergeFixedAssignmentSearchStats(&combinedStats, stats)
		if fixedAssignmentSearchWalkFailed(walkErr, stats) {
			logWorkspaceFileSearch(start, a.baseRoot, input, allCandidates, combinedStats, 0, walkErr)
			return workspacefiles.SearchResult{}, walkErr
		}
		allCandidates, err = appendFixedAssignmentSearchCandidates(
			allCandidates,
			seenPaths,
			candidates,
			source.root.LogicalRoot,
			a.baseRoot.LogicalRoot,
		)
		if err != nil {
			logWorkspaceFileSearch(start, a.baseRoot, input, allCandidates, combinedStats, 0, err)
			return workspacefiles.SearchResult{}, err
		}
		if stats.deadlineExceeded {
			break
		}
		if !input.Deadline.IsZero() && time.Now().After(input.Deadline) {
			combinedStats.deadlineExceeded = true
			break
		}
	}
	if err := ctx.Err(); err != nil {
		logWorkspaceFileSearch(start, a.baseRoot, input, allCandidates, combinedStats, 0, err)
		return workspacefiles.SearchResult{}, err
	}

	entries := buildFixedAssignmentSearchEntries(logicalRoot, input, allCandidates)
	logWorkspaceFileSearch(start, a.baseRoot, input, allCandidates, combinedStats, len(entries), nil)
	return workspacefiles.SearchResult{
		WorkspaceID: a.baseRoot.WorkspaceID,
		Root:        logicalRoot,
		Entries:     entries,
	}, nil
}

func (a *FixedAssignmentFilesRouter) fixedAssignmentSearchSources(
	ctx context.Context,
	searchPath workspacefiles.LogicalPath,
	input workspacefiles.SearchInput,
) ([]fixedAssignmentSearchSource, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	selectedBindings := make([]fixedAssignmentReadOnlyFilesBinding, 0, len(a.readOnly))
	for _, binding := range a.readOnly {
		if fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, searchPath.String()) {
			selectedBindings = append(selectedBindings, binding)
		}
	}
	sort.Slice(selectedBindings, func(left int, right int) bool {
		return selectedBindings[left].root.LogicalRoot < selectedBindings[right].root.LogicalRoot
	})
	for _, binding := range selectedBindings {
		if binding.adapter == nil {
			return nil, ErrFixedAssignmentFileRootInvalid
		}
		if err := a.validateFixedAssignmentSearchCollision(ctx, binding.root); err != nil {
			return nil, err
		}
	}

	baseExists := true
	if searchPath != workspacefiles.NormalizeLogicalRoot(a.baseRoot.LogicalRoot) {
		directory, exists, err := a.openFixedAssignmentBaseVirtualDirectory(ctx, searchPath)
		if err != nil {
			return nil, err
		}
		baseExists = exists
		if directory != nil {
			if err := directory.Close(); err != nil {
				return nil, err
			}
		}
	}

	sources := make([]fixedAssignmentSearchSource, 0, len(selectedBindings)+1)
	if baseExists {
		baseInput := input
		baseInput.Within = searchPath.String()
		sources = append(sources, fixedAssignmentSearchSource{
			adapter:    a.base,
			input:      baseInput,
			pathPolicy: a.fixedAssignmentWritableSearchPathPolicy,
			root:       a.baseRoot,
		})
	}
	for _, binding := range selectedBindings {
		if !a.fixedAssignmentSearchBindingVisible(searchPath, binding.root, input) {
			continue
		}
		readOnlyInput := input
		readOnlyInput.Within = binding.root.LogicalRoot
		sources = append(sources, fixedAssignmentSearchSource{
			adapter: binding.adapter,
			input:   readOnlyInput,
			root:    binding.root,
		})
	}
	return sources, nil
}

func (a *FixedAssignmentFilesRouter) fixedAssignmentSearchBindingVisible(
	searchPath workspacefiles.LogicalPath,
	root workspacefiles.WorkspaceRoot,
	input workspacefiles.SearchInput,
) bool {
	if input.IncludeHidden || workspacefiles.SearchQueryTargetsHiddenOrNoise(input.Query) {
		return true
	}
	relative, err := workspacefiles.LogicalRelativePath(
		workspacefiles.NormalizeLogicalRoot(root.LogicalRoot),
		searchPath.String(),
	)
	if err != nil {
		return false
	}
	ignoredDirectories := a.base.fixedSearchIgnoredDirectories()
	for _, segment := range strings.Split(relative, "/") {
		if shouldIgnoreSearchEntryName(segment, ignoredDirectories) {
			return false
		}
	}
	return true
}

func (a *FixedAssignmentFilesRouter) fixedAssignmentWritableSearchPathPolicy(
	logicalPath workspacefiles.LogicalPath,
) fixedAssignmentSearchPathDisposition {
	for _, binding := range a.readOnly {
		if fixedAssignmentLogicalPathWithin(logicalPath.String(), binding.root.LogicalRoot) {
			return fixedAssignmentSearchPathDisposition{}
		}
		if fixedAssignmentLogicalPathWithin(binding.root.LogicalRoot, logicalPath.String()) {
			return fixedAssignmentSearchPathDisposition{descend: true}
		}
	}
	return fixedAssignmentSearchPathDisposition{descend: true, include: true}
}

func (a *FixedAssignmentFilesRouter) validateFixedAssignmentSearchCollision(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
) error {
	logicalRoot := workspacefiles.NormalizeLogicalRoot(root.LogicalRoot)
	parent, exists, err := a.openFixedAssignmentBaseVirtualDirectory(
		ctx,
		workspacefiles.LogicalPathDir(logicalRoot),
	)
	if err != nil || !exists {
		return err
	}
	defer parent.Close()

	opened, err := fixedAssignmentFileOpenNoFollow(
		parent,
		workspacefiles.LogicalPathBase(logicalRoot),
		os.O_RDONLY|fixedAssignmentFileNonblockFlag(),
		0,
	)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fixedAssignmentFileNoFollowError(err, logicalRoot)
	}
	defer opened.Close()
	if err := a.base.validateOpenedFileMount(opened, logicalRoot); err != nil {
		return err
	}
	info, err := opened.Stat()
	if err != nil {
		return fixedAssignmentFileError(err, logicalRoot)
	}
	if !info.IsDir() {
		return workspacefiles.ErrInvalidEntryKind
	}
	return nil
}

func appendFixedAssignmentSearchCandidates(
	destination []workspacefiles.SearchCandidate,
	seenPaths map[string]struct{},
	candidates []workspacefiles.SearchCandidate,
	sourceRoot string,
	baseRoot string,
) ([]workspacefiles.SearchCandidate, error) {
	for _, candidate := range candidates {
		if candidate.RelativePath == "" || candidate.RelativePath == "." ||
			path.IsAbs(candidate.RelativePath) ||
			path.Clean(candidate.RelativePath) != candidate.RelativePath ||
			strings.Contains(candidate.RelativePath, "\\") ||
			strings.ContainsRune(candidate.RelativePath, '\x00') {
			return destination, workspacefiles.ErrPathEscapesRoot
		}
		logicalPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
			path.Join(sourceRoot, candidate.RelativePath),
			sourceRoot,
		)
		if err != nil {
			return destination, err
		}
		logicalPath, err = workspacefiles.NormalizeLogicalPathWithinRoot(
			logicalPath.String(),
			baseRoot,
		)
		if err != nil {
			return destination, err
		}
		relative, err := workspacefiles.LogicalRelativePath(logicalPath, baseRoot)
		if err != nil || relative == "" {
			if err != nil {
				return destination, err
			}
			return destination, ErrFixedAssignmentFileRootInvalid
		}
		if _, duplicate := seenPaths[relative]; duplicate {
			return destination, ErrFixedAssignmentFileRootInvalid
		}
		seenPaths[relative] = struct{}{}
		destination = append(destination, workspacefiles.SearchCandidate{
			Kind:         candidate.Kind,
			RelativePath: relative,
		})
	}
	return destination, nil
}

func mergeFixedAssignmentSearchStats(destination *searchWalkStats, source searchWalkStats) {
	destination.candidateCapReached = destination.candidateCapReached || source.candidateCapReached
	destination.deadlineExceeded = destination.deadlineExceeded || source.deadlineExceeded
	destination.ignoredDirectoryCount += source.ignoredDirectoryCount
	destination.scannedEntryCount += source.scannedEntryCount
	destination.skippedHiddenFileCount += source.skippedHiddenFileCount
	destination.skippedUnsupportedCount += source.skippedUnsupportedCount
	destination.skippedUnrequestedCount += source.skippedUnrequestedCount
	destination.skippedUnreadableCount += source.skippedUnreadableCount
	destination.skippedSymlinkEntryCount += source.skippedSymlinkEntryCount
}
