package api

import (
	"testing"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	"github.com/tutti-os/tutti/services/tuttid/apierrors"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestTerminalRESTErrorWritersReturn503ForPersistenceAndClosingFailures(t *testing.T) {
	t.Parallel()

	writers := []struct {
		name  string
		write func(error) any
	}{
		{name: "list", write: func(err error) any { return writeListWorkspaceTerminalsError(err) }},
		{name: "create", write: func(err error) any { return writeCreateWorkspaceTerminalError(err) }},
		{name: "get", write: func(err error) any { return writeGetWorkspaceTerminalError(err) }},
		{name: "terminate", write: func(err error) any { return writeTerminateWorkspaceTerminalError(err) }},
		{name: "close guard", write: func(err error) any { return writeCheckWorkspaceTerminalCloseGuardError(err) }},
		{name: "resize", write: func(err error) any { return writeResizeWorkspaceTerminalError(err) }},
		{name: "snapshot", write: func(err error) any { return writeGetWorkspaceTerminalSnapshotError(err) }},
	}
	errorsToMap := []struct {
		name string
		err  error
	}{
		{name: "persistence failure", err: workspaceservice.ErrTerminalRuntimePersistenceFailed},
		{name: "service closing", err: workspaceservice.ErrTerminalServiceClosing},
	}

	for _, writer := range writers {
		writer := writer
		for _, failure := range errorsToMap {
			failure := failure
			t.Run(writer.name+"/"+failure.name, func(t *testing.T) {
				t.Parallel()

				response := terminalServiceUnavailableResponseFromWriter(t, writer.write(failure.err))
				body := tuttigenerated.ApiErrorResponse(response)
				if body.Error.Code != tuttigenerated.ServiceUnavailable ||
					body.Error.Reason == nil || *body.Error.Reason != apierrors.ReasonWorkspaceTerminalUnavailable {
					t.Fatalf("error response = %#v", body.Error)
				}
			})
		}
	}
}

func terminalServiceUnavailableResponseFromWriter(
	t *testing.T,
	response any,
) tuttigenerated.ServiceUnavailableErrorJSONResponse {
	t.Helper()
	switch typed := response.(type) {
	case tuttigenerated.ListWorkspaceTerminals503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.CreateWorkspaceTerminal503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.GetWorkspaceTerminal503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.TerminateWorkspaceTerminal503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.CheckWorkspaceTerminalCloseGuard503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.ResizeWorkspaceTerminal503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	case tuttigenerated.GetWorkspaceTerminalSnapshot503JSONResponse:
		return typed.ServiceUnavailableErrorJSONResponse
	default:
		t.Fatalf("terminal error writer returned %T, want generated 503 response", response)
		return tuttigenerated.ServiceUnavailableErrorJSONResponse{}
	}
}
