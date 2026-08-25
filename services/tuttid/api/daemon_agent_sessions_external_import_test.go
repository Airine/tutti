package api

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tuttigenerated "github.com/tutti-os/tutti/services/tuttid/api/generated"
	"github.com/tutti-os/tutti/services/tuttid/apierrors"
	userprojectbiz "github.com/tutti-os/tutti/services/tuttid/biz/userproject"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	userprojectservice "github.com/tutti-os/tutti/services/tuttid/service/userproject"
)

func TestScanExternalImportsFixedPolicyReturnsSafeInvalidRequest(t *testing.T) {
	const privateHostRoot = "/private/daemon/codex-history-must-not-leak"
	t.Setenv("CODEX_HOME", privateHostRoot)

	service := &agentservice.Service{
		SessionFeaturePolicy: agentservice.NewFixedAssignmentSessionFeaturePolicy(),
	}
	api := DaemonAPI{AgentSessionService: service}
	response, err := api.ScanWorkspaceExternalAgentSessionImports(
		context.Background(),
		tuttigenerated.ScanWorkspaceExternalAgentSessionImportsRequestObject{
			WorkspaceID: "assignment-1",
			Body: &tuttigenerated.ScanWorkspaceExternalAgentSessionImportsJSONRequestBody{
				Providers: &[]tuttigenerated.WorkspaceAgentProvider{"codex"},
			},
		},
	)
	if err != nil {
		t.Fatalf("ScanWorkspaceExternalAgentSessionImports() error = %v", err)
	}
	denied, ok := response.(tuttigenerated.ScanWorkspaceExternalAgentSessionImports400JSONResponse)
	if !ok {
		t.Fatalf("response = %T, want fixed-policy 400", response)
	}
	details := denied.Error
	if details.Code != tuttigenerated.InvalidRequest || details.Reason == nil ||
		*details.Reason != apierrors.ReasonAgentSessionFeatureDenied {
		t.Fatalf("error details = %#v", details)
	}
	if details.Params == nil || (*details.Params)["feature"] != string(agentservice.AgentSessionFeatureExternalImport) {
		t.Fatalf("error params = %#v, want externalImport feature", details.Params)
	}
	body, err := json.Marshal(response)
	if err != nil {
		t.Fatalf("Marshal(response) error = %v", err)
	}
	if strings.Contains(string(body), privateHostRoot) {
		t.Fatalf("fixed-policy response leaked daemon host root: %s", body)
	}
}

func TestImportExternalSessionsFixedPolicyDeniesImportAndRegisterOnlyPaths(t *testing.T) {
	const privateSelection = "/private/daemon/project-and-session-title-must-not-leak"
	useCalls := 0
	service := &agentservice.Service{
		SessionFeaturePolicy: agentservice.NewFixedAssignmentSessionFeaturePolicy(),
	}
	api := DaemonAPI{
		AgentSessionService: service,
		UserProjectService: stubUserProjectService{
			useFn: func(_ context.Context, input userprojectservice.UseInput) (userprojectbiz.Project, error) {
				useCalls++
				return userprojectbiz.Project{Path: input.Path}, nil
			},
		},
	}

	for _, importSessions := range []bool{true, false} {
		t.Run(map[bool]string{true: "import sessions", false: "register only"}[importSessions], func(t *testing.T) {
			response, err := api.ImportWorkspaceExternalAgentSessions(
				context.Background(),
				tuttigenerated.ImportWorkspaceExternalAgentSessionsRequestObject{
					WorkspaceID: "assignment-1",
					Body: &tuttigenerated.ImportWorkspaceExternalAgentSessionsJSONRequestBody{
						ImportSessions: &importSessions,
						Projects: []tuttigenerated.ExternalAgentImportProjectSelection{{
							Path: privateSelection,
						}},
					},
				},
			)
			if err != nil {
				t.Fatalf("ImportWorkspaceExternalAgentSessions() error = %v", err)
			}
			denied, ok := response.(tuttigenerated.ImportWorkspaceExternalAgentSessions400JSONResponse)
			if !ok {
				t.Fatalf("response = %T, want fixed-policy 400", response)
			}
			details := denied.Error
			if details.Code != tuttigenerated.InvalidRequest || details.Reason == nil ||
				*details.Reason != apierrors.ReasonAgentSessionFeatureDenied {
				t.Fatalf("error details = %#v", details)
			}
			if details.Params == nil || (*details.Params)["feature"] != string(agentservice.AgentSessionFeatureExternalImport) {
				t.Fatalf("error params = %#v, want externalImport feature", details.Params)
			}
			body, err := json.Marshal(response)
			if err != nil {
				t.Fatalf("Marshal(response) error = %v", err)
			}
			if strings.Contains(string(body), privateSelection) {
				t.Fatalf("fixed-policy response leaked selected host path: %s", body)
			}
		})
	}
	if useCalls != 0 {
		t.Fatalf("fixed-policy denial reached user-project registration %d times", useCalls)
	}
}

func TestAgentSessionFeatureDeniedErrorMappingSanitizesWrappedContext(t *testing.T) {
	const privateContext = "/private/daemon/project: confidential session title"
	response := writeScanWorkspaceExternalAgentSessionImportsError(fmt.Errorf(
		"external import %s: %w",
		privateContext,
		&agentservice.AgentSessionFeatureDeniedError{Feature: agentservice.AgentSessionFeatureExternalImport},
	))
	denied, ok := response.(tuttigenerated.ScanWorkspaceExternalAgentSessionImports400JSONResponse)
	if !ok {
		t.Fatalf("response = %T, want fixed-policy 400", response)
	}
	details := denied.Error
	if details.DeveloperMessage == nil || *details.DeveloperMessage != "agent session feature is unavailable in this runtime" {
		t.Fatalf("developer message = %#v", details.DeveloperMessage)
	}
	body, err := json.Marshal(response)
	if err != nil {
		t.Fatalf("Marshal(response) error = %v", err)
	}
	if strings.Contains(string(body), privateContext) {
		t.Fatalf("feature-denial mapping leaked wrapped context: %s", body)
	}

	// The exported sentinel may be wrapped without its typed feature detail.
	// It must still classify as the same safe 400 rather than a generic 502.
	sentinelResponse := writeScanWorkspaceExternalAgentSessionImportsError(fmt.Errorf(
		"%s: %w",
		privateContext,
		agentservice.ErrAgentSessionFeatureDenied,
	))
	if _, ok := sentinelResponse.(tuttigenerated.ScanWorkspaceExternalAgentSessionImports400JSONResponse); !ok {
		t.Fatalf("sentinel response = %T, want fixed-policy 400", sentinelResponse)
	}
	sentinelBody, err := json.Marshal(sentinelResponse)
	if err != nil {
		t.Fatalf("Marshal(sentinel response) error = %v", err)
	}
	if strings.Contains(string(sentinelBody), privateContext) {
		t.Fatalf("sentinel mapping leaked wrapped context: %s", sentinelBody)
	}
}

func TestRegisterExternalImportUserProjectsPreservesInputOrderInLastUsedTimes(t *testing.T) {
	var inputs []userprojectservice.UseInput
	api := DaemonAPI{
		UserProjectService: stubUserProjectService{
			useFn: func(_ context.Context, input userprojectservice.UseInput) (userprojectbiz.Project, error) {
				inputs = append(inputs, input)
				return userprojectbiz.Project{Path: input.Path}, nil
			},
		},
	}

	registered, errors := api.registerExternalImportUserProjects(context.Background(), []agentservice.ExternalImportProjectSelection{
		{Path: "/workspace/newer"},
		{Path: "/workspace/older"},
	}, true)
	if len(errors) != 0 {
		t.Fatalf("registration errors = %#v, want none", errors)
	}
	if len(registered) != 2 || len(inputs) != 2 {
		t.Fatalf("registered = %#v inputs = %#v, want two projects", registered, inputs)
	}
	if inputs[0].LastUsedAtUnixMS <= inputs[1].LastUsedAtUnixMS {
		t.Fatalf("last used times = [%d, %d], want first input newer", inputs[0].LastUsedAtUnixMS, inputs[1].LastUsedAtUnixMS)
	}
}
