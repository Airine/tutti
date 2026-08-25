package workspace

import (
	"context"
	"errors"
	"fmt"
	"strings"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

var (
	ErrAssignmentWorkspaceCatalogStoreRequired = errors.New("fixed assignment workspace catalog store is required")
	ErrAssignmentWorkspaceNameRequired         = errors.New("assignment workspace name is required")
	ErrAssignmentWorkspaceCatalogValueInvalid  = errors.New("fixed assignment workspace catalog value is invalid")
	ErrAssignmentWorkspaceCatalogImmutable     = errors.New("fixed assignment workspace catalog is immutable")
)

type FixedAssignmentCatalogServiceConfig struct {
	AssignmentID string
	Name         string
}

// FixedAssignmentCatalogService projects one control-plane assignment over an
// existing CatalogStore. The configured workspace is initialized once during
// construction; every public catalog operation remains confined to that ID.
type FixedAssignmentCatalogService struct {
	store      workspacedata.CatalogStore
	assignment workspacebiz.Summary
}

// NewFixedAssignmentCatalogService validates the immutable assignment
// binding and idempotently creates or reconciles that exact workspace. It does
// not enumerate, open, rename, or delete any other workspace in the store.
func NewFixedAssignmentCatalogService(
	ctx context.Context,
	store workspacedata.CatalogStore,
	config FixedAssignmentCatalogServiceConfig,
) (*FixedAssignmentCatalogService, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if isNilFixedAssignmentDependency(store) {
		return nil, ErrAssignmentWorkspaceCatalogStoreRequired
	}

	assignmentID := strings.TrimSpace(config.AssignmentID)
	if assignmentID == "" {
		return nil, ErrAssignmentIDRequired
	}
	name := strings.TrimSpace(config.Name)
	if name == "" {
		return nil, ErrAssignmentWorkspaceNameRequired
	}
	if strings.ContainsRune(assignmentID, '\x00') || strings.ContainsRune(name, '\x00') {
		return nil, ErrAssignmentWorkspaceCatalogValueInvalid
	}

	service := &FixedAssignmentCatalogService{
		store: store,
		assignment: workspacebiz.Summary{
			ID:   assignmentID,
			Name: name,
		},
	}
	if err := service.Initialize(ctx); err != nil {
		return nil, err
	}
	return service, nil
}

// Initialize idempotently upserts only the configured assignment workspace.
// It is exposed for composition roots that need to reassert the invariant
// after restoring a catalog snapshot.
func (s *FixedAssignmentCatalogService) Initialize(ctx context.Context) error {
	if err := s.validate(ctx); err != nil {
		return err
	}

	current, err := s.store.Get(ctx, s.assignment.ID)
	if err == nil {
		if err := ctx.Err(); err != nil {
			return err
		}
		return s.reconcileExisting(ctx, current)
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	if !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		return fmt.Errorf("initialize fixed assignment workspace: get: %w", err)
	}

	if err := s.store.Create(ctx, cloneFixedAssignmentWorkspaceSummary(s.assignment)); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		// Another initializer may have won the create race. Re-read the exact
		// assignment ID and reconcile it before surfacing the create error.
		current, getErr := s.store.Get(ctx, s.assignment.ID)
		if getErr != nil {
			return fmt.Errorf("initialize fixed assignment workspace: create: %w", err)
		}
		return s.reconcileExisting(ctx, current)
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	created, err := s.store.Get(ctx, s.assignment.ID)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return fmt.Errorf("initialize fixed assignment workspace: verify create: %w", err)
	}
	return s.validateStoredAssignment(created)
}

func (s *FixedAssignmentCatalogService) List(ctx context.Context) ([]workspacebiz.Summary, error) {
	workspace, err := s.get(ctx)
	if err != nil {
		return nil, err
	}
	return []workspacebiz.Summary{workspace}, nil
}

func (s *FixedAssignmentCatalogService) Startup(ctx context.Context) (*workspacebiz.Summary, error) {
	workspace, err := s.get(ctx)
	if err != nil {
		return nil, err
	}
	return &workspace, nil
}

func (s *FixedAssignmentCatalogService) Create(
	ctx context.Context,
	_ CreateInput,
) (workspacebiz.Summary, error) {
	if err := s.validate(ctx); err != nil {
		return workspacebiz.Summary{}, err
	}
	return workspacebiz.Summary{}, ErrAssignmentWorkspaceCatalogImmutable
}

func (s *FixedAssignmentCatalogService) Get(
	ctx context.Context,
	workspaceID string,
) (workspacebiz.Summary, error) {
	if err := s.validateRequestedWorkspace(ctx, workspaceID); err != nil {
		return workspacebiz.Summary{}, err
	}
	return s.get(ctx)
}

func (s *FixedAssignmentCatalogService) Open(
	ctx context.Context,
	workspaceID string,
) (workspacebiz.Summary, error) {
	if err := s.validateRequestedWorkspace(ctx, workspaceID); err != nil {
		return workspacebiz.Summary{}, err
	}

	workspace, err := s.store.Open(ctx, s.assignment.ID)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return workspacebiz.Summary{}, ctxErr
		}
		return workspacebiz.Summary{}, err
	}
	if err := ctx.Err(); err != nil {
		return workspacebiz.Summary{}, err
	}
	if err := s.validateStoredAssignment(workspace); err != nil {
		return workspacebiz.Summary{}, err
	}
	return cloneFixedAssignmentWorkspaceSummary(workspace), nil
}

func (s *FixedAssignmentCatalogService) Update(
	ctx context.Context,
	workspaceID string,
	_ UpdateInput,
) (workspacebiz.Summary, error) {
	if err := s.validateRequestedWorkspace(ctx, workspaceID); err != nil {
		return workspacebiz.Summary{}, err
	}
	return workspacebiz.Summary{}, ErrAssignmentWorkspaceCatalogImmutable
}

func (s *FixedAssignmentCatalogService) Delete(
	ctx context.Context,
	workspaceID string,
) (DeleteResult, error) {
	if err := s.validateRequestedWorkspace(ctx, workspaceID); err != nil {
		return DeleteResult{}, err
	}
	return DeleteResult{}, ErrAssignmentWorkspaceCatalogImmutable
}

func (s *FixedAssignmentCatalogService) get(ctx context.Context) (workspacebiz.Summary, error) {
	if err := s.validate(ctx); err != nil {
		return workspacebiz.Summary{}, err
	}
	workspace, err := s.store.Get(ctx, s.assignment.ID)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return workspacebiz.Summary{}, ctxErr
		}
		return workspacebiz.Summary{}, err
	}
	if err := ctx.Err(); err != nil {
		return workspacebiz.Summary{}, err
	}
	if err := s.validateStoredAssignment(workspace); err != nil {
		return workspacebiz.Summary{}, err
	}
	return cloneFixedAssignmentWorkspaceSummary(workspace), nil
}

func (s *FixedAssignmentCatalogService) reconcileExisting(
	ctx context.Context,
	current workspacebiz.Summary,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := s.validateStoredAssignmentID(current); err != nil {
		return err
	}
	if current.Name == s.assignment.Name {
		return nil
	}
	if err := s.store.Update(ctx, cloneFixedAssignmentWorkspaceSummary(s.assignment)); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return fmt.Errorf("initialize fixed assignment workspace: update: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	updated, err := s.store.Get(ctx, s.assignment.ID)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return fmt.Errorf("initialize fixed assignment workspace: verify update: %w", err)
	}
	return s.validateStoredAssignment(updated)
}

func (s *FixedAssignmentCatalogService) validateRequestedWorkspace(
	ctx context.Context,
	workspaceID string,
) error {
	if err := s.validate(ctx); err != nil {
		return err
	}
	if strings.TrimSpace(workspaceID) != s.assignment.ID {
		// Do not reveal whether a foreign workspace exists in the backing
		// catalog. The public catalog contract already defines this sentinel.
		return workspacedata.ErrWorkspaceNotFound
	}
	return nil
}

func (s *FixedAssignmentCatalogService) validate(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil || isNilFixedAssignmentDependency(s.store) {
		return ErrAssignmentWorkspaceCatalogStoreRequired
	}
	if strings.TrimSpace(s.assignment.ID) == "" {
		return ErrAssignmentIDRequired
	}
	if strings.TrimSpace(s.assignment.Name) == "" {
		return ErrAssignmentWorkspaceNameRequired
	}
	return nil
}

func (s *FixedAssignmentCatalogService) validateStoredAssignment(workspace workspacebiz.Summary) error {
	if err := s.validateStoredAssignmentID(workspace); err != nil {
		return err
	}
	if workspace.Name != s.assignment.Name {
		return ErrAssignmentWorkspaceOperationFailed
	}
	return nil
}

func (s *FixedAssignmentCatalogService) validateStoredAssignmentID(workspace workspacebiz.Summary) error {
	if workspace.ID != s.assignment.ID {
		return ErrAssignmentWorkspaceOperationFailed
	}
	return nil
}

func cloneFixedAssignmentWorkspaceSummary(workspace workspacebiz.Summary) workspacebiz.Summary {
	cloned := workspace
	if workspace.LastOpenedAt != nil {
		lastOpenedAt := *workspace.LastOpenedAt
		cloned.LastOpenedAt = &lastOpenedAt
	}
	return cloned
}
