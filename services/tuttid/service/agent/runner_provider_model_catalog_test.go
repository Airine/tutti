package agent

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestNewRunnerProviderModelCatalogRequiresBoundDependencies(t *testing.T) {
	t.Parallel()

	policy := mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig())
	var typedNil *recordingRunnerProviderModelDiscoveryClient
	tests := []struct {
		name         string
		client       RunnerProviderModelDiscoveryClient
		assignmentID string
		policy       *FixedProviderRuntimeCatalog
		want         error
	}{
		{name: "missing client", assignmentID: "assignment-1", policy: policy, want: ErrRunnerProviderModelDiscoveryClientRequired},
		{name: "typed nil client", client: typedNil, assignmentID: "assignment-1", policy: policy, want: ErrRunnerProviderModelDiscoveryClientRequired},
		{name: "missing assignment", client: &recordingRunnerProviderModelDiscoveryClient{}, policy: policy, want: ErrRunnerProviderModelCatalogAssignmentRequired},
		{name: "missing policy", client: &recordingRunnerProviderModelDiscoveryClient{}, assignmentID: "assignment-1", want: ErrRunnerProviderModelCatalogPolicyRequired},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			catalog, err := NewRunnerProviderModelCatalog(test.client, test.assignmentID, test.policy)
			if catalog != nil || !errors.Is(err, test.want) {
				t.Fatalf("NewRunnerProviderModelCatalog() = (%#v, %v), want nil, %v", catalog, err, test.want)
			}
		})
	}
}

func TestRunnerProviderModelCatalogIntersectsRunnerModelsWithManifestPolicy(t *testing.T) {
	t.Parallel()

	supportsImage := true
	config := fixedProviderRuntimeTestConfig()
	config.Providers[0].Models = []AgentModelOption{
		{ID: "gpt-default", DisplayName: "Default", IsDefault: true, SupportsImageInput: &supportsImage},
		{ID: "gpt-review", DisplayName: "Review"},
		{ID: "gpt-not-installed", DisplayName: "Not installed"},
	}
	policy := mustFixedProviderRuntimeCatalog(t, config)
	client := &recordingRunnerProviderModelDiscoveryClient{result: RunnerProviderModelDiscoveryResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
		ModelIDs:     []string{"gpt-review", "runner-only", "gpt-default"},
	}}
	catalog := mustRunnerProviderModelCatalog(t, client, "assignment-1", policy)

	result, err := catalog.ListModels(context.Background(), " codex ")
	if err != nil {
		t.Fatalf("ListModels() error = %v", err)
	}
	if result.Provider != "codex" || result.Source != RunnerProviderModelCatalogSource || result.FetchedAt.IsZero() {
		t.Fatalf("ListModels() metadata = %#v", result)
	}
	if got := agentModelIDs(result.Models); !reflect.DeepEqual(got, []string{"gpt-default", "gpt-review"}) {
		t.Fatalf("ListModels() ids = %#v", got)
	}
	if len(client.requests) != 1 || client.requests[0] != (RunnerProviderModelDiscoveryRequest{
		AssignmentID: "assignment-1",
		Provider:     "codex",
	}) {
		t.Fatalf("runner requests = %#v", client.requests)
	}

	result.Models[0].ID = "mutated"
	*result.Models[0].SupportsImageInput = false
	client.result.ModelIDs[0] = "mutated"
	second, secondErr := catalog.ListModels(context.Background(), "codex")
	if secondErr != nil || !reflect.DeepEqual(agentModelIDs(second.Models), []string{"gpt-default", "gpt-review"}) ||
		second.Models[0].SupportsImageInput == nil || !*second.Models[0].SupportsImageInput ||
		len(client.requests) != 1 {
		t.Fatalf("cached ListModels() = %#v, %v; requests = %#v", second, secondErr, client.requests)
	}
	manifest, manifestErr := policy.ListModels(context.Background(), "codex")
	if manifestErr != nil || manifest.Models[0].ID != "gpt-default" ||
		manifest.Models[0].SupportsImageInput == nil || !*manifest.Models[0].SupportsImageInput {
		t.Fatalf("manifest mutated through runner result: %#v, %v", manifest, manifestErr)
	}
}

func TestRunnerProviderModelCatalogResolvesOnlyDiscoveredAllowedModels(t *testing.T) {
	t.Parallel()

	config := fixedProviderRuntimeTestConfig()
	config.Providers[0].Models = []AgentModelOption{
		{ID: "gpt-default", IsDefault: true},
		{ID: "gpt-review"},
		{ID: "gpt-offline"},
	}
	client := &recordingRunnerProviderModelDiscoveryClient{result: RunnerProviderModelDiscoveryResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
		ModelIDs:     []string{"gpt-default", "gpt-review", "runner-only"},
	}}
	catalog := mustRunnerProviderModelCatalog(
		t,
		client,
		"assignment-1",
		mustFixedProviderRuntimeCatalog(t, config),
	)

	if model, err := catalog.ResolveAllowedModel(context.Background(), "codex", ""); err != nil || model != "gpt-default" {
		t.Fatalf("ResolveAllowedModel(default) = %q, %v", model, err)
	}
	if model, err := catalog.ResolveAllowedModel(context.Background(), "codex", " gpt-review "); err != nil || model != "gpt-review" {
		t.Fatalf("ResolveAllowedModel(explicit) = %q, %v", model, err)
	}
	for _, denied := range []string{"gpt-offline", "runner-only"} {
		model, err := catalog.ResolveAllowedModel(context.Background(), "codex", denied)
		var invalid *InvalidModelError
		if model != "" || !errors.As(err, &invalid) ||
			!reflect.DeepEqual(invalid.AvailableModels, []string{"gpt-default", "gpt-review"}) {
			t.Fatalf("ResolveAllowedModel(%q) = %q, %#v (%v)", denied, model, invalid, err)
		}
	}
}

func TestRunnerProviderModelCatalogFailsClosedForMissingDefaultOrInvalidResult(t *testing.T) {
	t.Parallel()

	policy := mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig())
	tests := []struct {
		name   string
		result RunnerProviderModelDiscoveryResult
		want   error
	}{
		{
			name:   "missing default",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex", ModelIDs: []string{"runner-only"}},
			want:   ErrProviderUnavailable,
		},
		{
			name:   "assignment mismatch",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-2", Provider: "codex", ModelIDs: []string{"gpt-fixed"}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "provider is not an exact echo",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: " Codex ", ModelIDs: []string{"gpt-fixed"}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "assignment is not an exact echo",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: " assignment-1 ", Provider: "codex", ModelIDs: []string{"gpt-fixed"}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "empty ids",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex"},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "blank id",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex", ModelIDs: []string{" "}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "padded id",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex", ModelIDs: []string{" gpt-fixed "}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "nul id",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex", ModelIDs: []string{"gpt\x00fixed"}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name:   "duplicate id",
			result: RunnerProviderModelDiscoveryResult{AssignmentID: "assignment-1", Provider: "codex", ModelIDs: []string{"gpt-fixed", " gpt-fixed "}},
			want:   ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name: "too many ids",
			result: RunnerProviderModelDiscoveryResult{
				AssignmentID: "assignment-1",
				Provider:     "codex",
				ModelIDs:     makeRunnerProviderModelIDs(runnerProviderModelMaxCount + 1),
			},
			want: ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name: "oversized id",
			result: RunnerProviderModelDiscoveryResult{
				AssignmentID: "assignment-1",
				Provider:     "codex",
				ModelIDs:     []string{strings.Repeat("m", runnerProviderModelIDMaxBytes+1)},
			},
			want: ErrRunnerProviderModelDiscoveryResultInvalid,
		},
		{
			name: "invalid utf8 id",
			result: RunnerProviderModelDiscoveryResult{
				AssignmentID: "assignment-1",
				Provider:     "codex",
				ModelIDs:     []string{string([]byte{0xff})},
			},
			want: ErrRunnerProviderModelDiscoveryResultInvalid,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			catalog := mustRunnerProviderModelCatalog(
				t,
				&recordingRunnerProviderModelDiscoveryClient{result: test.result},
				"assignment-1",
				policy,
			)
			_, err := catalog.ListModels(context.Background(), "codex")
			if !errors.Is(err, test.want) {
				t.Fatalf("ListModels() error = %v, want %v", err, test.want)
			}
			if errors.Is(err, ErrProviderUnavailable) {
				var unavailable *ProviderUnavailableError
				if !errors.As(err, &unavailable) || unavailable.ReasonCode != FixedProviderRunnerModelsUnavailableReason {
					t.Fatalf("unavailable error = %#v", unavailable)
				}
			}
		})
	}
}

func TestRunnerProviderModelCatalogSanitizesClientFailureAndSkipsUnknownProvider(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProviderModelDiscoveryClient{err: errors.New("TOKEN=enterprise-runtime-private-canary")}
	catalog := mustRunnerProviderModelCatalog(
		t,
		client,
		"assignment-1",
		mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig()),
	)
	_, err := catalog.ListModels(context.Background(), "codex")
	if !errors.Is(err, ErrRunnerProviderModelDiscoveryFailed) || strings.Contains(err.Error(), "private-canary") {
		t.Fatalf("ListModels() unsanitized error = %v", err)
	}
	requestCount := len(client.requests)
	if _, err := catalog.ListModels(context.Background(), "opencode"); !isFixedProviderUnavailableError(err) {
		t.Fatalf("ListModels(unknown) error = %v", err)
	}
	if len(client.requests) != requestCount {
		t.Fatalf("unknown provider reached runner: %#v", client.requests)
	}
}

func TestRunnerProviderModelCatalogHonorsContextCancellation(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProviderModelDiscoveryClient{result: RunnerProviderModelDiscoveryResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
		ModelIDs:     []string{"gpt-fixed"},
	}}
	catalog := mustRunnerProviderModelCatalog(
		t,
		client,
		"assignment-1",
		mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig()),
	)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := catalog.ListModels(ctx, "codex"); !errors.Is(err, context.Canceled) {
		t.Fatalf("ListModels() error = %v", err)
	}
	if len(client.requests) != 0 {
		t.Fatalf("canceled request reached runner: %#v", client.requests)
	}
}

func TestRunnerProviderModelCatalogCoalescesConcurrentDiscoveryAndClonesResults(t *testing.T) {
	t.Parallel()

	client := newBlockingRunnerProviderModelDiscoveryClient(RunnerProviderModelDiscoveryResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
		ModelIDs:     []string{"gpt-fixed"},
	})
	catalog := mustRunnerProviderModelCatalog(
		t,
		client,
		"assignment-1",
		mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig()),
	)
	const callerCount = 8
	results := make(chan AgentModelCatalogResult, callerCount)
	errorsCh := make(chan error, callerCount)
	for range callerCount {
		go func() {
			result, err := catalog.ListModels(context.Background(), "codex")
			results <- result
			errorsCh <- err
		}()
	}
	<-client.started
	close(client.release)
	collected := make([]AgentModelCatalogResult, 0, callerCount)
	for range callerCount {
		if err := <-errorsCh; err != nil {
			t.Fatalf("ListModels() error = %v", err)
		}
		collected = append(collected, <-results)
	}
	if calls := client.callCount(); calls != 1 {
		t.Fatalf("DiscoverProviderModels() calls = %d, want 1", calls)
	}
	collected[0].Models[0].ID = "mutated"
	for index := 1; index < len(collected); index++ {
		if collected[index].Models[0].ID != "gpt-fixed" {
			t.Fatalf("caller %d shared mutable models: %#v", index, collected[index].Models)
		}
	}
}

func TestRunnerProviderModelCatalogCallerCancellationDoesNotPoisonSharedDiscovery(t *testing.T) {
	t.Parallel()

	client := newBlockingRunnerProviderModelDiscoveryClient(RunnerProviderModelDiscoveryResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
		ModelIDs:     []string{"gpt-fixed"},
	})
	catalog := mustRunnerProviderModelCatalog(
		t,
		client,
		"assignment-1",
		mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig()),
	)
	ctx, cancel := context.WithCancel(context.Background())
	resultCh := make(chan error, 1)
	go func() {
		_, err := catalog.ListModels(ctx, "codex")
		resultCh <- err
	}()
	<-client.started
	cancel()
	if err := <-resultCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled ListModels() error = %v, want %v", err, context.Canceled)
	}
	select {
	case <-client.finished:
		t.Fatal("caller cancellation canceled the shared runner discovery")
	default:
	}

	close(client.release)
	<-client.finished
	result, err := catalog.ListModels(context.Background(), "codex")
	if err != nil || !reflect.DeepEqual(agentModelIDs(result.Models), []string{"gpt-fixed"}) {
		t.Fatalf("cached ListModels() = %#v, %v", result, err)
	}
	if calls := client.callCount(); calls != 1 {
		t.Fatalf("DiscoverProviderModels() calls = %d, want 1", calls)
	}
}

func TestRunnerProviderModelCatalogRuntimeBindingRejectsOtherCatalogs(t *testing.T) {
	t.Parallel()

	policy := mustFixedProviderRuntimeCatalog(t, fixedProviderRuntimeTestConfig())
	catalog := mustRunnerProviderModelCatalog(
		t,
		&recordingRunnerProviderModelDiscoveryClient{},
		"assignment-1",
		policy,
	)
	if binding, ok := RunnerProviderModelCatalogRuntimeBinding(catalog); !ok ||
		binding.AssignmentID != "assignment-1" || binding.Policy != policy {
		t.Fatalf("RunnerProviderModelCatalogRuntimeBinding() = (%#v, %t)", binding, ok)
	}
	if binding, ok := RunnerProviderModelCatalogRuntimeBinding(policy); ok || binding != (RunnerProviderModelCatalogBinding{}) {
		t.Fatalf("fixed manifest binding = (%#v, %t)", binding, ok)
	}
}

type recordingRunnerProviderModelDiscoveryClient struct {
	requests []RunnerProviderModelDiscoveryRequest
	result   RunnerProviderModelDiscoveryResult
	err      error
}

type blockingRunnerProviderModelDiscoveryClient struct {
	mu       sync.Mutex
	calls    int
	result   RunnerProviderModelDiscoveryResult
	started  chan struct{}
	release  chan struct{}
	finished chan struct{}
}

func newBlockingRunnerProviderModelDiscoveryClient(
	result RunnerProviderModelDiscoveryResult,
) *blockingRunnerProviderModelDiscoveryClient {
	return &blockingRunnerProviderModelDiscoveryClient{
		result:   result,
		started:  make(chan struct{}),
		release:  make(chan struct{}),
		finished: make(chan struct{}),
	}
}

func (c *blockingRunnerProviderModelDiscoveryClient) DiscoverProviderModels(
	ctx context.Context,
	_ RunnerProviderModelDiscoveryRequest,
) (RunnerProviderModelDiscoveryResult, error) {
	c.mu.Lock()
	c.calls++
	first := c.calls == 1
	if first {
		close(c.started)
	}
	c.mu.Unlock()
	if first {
		defer close(c.finished)
	}
	select {
	case <-ctx.Done():
		return RunnerProviderModelDiscoveryResult{}, ctx.Err()
	case <-c.release:
		return c.result, nil
	}
}

func (c *blockingRunnerProviderModelDiscoveryClient) callCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls
}

func makeRunnerProviderModelIDs(count int) []string {
	models := make([]string, count)
	for index := range models {
		models[index] = "model-" + strings.Repeat("x", index%17) + string(rune('A'+index%26))
	}
	return models
}

func (c *recordingRunnerProviderModelDiscoveryClient) DiscoverProviderModels(
	_ context.Context,
	request RunnerProviderModelDiscoveryRequest,
) (RunnerProviderModelDiscoveryResult, error) {
	c.requests = append(c.requests, request)
	return c.result, c.err
}

func mustRunnerProviderModelCatalog(
	t testing.TB,
	client RunnerProviderModelDiscoveryClient,
	assignmentID string,
	policy *FixedProviderRuntimeCatalog,
) *RunnerProviderModelCatalog {
	t.Helper()
	catalog, err := NewRunnerProviderModelCatalog(client, assignmentID, policy)
	if err != nil {
		t.Fatalf("NewRunnerProviderModelCatalog() error = %v", err)
	}
	return catalog
}
