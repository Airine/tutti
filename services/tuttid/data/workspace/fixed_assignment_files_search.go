package workspace

import (
	"context"
	"errors"
	"io/fs"
	"sort"
	"strings"
	"time"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
)

type fixedAssignmentSearchPathDisposition struct {
	descend bool
	include bool
}

type fixedAssignmentSearchPathPolicy func(
	workspacefiles.LogicalPath,
) fixedAssignmentSearchPathDisposition

func (a *FixedAssignmentFilesAdapter) Search(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	input workspacefiles.SearchInput,
) (workspacefiles.SearchResult, error) {
	start := time.Now()
	candidates, stats, walkErr := a.fixedSearchCandidates(ctx, root, input, nil)
	if fixedAssignmentSearchWalkFailed(walkErr, stats) {
		logWorkspaceFileSearch(start, root, input, candidates, stats, 0, walkErr)
		return workspacefiles.SearchResult{}, walkErr
	}

	entries := buildFixedAssignmentSearchEntries(
		workspacefiles.NormalizeLogicalRoot(root.LogicalRoot),
		input,
		candidates,
	)
	logWorkspaceFileSearch(start, root, input, candidates, stats, len(entries), nil)
	return workspacefiles.SearchResult{
		WorkspaceID: root.WorkspaceID,
		Root:        workspacefiles.NormalizeLogicalRoot(root.LogicalRoot),
		Entries:     entries,
	}, nil
}

func (a *FixedAssignmentFilesAdapter) fixedSearchCandidates(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	input workspacefiles.SearchInput,
	pathPolicy fixedAssignmentSearchPathPolicy,
) ([]workspacefiles.SearchCandidate, searchWalkStats, error) {
	if err := ctx.Err(); err != nil {
		return nil, searchWalkStats{}, err
	}
	searchRoot := workspacefiles.NormalizeLogicalRoot(root.LogicalRoot)
	if within := strings.TrimSpace(input.Within); within != "" {
		var err error
		searchRoot, err = workspacefiles.NormalizeLogicalPathWithinRoot(within, root.LogicalRoot)
		if err != nil {
			return nil, searchWalkStats{}, err
		}
	}
	searchDirectory, err := a.openDirectory(root, searchRoot)
	if err != nil {
		return nil, searchWalkStats{}, err
	}
	if err := searchDirectory.Close(); err != nil {
		return nil, searchWalkStats{}, err
	}

	includeKinds := make(map[workspacefiles.EntryKind]bool, len(input.IncludeKinds))
	for _, kind := range input.IncludeKinds {
		includeKinds[kind] = true
	}
	options := searchWalkOptions{
		allowHiddenAndNoiseDirectories: input.IncludeHidden || workspacefiles.SearchQueryTargetsHiddenOrNoise(input.Query),
		allowHiddenFiles:               input.IncludeHidden || workspacefiles.SearchQueryTargetsHiddenFile(input.Query),
		ignoredDirectories:             a.fixedSearchIgnoredDirectories(),
		includeKinds:                   includeKinds,
		maxCandidates:                  a.fixedMaxSearchCandidates(),
	}
	return a.walkFixedSearchCandidates(
		ctx,
		root,
		searchRoot,
		input,
		options,
		pathPolicy,
	)
}

func buildFixedAssignmentSearchEntries(
	logicalRoot workspacefiles.LogicalPath,
	input workspacefiles.SearchInput,
	candidates []workspacefiles.SearchCandidate,
) []workspacefiles.SearchEntry {
	var entries []workspacefiles.SearchEntry
	if strings.TrimSpace(input.Query) != "" {
		entries = workspacefiles.ScoreSearchCandidates(logicalRoot, input.Query, candidates, input.Limit)
	} else {
		fileCandidates := make([]workspacefiles.SearchCandidate, 0, len(candidates))
		for _, candidate := range candidates {
			if candidate.Kind == workspacefiles.EntryKindFile {
				fileCandidates = append(fileCandidates, candidate)
			}
		}
		entries = workspacefiles.BuildListingEntries(logicalRoot, fileCandidates, input.Limit)
	}
	return entries
}

func fixedAssignmentSearchWalkFailed(walkErr error, stats searchWalkStats) bool {
	return walkErr != nil &&
		!errors.Is(walkErr, fs.SkipAll) &&
		(!stats.deadlineExceeded || !errors.Is(walkErr, context.DeadlineExceeded))
}

func (a *FixedAssignmentFilesAdapter) walkFixedSearchCandidates(
	ctx context.Context,
	root workspacefiles.WorkspaceRoot,
	searchRoot workspacefiles.LogicalPath,
	input workspacefiles.SearchInput,
	options searchWalkOptions,
	pathPolicy fixedAssignmentSearchPathPolicy,
) ([]workspacefiles.SearchCandidate, searchWalkStats, error) {
	candidates := make([]workspacefiles.SearchCandidate, 0, input.Limit)
	stats := searchWalkStats{scannedEntryCount: 1}
	queue := []workspacefiles.LogicalPath{searchRoot}
	logicalRoot := workspacefiles.NormalizeLogicalRoot(root.LogicalRoot)

	for len(queue) > 0 {
		directoryPath := queue[0]
		queue = queue[1:]
		directory, err := a.openDirectory(root, directoryPath)
		if err != nil {
			// A mount/symlink escape is a policy failure, not an unreadable Local
			// directory that search may silently skip.
			if errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
				return candidates, stats, err
			}
			stats.skippedUnreadableCount++
			continue
		}
		file, err := directory.Open(".")
		if err != nil {
			_ = directory.Close()
			stats.skippedUnreadableCount++
			continue
		}
		dirEntries, readErr := file.ReadDir(-1)
		_ = file.Close()
		_ = directory.Close()
		if readErr != nil {
			stats.skippedUnreadableCount++
			continue
		}
		sort.Slice(dirEntries, func(left int, right int) bool {
			return dirEntries[left].Name() < dirEntries[right].Name()
		})

		for _, entry := range dirEntries {
			stats.scannedEntryCount++
			if err := ctx.Err(); err != nil {
				return candidates, stats, err
			}
			if !input.Deadline.IsZero() && time.Now().After(input.Deadline) {
				stats.deadlineExceeded = true
				return candidates, stats, context.DeadlineExceeded
			}
			if entry.Type()&fs.ModeSymlink != 0 {
				stats.skippedSymlinkEntryCount++
				continue
			}
			kind := entryKind(entry.Type())
			if kind != workspacefiles.EntryKindFile && kind != workspacefiles.EntryKindDirectory {
				stats.skippedUnsupportedCount++
				continue
			}
			childPath, err := workspacefiles.NormalizeLogicalPathWithinRoot(
				directoryPath.String()+"/"+entry.Name(),
				root.LogicalRoot,
			)
			if err != nil {
				return candidates, stats, err
			}
			disposition := fixedAssignmentSearchPathDisposition{
				descend: true,
				include: true,
			}
			if pathPolicy != nil {
				disposition = pathPolicy(childPath)
				if !disposition.descend && !disposition.include {
					continue
				}
			}
			// Opening the actual entry verifies mount identity before it is
			// enqueued or exposed as a result.
			verifiedEntry, err := a.fileEntry(root, childPath)
			if err != nil {
				if errors.Is(err, workspacefiles.ErrPathEscapesRoot) {
					return candidates, stats, err
				}
				stats.skippedUnreadableCount++
				continue
			}
			kind = verifiedEntry.Kind
			if kind == workspacefiles.EntryKindDirectory {
				if !options.allowHiddenAndNoiseDirectories && shouldIgnoreSearchEntryName(entry.Name(), options.ignoredDirectories) {
					stats.ignoredDirectoryCount++
					continue
				}
				if disposition.descend {
					queue = append(queue, childPath)
				}
			}
			if !options.allowHiddenFiles && !entry.IsDir() && strings.HasPrefix(entry.Name(), ".") {
				stats.skippedHiddenFileCount++
				continue
			}
			if len(input.Filters) > 0 {
				if kind == workspacefiles.EntryKindDirectory {
					continue
				}
				if !matchesReferenceFilterCategories(entry.Name(), false, input.Filters) {
					stats.skippedUnrequestedCount++
					continue
				}
			}
			if len(options.includeKinds) > 0 && !options.includeKinds[kind] {
				stats.skippedUnrequestedCount++
				continue
			}
			if !disposition.include {
				continue
			}
			relative, err := workspacefiles.LogicalRelativePath(childPath, logicalRoot.String())
			if err != nil {
				return candidates, stats, err
			}
			candidates = append(candidates, workspacefiles.SearchCandidate{
				Kind:         kind,
				RelativePath: relative,
			})
			if len(candidates) >= options.maxCandidates {
				stats.candidateCapReached = true
				return candidates, stats, fs.SkipAll
			}
		}
	}
	return candidates, stats, nil
}

func (a *FixedAssignmentFilesAdapter) fixedMaxSearchCandidates() int {
	if a.MaxSearchCandidates <= 0 {
		return defaultMaxSearchCandidates
	}
	return a.MaxSearchCandidates
}

func (a *FixedAssignmentFilesAdapter) fixedSearchIgnoredDirectories() map[string]struct{} {
	if a.IgnoredDirectories == nil {
		return defaultSearchIgnoredDirectories
	}
	return a.IgnoredDirectories
}
