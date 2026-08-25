//go:build darwin

package main

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	workspacefiles "github.com/tutti-os/tutti/packages/workspace/files"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
	agentservice "github.com/tutti-os/tutti/services/tuttid/service/agent"
	agentstatusservice "github.com/tutti-os/tutti/services/tuttid/service/agentstatus"
	workspaceservice "github.com/tutti-os/tutti/services/tuttid/service/workspace"
)

func TestFixedAssignmentDaemonCompositionBindsApprovedReadOnlyRootsOnDarwin(t *testing.T) {
	workspacePhysicalRoot := t.TempDir()
	datasetPhysicalRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(datasetPhysicalRoot, "dataset.txt"), []byte("dataset"), 0o600); err != nil {
		t.Fatalf("write dataset fixture: %v", err)
	}
	processTransport := mustDaemonRunnerProcessTransport(
		t,
		&recordingDaemonProcessClient{},
		"assignment-1",
	)
	composition, err := newFixedAssignmentDaemonComposition(fixedAssignmentDaemonCompositionInput{
		Workspace: workspaceservice.FixedAssignmentWorkspaceResolverConfig{
			AssignmentID: "assignment-1",
			PhysicalRoot: workspacePhysicalRoot,
			ApprovedReadOnlyRoots: []workspaceservice.FixedAssignmentReadOnlyRootConfig{{
				LogicalRoot:  "/workspace/input",
				PhysicalRoot: datasetPhysicalRoot,
			}},
		},
		WorkspaceName:    "Assignment 1",
		ProcessTransport: processTransport,
		GitBackend:       mustDaemonRunnerGitBackend(t, "assignment-1", "/workspace"),
		TerminalBackend:  mustDaemonRunnerTerminalBackend(t, &recordingDaemonTerminalClient{}, "assignment-1", "/workspace"),
		ProviderProbe: mustDaemonRunnerProviderProbe(t, &recordingDaemonProviderProbe{result: agentstatusservice.RunnerProviderProbeResult{
			AssignmentID:     "assignment-1",
			AdapterInstalled: true,
			AuthStatus:       agentstatusservice.AuthAuthenticated,
			Availability:     agentstatusservice.AvailabilityReady,
			CLIInstalled:     true,
			Provider:         "codex",
		}}, "assignment-1"),
		ProviderModelDiscoveryClient: readyDaemonProviderModelDiscovery("assignment-1", "codex", "gpt-fixed"),
		ProviderRuntimes: agentservice.FixedProviderRuntimeCatalogConfig{Providers: []agentservice.FixedProviderRuntimeConfig{{
			Provider: "codex",
			Command:  []string{"codex", "app-server"},
			Models:   []agentservice.AgentModelOption{{ID: "gpt-fixed", IsDefault: true}},
		}}},
	})
	if err != nil {
		t.Fatalf("newFixedAssignmentDaemonComposition() error = %v", err)
	}
	t.Cleanup(func() { closeDaemonFileAdapter(composition.fileService.Adapter) })

	router, ok := composition.fileService.Adapter.(*workspacedata.FixedAssignmentFilesRouter)
	if !ok {
		t.Fatalf("fixed file adapter = %T, want approved-root router", composition.fileService.Adapter)
	}
	if router.KernelReadOnlyMountsValidated() {
		t.Fatal("Darwin fixed router falsely claimed kernel read-only mount validation")
	}
	want := []workspacefiles.WorkspaceRoot{{
		WorkspaceID:  "assignment-1",
		LogicalRoot:  "/workspace/input",
		PhysicalRoot: composition.approvedReadOnlyRoots[0].PhysicalRoot,
	}}
	if got := router.ApprovedReadOnlyRoots(); !reflect.DeepEqual(got, want) {
		t.Fatalf("router approved roots = %#v, want %#v", got, want)
	}
	content, err := composition.fileService.ReadFile(
		context.Background(),
		"assignment-1",
		"/workspace/input/dataset.txt",
		1024,
	)
	if err != nil || string(content.Bytes) != "dataset" {
		t.Fatalf("ReadFile(dataset) = %q, %v", content.Bytes, err)
	}
	listing, err := composition.fileService.ListDirectory(
		context.Background(),
		"assignment-1",
		workspacefiles.DirectoryListInput{Path: "/workspace/input"},
	)
	if err != nil || len(listing.Entries) != 1 || listing.Root != "/workspace/input" {
		t.Fatalf("ListDirectory(dataset) = %#v, %v", listing, err)
	}
	search, err := composition.fileService.Search(context.Background(), "assignment-1", workspacefiles.SearchInput{
		Query:  "dataset",
		Within: "/workspace/input",
	})
	if err != nil || len(search.Entries) != 1 || search.Entries[0].Path != "/workspace/input/dataset.txt" {
		t.Fatalf("Search(dataset) = %#v, %v", search, err)
	}
}
