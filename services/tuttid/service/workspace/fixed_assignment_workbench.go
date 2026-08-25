package workspace

import (
	"context"
	"errors"
	"strings"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
)

var ErrAssignmentWorkbenchServiceRequired = errors.New("fixed assignment workbench service is required")

// FixedAssignmentWorkbenchService binds the durable workbench snapshot to the
// same single assignment as the catalog and execution backends. It prevents a
// client from manufacturing additional workspace IDs through snapshot APIs.
type FixedAssignmentWorkbenchService struct {
	assignmentID string
	service      WorkbenchService
}

func NewFixedAssignmentWorkbenchService(
	assignmentID string,
	service WorkbenchService,
) (*FixedAssignmentWorkbenchService, error) {
	assignmentID = strings.TrimSpace(assignmentID)
	if assignmentID == "" {
		return nil, ErrAssignmentIDRequired
	}
	if isNilFixedAssignmentDependency(service.Store) {
		return nil, ErrAssignmentWorkbenchServiceRequired
	}
	return &FixedAssignmentWorkbenchService{
		assignmentID: assignmentID,
		service:      service,
	}, nil
}

func (s *FixedAssignmentWorkbenchService) GetSnapshot(
	ctx context.Context,
	workspaceID string,
) (workspacebiz.WorkbenchSnapshot, error) {
	if err := s.validateWorkspace(ctx, workspaceID); err != nil {
		return workspacebiz.WorkbenchSnapshot{}, err
	}
	return s.service.GetSnapshot(ctx, s.assignmentID)
}

func (s *FixedAssignmentWorkbenchService) PutSnapshot(
	ctx context.Context,
	workspaceID string,
	snapshot WorkbenchSnapshot,
) (workspacebiz.WorkbenchSnapshot, error) {
	if err := s.validateWorkspace(ctx, workspaceID); err != nil {
		return workspacebiz.WorkbenchSnapshot{}, err
	}
	return s.service.PutSnapshot(ctx, s.assignmentID, snapshot)
}

func (s *FixedAssignmentWorkbenchService) validateWorkspace(
	ctx context.Context,
	workspaceID string,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil || strings.TrimSpace(s.assignmentID) == "" ||
		isNilFixedAssignmentDependency(s.service.Store) {
		return ErrAssignmentWorkbenchServiceRequired
	}
	if strings.TrimSpace(workspaceID) != s.assignmentID {
		return ErrAssignmentWorkspaceIDMismatch
	}
	return nil
}
