package workspace

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

var errFixedAssignmentCatalogDuplicate = errors.New("workspace already exists")

type fixedAssignmentCatalogStore struct {
	mu        sync.Mutex
	items     map[string]workspacebiz.Summary
	startupID string
	calls     []fixedAssignmentCatalogStoreCall
}

type fixedAssignmentCatalogStoreCall struct {
	method      string
	workspaceID string
	workspace   workspacebiz.Summary
}

func newFixedAssignmentCatalogStore(items ...workspacebiz.Summary) *fixedAssignmentCatalogStore {
	store := &fixedAssignmentCatalogStore{items: make(map[string]workspacebiz.Summary, len(items))}
	for _, item := range items {
		store.items[item.ID] = cloneFixedAssignmentWorkspaceSummary(item)
	}
	return store
}

func (s *fixedAssignmentCatalogStore) Create(ctx context.Context, workspace workspacebiz.Summary) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("Create", workspace.ID, workspace)
	if _, exists := s.items[workspace.ID]; exists {
		return errFixedAssignmentCatalogDuplicate
	}
	s.items[workspace.ID] = cloneFixedAssignmentWorkspaceSummary(workspace)
	return nil
}

func (s *fixedAssignmentCatalogStore) Delete(ctx context.Context, workspaceID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("Delete", workspaceID, workspacebiz.Summary{})
	if _, exists := s.items[workspaceID]; !exists {
		return workspacedata.ErrWorkspaceNotFound
	}
	delete(s.items, workspaceID)
	return nil
}

func (s *fixedAssignmentCatalogStore) Get(ctx context.Context, workspaceID string) (workspacebiz.Summary, error) {
	if err := ctx.Err(); err != nil {
		return workspacebiz.Summary{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("Get", workspaceID, workspacebiz.Summary{})
	workspace, exists := s.items[workspaceID]
	if !exists {
		return workspacebiz.Summary{}, workspacedata.ErrWorkspaceNotFound
	}
	return cloneFixedAssignmentWorkspaceSummary(workspace), nil
}

func (s *fixedAssignmentCatalogStore) GetStartup(ctx context.Context) (*workspacebiz.Summary, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("GetStartup", s.startupID, workspacebiz.Summary{})
	workspace, exists := s.items[s.startupID]
	if !exists {
		return nil, nil
	}
	cloned := cloneFixedAssignmentWorkspaceSummary(workspace)
	return &cloned, nil
}

func (s *fixedAssignmentCatalogStore) List(ctx context.Context) ([]workspacebiz.Summary, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("List", "", workspacebiz.Summary{})
	ids := make([]string, 0, len(s.items))
	for id := range s.items {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	result := make([]workspacebiz.Summary, 0, len(ids))
	for _, id := range ids {
		result = append(result, cloneFixedAssignmentWorkspaceSummary(s.items[id]))
	}
	return result, nil
}

func (s *fixedAssignmentCatalogStore) Open(ctx context.Context, workspaceID string) (workspacebiz.Summary, error) {
	if err := ctx.Err(); err != nil {
		return workspacebiz.Summary{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("Open", workspaceID, workspacebiz.Summary{})
	workspace, exists := s.items[workspaceID]
	if !exists {
		return workspacebiz.Summary{}, workspacedata.ErrWorkspaceNotFound
	}
	now := time.Now().UTC()
	workspace.LastOpenedAt = &now
	s.items[workspaceID] = workspace
	s.startupID = workspaceID
	return cloneFixedAssignmentWorkspaceSummary(workspace), nil
}

func (s *fixedAssignmentCatalogStore) Update(ctx context.Context, workspace workspacebiz.Summary) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordLocked("Update", workspace.ID, workspace)
	existing, exists := s.items[workspace.ID]
	if !exists {
		return workspacedata.ErrWorkspaceNotFound
	}
	existing.Name = workspace.Name
	s.items[workspace.ID] = existing
	return nil
}

func (s *fixedAssignmentCatalogStore) recordLocked(
	method string,
	workspaceID string,
	workspace workspacebiz.Summary,
) {
	s.calls = append(s.calls, fixedAssignmentCatalogStoreCall{
		method:      method,
		workspaceID: workspaceID,
		workspace:   cloneFixedAssignmentWorkspaceSummary(workspace),
	})
}

func (s *fixedAssignmentCatalogStore) resetCalls() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = nil
}

func (s *fixedAssignmentCatalogStore) callsSnapshot() []fixedAssignmentCatalogStoreCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make([]fixedAssignmentCatalogStoreCall, len(s.calls))
	copy(result, s.calls)
	return result
}

func (s *fixedAssignmentCatalogStore) itemsSnapshot() map[string]workspacebiz.Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := make(map[string]workspacebiz.Summary, len(s.items))
	for id, workspace := range s.items {
		result[id] = cloneFixedAssignmentWorkspaceSummary(workspace)
	}
	return result
}

func TestFixedAssignmentCatalogInitializesExactWorkspaceIdempotently(t *testing.T) {
	t.Parallel()

	foreignOpenedAt := time.Now().UTC().Add(-time.Hour)
	foreign := workspacebiz.Summary{
		ID:           "foreign-workspace",
		Name:         "Foreign Workspace",
		LastOpenedAt: &foreignOpenedAt,
	}
	store := newFixedAssignmentCatalogStore(foreign)

	service, err := NewFixedAssignmentCatalogService(
		context.Background(),
		store,
		FixedAssignmentCatalogServiceConfig{
			AssignmentID: " assignment-1 ",
			Name:         " Assignment Workspace ",
		},
	)
	if err != nil {
		t.Fatalf("NewFixedAssignmentCatalogService() error = %v", err)
	}
	if service.assignment.ID != "assignment-1" || service.assignment.Name != "Assignment Workspace" {
		t.Fatalf("assignment = %#v, want normalized fixed assignment", service.assignment)
	}

	if _, err := NewFixedAssignmentCatalogService(
		context.Background(),
		store,
		FixedAssignmentCatalogServiceConfig{
			AssignmentID: "assignment-1",
			Name:         "Assignment Workspace",
		},
	); err != nil {
		t.Fatalf("second NewFixedAssignmentCatalogService() error = %v", err)
	}

	items := store.itemsSnapshot()
	if len(items) != 2 {
		t.Fatalf("stored workspaces = %#v, want assignment plus untouched foreign workspace", items)
	}
	if got := items["assignment-1"]; got.ID != "assignment-1" || got.Name != "Assignment Workspace" {
		t.Fatalf("stored assignment = %#v", got)
	}
	if got := items[foreign.ID]; got.Name != foreign.Name || got.LastOpenedAt == nil || !got.LastOpenedAt.Equal(foreignOpenedAt) {
		t.Fatalf("foreign workspace changed = %#v, want %#v", got, foreign)
	}

	createCalls := 0
	updateCalls := 0
	for _, call := range store.callsSnapshot() {
		switch call.method {
		case "Create":
			createCalls++
			if call.workspaceID != "assignment-1" {
				t.Fatalf("Create() targeted %q, want assignment-1", call.workspaceID)
			}
		case "Update":
			updateCalls++
		}
	}
	if createCalls != 1 || updateCalls != 0 {
		t.Fatalf("create calls = %d, update calls = %d; want idempotent 1/0", createCalls, updateCalls)
	}
}

func TestFixedAssignmentCatalogReconcilesOnlyAssignmentName(t *testing.T) {
	t.Parallel()

	assignmentOpenedAt := time.Now().UTC().Add(-2 * time.Hour)
	foreignOpenedAt := time.Now().UTC().Add(-time.Hour)
	store := newFixedAssignmentCatalogStore(
		workspacebiz.Summary{
			ID:           "assignment-1",
			Name:         "Stale Name",
			LastOpenedAt: &assignmentOpenedAt,
		},
		workspacebiz.Summary{
			ID:           "foreign-workspace",
			Name:         "Foreign Workspace",
			LastOpenedAt: &foreignOpenedAt,
		},
	)

	if _, err := NewFixedAssignmentCatalogService(
		context.Background(),
		store,
		FixedAssignmentCatalogServiceConfig{
			AssignmentID: "assignment-1",
			Name:         "Assignment Workspace",
		},
	); err != nil {
		t.Fatalf("NewFixedAssignmentCatalogService() error = %v", err)
	}

	items := store.itemsSnapshot()
	assignment := items["assignment-1"]
	if assignment.Name != "Assignment Workspace" {
		t.Fatalf("assignment name = %q, want reconciled name", assignment.Name)
	}
	if assignment.LastOpenedAt == nil || !assignment.LastOpenedAt.Equal(assignmentOpenedAt) {
		t.Fatalf("assignment last opened = %#v, want preserved %s", assignment.LastOpenedAt, assignmentOpenedAt)
	}
	foreign := items["foreign-workspace"]
	if foreign.Name != "Foreign Workspace" || foreign.LastOpenedAt == nil || !foreign.LastOpenedAt.Equal(foreignOpenedAt) {
		t.Fatalf("foreign workspace changed = %#v", foreign)
	}

	updates := 0
	for _, call := range store.callsSnapshot() {
		if call.method != "Update" {
			continue
		}
		updates++
		if call.workspaceID != "assignment-1" || call.workspace.Name != "Assignment Workspace" {
			t.Fatalf("Update() call = %#v, want fixed assignment only", call)
		}
	}
	if updates != 1 {
		t.Fatalf("Update() calls = %d, want 1", updates)
	}
}

func TestFixedAssignmentCatalogHidesExistingForeignWorkspaces(t *testing.T) {
	t.Parallel()

	foreignOpenedAt := time.Now().UTC().Add(time.Hour)
	store := newFixedAssignmentCatalogStore(
		workspacebiz.Summary{ID: "assignment-1", Name: "Assignment Workspace"},
		workspacebiz.Summary{
			ID:           "foreign-workspace",
			Name:         "Foreign Workspace",
			LastOpenedAt: &foreignOpenedAt,
		},
	)
	store.startupID = "foreign-workspace"
	service := newFixedAssignmentCatalogServiceForTest(t, store)
	store.resetCalls()

	listed, err := service.List(context.Background())
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(listed) != 1 || listed[0].ID != "assignment-1" {
		t.Fatalf("List() = %#v, want only assignment-1", listed)
	}
	startup, err := service.Startup(context.Background())
	if err != nil {
		t.Fatalf("Startup() error = %v", err)
	}
	if startup == nil || startup.ID != "assignment-1" {
		t.Fatalf("Startup() = %#v, want assignment-1", startup)
	}
	got, err := service.Get(context.Background(), " assignment-1 ")
	if err != nil || got.ID != "assignment-1" {
		t.Fatalf("Get() = %#v, %v", got, err)
	}
	opened, err := service.Open(context.Background(), "assignment-1")
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	if opened.ID != "assignment-1" || opened.LastOpenedAt == nil {
		t.Fatalf("Open() = %#v, want opened assignment", opened)
	}

	for _, method := range []string{"Get", "Open"} {
		var err error
		if method == "Get" {
			_, err = service.Get(context.Background(), "foreign-workspace")
		} else {
			_, err = service.Open(context.Background(), "foreign-workspace")
		}
		if !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
			t.Fatalf("%s(foreign) error = %v, want %v", method, err, workspacedata.ErrWorkspaceNotFound)
		}
	}

	items := store.itemsSnapshot()
	foreign := items["foreign-workspace"]
	if foreign.Name != "Foreign Workspace" || foreign.LastOpenedAt == nil || !foreign.LastOpenedAt.Equal(foreignOpenedAt) {
		t.Fatalf("foreign workspace changed = %#v", foreign)
	}
	for _, call := range store.callsSnapshot() {
		if call.method == "List" || call.method == "GetStartup" || call.workspaceID == "foreign-workspace" {
			t.Fatalf("fixed catalog accessed foreign catalog state: %#v", call)
		}
	}
}

func TestFixedAssignmentCatalogRejectsMutationsWithoutStoreCalls(t *testing.T) {
	t.Parallel()

	store := newFixedAssignmentCatalogStore(
		workspacebiz.Summary{ID: "assignment-1", Name: "Assignment Workspace"},
		workspacebiz.Summary{ID: "foreign-workspace", Name: "Foreign Workspace"},
	)
	service := newFixedAssignmentCatalogServiceForTest(t, store)
	store.resetCalls()

	if _, err := service.Create(context.Background(), CreateInput{Name: "Other"}); !errors.Is(err, ErrAssignmentWorkspaceCatalogImmutable) {
		t.Fatalf("Create() error = %v, want %v", err, ErrAssignmentWorkspaceCatalogImmutable)
	}
	if _, err := service.Update(context.Background(), "assignment-1", UpdateInput{Name: "Renamed"}); !errors.Is(err, ErrAssignmentWorkspaceCatalogImmutable) {
		t.Fatalf("Update() error = %v, want %v", err, ErrAssignmentWorkspaceCatalogImmutable)
	}
	if _, err := service.Delete(context.Background(), "assignment-1"); !errors.Is(err, ErrAssignmentWorkspaceCatalogImmutable) {
		t.Fatalf("Delete() error = %v, want %v", err, ErrAssignmentWorkspaceCatalogImmutable)
	}
	if _, err := service.Update(context.Background(), "foreign-workspace", UpdateInput{Name: "Renamed"}); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("Update(foreign) error = %v, want %v", err, workspacedata.ErrWorkspaceNotFound)
	}
	if _, err := service.Delete(context.Background(), "foreign-workspace"); !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
		t.Fatalf("Delete(foreign) error = %v, want %v", err, workspacedata.ErrWorkspaceNotFound)
	}
	if calls := store.callsSnapshot(); len(calls) != 0 {
		t.Fatalf("mutation methods called store: %#v", calls)
	}

	items := store.itemsSnapshot()
	if items["assignment-1"].Name != "Assignment Workspace" || items["foreign-workspace"].Name != "Foreign Workspace" {
		t.Fatalf("workspaces changed = %#v", items)
	}
}

func TestFixedAssignmentCatalogHonorsCanceledContextWithoutStoreCalls(t *testing.T) {
	t.Parallel()

	store := newFixedAssignmentCatalogStore(
		workspacebiz.Summary{ID: "assignment-1", Name: "Assignment Workspace"},
	)
	service := newFixedAssignmentCatalogServiceForTest(t, store)
	store.resetCalls()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	operations := []struct {
		name string
		run  func() error
	}{
		{name: "initialize", run: func() error { return service.Initialize(ctx) }},
		{name: "list", run: func() error { _, err := service.List(ctx); return err }},
		{name: "startup", run: func() error { _, err := service.Startup(ctx); return err }},
		{name: "create", run: func() error { _, err := service.Create(ctx, CreateInput{Name: "Other"}); return err }},
		{name: "get", run: func() error { _, err := service.Get(ctx, "assignment-1"); return err }},
		{name: "open", run: func() error { _, err := service.Open(ctx, "assignment-1"); return err }},
		{name: "update", run: func() error { _, err := service.Update(ctx, "assignment-1", UpdateInput{Name: "Other"}); return err }},
		{name: "delete", run: func() error { _, err := service.Delete(ctx, "assignment-1"); return err }},
	}
	for _, operation := range operations {
		operation := operation
		t.Run(operation.name, func(t *testing.T) {
			if err := operation.run(); !errors.Is(err, context.Canceled) {
				t.Fatalf("error = %v, want %v", err, context.Canceled)
			}
		})
	}
	if calls := store.callsSnapshot(); len(calls) != 0 {
		t.Fatalf("canceled operations called store: %#v", calls)
	}

	if _, err := NewFixedAssignmentCatalogService(ctx, store, FixedAssignmentCatalogServiceConfig{
		AssignmentID: "assignment-1",
		Name:         "Assignment Workspace",
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled constructor error = %v, want %v", err, context.Canceled)
	}
	if calls := store.callsSnapshot(); len(calls) != 0 {
		t.Fatalf("canceled constructor called store: %#v", calls)
	}
}

func TestFixedAssignmentCatalogValidatesConfigurationAndTypedNilStore(t *testing.T) {
	t.Parallel()

	var typedNilStore *fixedAssignmentCatalogStore
	tests := []struct {
		name    string
		store   workspacedata.CatalogStore
		config  FixedAssignmentCatalogServiceConfig
		wantErr error
	}{
		{
			name:    "nil store",
			config:  FixedAssignmentCatalogServiceConfig{AssignmentID: "assignment-1", Name: "Assignment"},
			wantErr: ErrAssignmentWorkspaceCatalogStoreRequired,
		},
		{
			name:    "typed nil store",
			store:   typedNilStore,
			config:  FixedAssignmentCatalogServiceConfig{AssignmentID: "assignment-1", Name: "Assignment"},
			wantErr: ErrAssignmentWorkspaceCatalogStoreRequired,
		},
		{
			name:    "blank assignment id",
			store:   newFixedAssignmentCatalogStore(),
			config:  FixedAssignmentCatalogServiceConfig{Name: "Assignment"},
			wantErr: ErrAssignmentIDRequired,
		},
		{
			name:    "blank assignment name",
			store:   newFixedAssignmentCatalogStore(),
			config:  FixedAssignmentCatalogServiceConfig{AssignmentID: "assignment-1"},
			wantErr: ErrAssignmentWorkspaceNameRequired,
		},
		{
			name:    "nul assignment id",
			store:   newFixedAssignmentCatalogStore(),
			config:  FixedAssignmentCatalogServiceConfig{AssignmentID: "assignment\x00-1", Name: "Assignment"},
			wantErr: ErrAssignmentWorkspaceCatalogValueInvalid,
		},
		{
			name:    "nul assignment name",
			store:   newFixedAssignmentCatalogStore(),
			config:  FixedAssignmentCatalogServiceConfig{AssignmentID: "assignment-1", Name: "Assignment\x00Name"},
			wantErr: ErrAssignmentWorkspaceCatalogValueInvalid,
		},
	}
	for _, test := range tests {
		test := test
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			_, err := NewFixedAssignmentCatalogService(context.Background(), test.store, test.config)
			if !errors.Is(err, test.wantErr) {
				t.Fatalf("error = %v, want %v", err, test.wantErr)
			}
			if store, ok := test.store.(*fixedAssignmentCatalogStore); ok && store != nil {
				if calls := store.callsSnapshot(); len(calls) != 0 {
					t.Fatalf("invalid configuration called store: %#v", calls)
				}
			}
		})
	}
}

func TestFixedAssignmentCatalogConcurrentInitializationIsIdempotent(t *testing.T) {
	t.Parallel()

	store := newFixedAssignmentCatalogStore()
	const constructors = 16
	errorsByConstructor := make(chan error, constructors)
	var waitGroup sync.WaitGroup
	for range constructors {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			_, err := NewFixedAssignmentCatalogService(
				context.Background(),
				store,
				FixedAssignmentCatalogServiceConfig{
					AssignmentID: "assignment-1",
					Name:         "Assignment Workspace",
				},
			)
			errorsByConstructor <- err
		}()
	}
	waitGroup.Wait()
	close(errorsByConstructor)
	for err := range errorsByConstructor {
		if err != nil {
			t.Fatalf("concurrent constructor error = %v", err)
		}
	}

	items := store.itemsSnapshot()
	if len(items) != 1 || items["assignment-1"].Name != "Assignment Workspace" {
		t.Fatalf("stored workspaces = %#v, want one fixed assignment", items)
	}
}

func newFixedAssignmentCatalogServiceForTest(
	t *testing.T,
	store workspacedata.CatalogStore,
) *FixedAssignmentCatalogService {
	t.Helper()
	service, err := NewFixedAssignmentCatalogService(
		context.Background(),
		store,
		FixedAssignmentCatalogServiceConfig{
			AssignmentID: "assignment-1",
			Name:         "Assignment Workspace",
		},
	)
	if err != nil {
		t.Fatalf("NewFixedAssignmentCatalogService() error = %v", err)
	}
	return service
}
