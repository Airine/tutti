package api

import (
	"context"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
)

const workspaceGitDiffCacheControl = "no-store"

func (api DaemonAPI) ReadWorkspaceGitDiff(
	ctx context.Context,
	request tuttigenerated.ReadWorkspaceGitDiffRequestObject,
) (tuttigenerated.ReadWorkspaceGitDiffResponseObject, error) {
	if api.AgentSessionService == nil {
		return tuttigenerated.ReadWorkspaceGitDiff503JSONResponse{
			ServiceUnavailableErrorJSONResponse: agentSessionServiceUnavailableError(),
		}, nil
	}
	result, err := api.AgentSessionService.ReadWorkspaceGitDiff(ctx, string(request.WorkspaceID))
	if err != nil {
		return writeReadWorkspaceGitDiffError(err), nil
	}
	return tuttigenerated.ReadWorkspaceGitDiff200JSONResponse{
		Body:    workspaceGitDiffResponse(result),
		Headers: tuttigenerated.ReadWorkspaceGitDiff200ResponseHeaders{CacheControl: stringPointer(workspaceGitDiffCacheControl)},
	}, nil
}

func workspaceGitDiffResponse(result agentservice.GitDiffResult) tuttigenerated.WorkspaceGitDiffResponse {
	response := tuttigenerated.WorkspaceGitDiffResponse{
		Status:         tuttigenerated.WorkspaceGitDiffStatus(result.Status),
		UntrackedPaths: []string{},
	}
	if result.Status != agentservice.GitDiffStatusReady {
		return response
	}
	response.StagedPatch = result.StagedPatch
	response.UnstagedPatch = result.UnstagedPatch
	response.UntrackedPaths = append(response.UntrackedPaths, result.UntrackedPaths...)
	if result.Root != "" {
		response.Root = stringPointer(result.Root)
	}
	return response
}
