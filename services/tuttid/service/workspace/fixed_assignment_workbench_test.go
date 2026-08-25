package workspace

import (
	"context"
	"errors"
	"testing"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

func TestFixedAssignmentWorkbenchServiceConfinesSnapshotWorkspace(t *testing.T) {
	t.Parallel()

	getCalls := 0
	putCalls := 0
	service, err := NewFixedAssignmentWorkbenchService(" assignment-1 ", WorkbenchService{
		Store: stubWorkbenchStore{
			getWorkbenchSnapshotFn: func(_ context.Context, workspaceID string) (workspacebiz.WorkbenchSnapshot, error) {
				getCalls++
				return workspacebiz.WorkbenchSnapshot{WorkspaceID: workspaceID}, nil
			},
			putWorkbenchSnapshotFn: func(_ context.Context, snapshot workspacebiz.WorkbenchSnapshot) error {
				putCalls++
				if snapshot.WorkspaceID != "assignment-1" {
					t.Fatalf("stored workspace = %q", snapshot.WorkspaceID)
				}
				return nil
			},
		},
	})
	if err != nil {
		t.Fatalf("NewFixedAssignmentWorkbenchService() error = %v", err)
	}

	if _, err := service.GetSnapshot(context.Background(), " assignment-1 "); err != nil {
		t.Fatalf("GetSnapshot(assignment) error = %v", err)
	}
	if _, err := service.PutSnapshot(context.Background(), "assignment-1", validWorkbenchSnapshotInput()); err != nil {
		t.Fatalf("PutSnapshot(assignment) error = %v", err)
	}
	if getCalls != 1 || putCalls != 1 {
		t.Fatalf("store calls = get %d, put %d", getCalls, putCalls)
	}

	if _, err := service.GetSnapshot(context.Background(), "assignment-foreign"); !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("GetSnapshot(foreign) error = %v", err)
	}
	if _, err := service.PutSnapshot(context.Background(), "assignment-foreign", validWorkbenchSnapshotInput()); !errors.Is(err, ErrAssignmentWorkspaceIDMismatch) {
		t.Fatalf("PutSnapshot(foreign) error = %v", err)
	}
	if getCalls != 1 || putCalls != 1 {
		t.Fatalf("foreign workspace reached store: get %d, put %d", getCalls, putCalls)
	}
}

func TestNewFixedAssignmentWorkbenchServiceValidatesDependencies(t *testing.T) {
	t.Parallel()

	if _, err := NewFixedAssignmentWorkbenchService("", WorkbenchService{Store: stubWorkbenchStore{}}); !errors.Is(err, ErrAssignmentIDRequired) {
		t.Fatalf("missing assignment error = %v", err)
	}
	if _, err := NewFixedAssignmentWorkbenchService("assignment-1", WorkbenchService{}); !errors.Is(err, ErrAssignmentWorkbenchServiceRequired) {
		t.Fatalf("missing service error = %v", err)
	}
}

func validWorkbenchSnapshotInput() WorkbenchSnapshot {
	nodeStack := []string{"files"}
	return WorkbenchSnapshot{
		SchemaVersion: 1,
		Nodes: []WorkbenchSnapshotNode{{
			ID:    "files",
			Kind:  "workspace-files",
			Title: "Files",
			Frame: validWorkbenchSnapshotFrame(),
		}},
		NodeStack: &nodeStack,
	}
}
