package main

import (
	"context"
	"testing"

	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func TestRunCreatesAndReopensOneAssignmentWorkspaceIdempotently(t *testing.T) {
	t.Setenv("TUTTI_STATE_DIR", t.TempDir())
	t.Setenv("TUTTI_ASSIGNMENT_ID", "assignment-1")
	t.Setenv("TUTTI_ASSIGNMENT_NAME", "Assignment 1")

	for range 2 {
		if err := run(context.Background()); err != nil {
			t.Fatalf("run() error = %v", err)
		}
	}

	store, err := workspacedata.OpenSQLiteStore(workspacedata.DefaultDBPath())
	if err != nil {
		t.Fatalf("OpenSQLiteStore() error = %v", err)
	}
	defer store.Close()
	workspaces, err := store.List(context.Background())
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(workspaces) != 1 || workspaces[0].ID != "assignment-1" {
		t.Fatalf("workspaces = %#v, want assignment-1", workspaces)
	}
	startup, err := store.GetStartup(context.Background())
	if err != nil {
		t.Fatalf("GetStartup() error = %v", err)
	}
	if startup == nil || startup.ID != "assignment-1" {
		t.Fatalf("startup = %#v, want assignment-1", startup)
	}
}
