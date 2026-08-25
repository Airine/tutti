package agent

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/tutti-os/tutti/services/tuttid/biz/agentprovider"
	"golang.org/x/sync/singleflight"
)

const (
	RunnerProviderModelCatalogSource           = "fixed-assignment-runner-model-discovery"
	FixedProviderRunnerModelsUnavailableReason = "fixed_provider_runner_models_unavailable"
	runnerProviderModelCacheTTL                = 30 * time.Second
	runnerProviderModelDiscoveryTimeout        = 20 * time.Second
	runnerProviderModelMaxCount                = 256
	runnerProviderModelIDMaxBytes              = 512
)

var (
	ErrRunnerProviderModelDiscoveryClientRequired   = errors.New("runner provider model discovery client is required")
	ErrRunnerProviderModelCatalogAssignmentRequired = errors.New("runner provider model catalog assignment id is required")
	ErrRunnerProviderModelCatalogPolicyRequired     = errors.New("runner provider model catalog policy is required")
	ErrRunnerProviderModelDiscoveryFailed           = errors.New("runner provider model discovery failed")
	ErrRunnerProviderModelDiscoveryResultInvalid    = errors.New("runner provider model discovery result is invalid")
)

// RunnerProviderModelDiscoveryClient is the narrow private runner client seam
// used by fixed-assignment tuttid editions. The private implementation owns
// the runner protocol and any provider CLI invocation; this public contract
// deliberately carries no command, environment, credential, or diagnostics.
type RunnerProviderModelDiscoveryClient interface {
	DiscoverProviderModels(
		context.Context,
		RunnerProviderModelDiscoveryRequest,
	) (RunnerProviderModelDiscoveryResult, error)
}

type RunnerProviderModelDiscoveryRequest struct {
	AssignmentID string
	Provider     string
}

// RunnerProviderModelDiscoveryResult echoes the assignment and provider so
// the public adapter can reject confused-deputy or cross-assignment results.
// Model IDs are only availability evidence; they never expand the manifest
// allowlist or replace its display metadata and default selection.
type RunnerProviderModelDiscoveryResult struct {
	AssignmentID string
	Provider     string
	ModelIDs     []string
}

type RunnerProviderModelCatalogBinding struct {
	AssignmentID string
	Policy       *FixedProviderRuntimeCatalog
}

// RunnerProviderModelCatalog intersects runner-observed model IDs with the
// immutable fixed provider manifest. The manifest remains authoritative for
// membership, metadata, ordering, and the required default model.
type RunnerProviderModelCatalog struct {
	assignmentID string
	client       RunnerProviderModelDiscoveryClient
	policy       *FixedProviderRuntimeCatalog

	mu    sync.Mutex
	cache map[string]runnerProviderModelCacheEntry
	group singleflight.Group
}

type runnerProviderModelCacheEntry struct {
	result    AgentModelCatalogResult
	expiresAt time.Time
}

func NewRunnerProviderModelCatalog(
	client RunnerProviderModelDiscoveryClient,
	assignmentID string,
	policy *FixedProviderRuntimeCatalog,
) (*RunnerProviderModelCatalog, error) {
	if isNilRunnerProviderModelDiscoveryClient(client) {
		return nil, ErrRunnerProviderModelDiscoveryClientRequired
	}
	assignmentID = strings.TrimSpace(assignmentID)
	if assignmentID == "" {
		return nil, ErrRunnerProviderModelCatalogAssignmentRequired
	}
	if policy == nil {
		return nil, ErrRunnerProviderModelCatalogPolicyRequired
	}
	return &RunnerProviderModelCatalog{
		assignmentID: assignmentID,
		client:       client,
		policy:       policy,
	}, nil
}

func RunnerProviderModelCatalogRuntimeBinding(
	catalog AgentModelCatalog,
) (RunnerProviderModelCatalogBinding, bool) {
	runner, ok := catalog.(*RunnerProviderModelCatalog)
	if !ok || runner == nil || runner.policy == nil ||
		isNilRunnerProviderModelDiscoveryClient(runner.client) {
		return RunnerProviderModelCatalogBinding{}, false
	}
	return RunnerProviderModelCatalogBinding{
		AssignmentID: runner.assignmentID,
		Policy:       runner.policy,
	}, true
}

func (c *RunnerProviderModelCatalog) ListModels(
	ctx context.Context,
	provider string,
) (AgentModelCatalogResult, error) {
	if err := ctx.Err(); err != nil {
		return AgentModelCatalogResult{}, err
	}
	if c == nil || c.policy == nil || isNilRunnerProviderModelDiscoveryClient(c.client) {
		return AgentModelCatalogResult{}, ErrRunnerProviderModelDiscoveryClientRequired
	}
	manifest, err := c.policy.ListModels(ctx, provider)
	if err != nil {
		return AgentModelCatalogResult{}, err
	}
	normalized := agentprovider.Normalize(manifest.Provider)
	now := time.Now().UTC()
	if cached, ok := c.readCachedModels(normalized, now); ok {
		return cached, nil
	}
	resultCh := c.group.DoChan(normalized, func() (any, error) {
		discoveryCtx, cancel := context.WithTimeout(
			context.WithoutCancel(ctx),
			runnerProviderModelDiscoveryTimeout,
		)
		defer cancel()
		return c.discoverModels(discoveryCtx, manifest, normalized)
	})
	select {
	case <-ctx.Done():
		return AgentModelCatalogResult{}, ctx.Err()
	case shared := <-resultCh:
		if shared.Err != nil {
			return AgentModelCatalogResult{}, shared.Err
		}
		result, ok := shared.Val.(AgentModelCatalogResult)
		if !ok {
			return AgentModelCatalogResult{}, ErrRunnerProviderModelDiscoveryResultInvalid
		}
		return cloneAgentModelCatalogResult(result), nil
	}
}

func (c *RunnerProviderModelCatalog) discoverModels(
	ctx context.Context,
	manifest AgentModelCatalogResult,
	normalized string,
) (AgentModelCatalogResult, error) {
	now := time.Now().UTC()
	if cached, ok := c.readCachedModels(normalized, now); ok {
		return cached, nil
	}
	result, err := c.client.DiscoverProviderModels(ctx, RunnerProviderModelDiscoveryRequest{
		AssignmentID: c.assignmentID,
		Provider:     normalized,
	})
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return AgentModelCatalogResult{}, context.Canceled
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return AgentModelCatalogResult{}, context.DeadlineExceeded
		}
		return AgentModelCatalogResult{}, ErrRunnerProviderModelDiscoveryFailed
	}
	discovered, valid := validateRunnerProviderModelDiscoveryResult(
		result,
		c.assignmentID,
		normalized,
	)
	if !valid {
		return AgentModelCatalogResult{}, ErrRunnerProviderModelDiscoveryResultInvalid
	}
	models, defaultAvailable := intersectRunnerProviderModels(manifest.Models, discovered)
	if len(models) == 0 || !defaultAvailable {
		return AgentModelCatalogResult{}, runnerProviderModelsUnavailableError(normalized)
	}
	now = time.Now().UTC()
	catalogResult := AgentModelCatalogResult{
		Provider:  normalized,
		Source:    RunnerProviderModelCatalogSource,
		FetchedAt: now,
		Models:    models,
	}
	c.writeCachedModels(normalized, catalogResult, now.Add(runnerProviderModelCacheTTL))
	return catalogResult, nil
}

func (c *RunnerProviderModelCatalog) ResolveAllowedModel(
	ctx context.Context,
	provider string,
	requested string,
) (string, error) {
	result, err := c.ListModels(ctx, provider)
	if err != nil {
		return "", err
	}
	requested = strings.TrimSpace(requested)
	available := make([]string, 0, len(result.Models))
	defaultModel := ""
	for _, model := range result.Models {
		modelID := strings.TrimSpace(model.ID)
		available = append(available, modelID)
		if model.IsDefault {
			defaultModel = modelID
		}
		if requested != "" && requested == modelID {
			return modelID, nil
		}
	}
	if requested == "" && defaultModel != "" {
		return defaultModel, nil
	}
	return "", &InvalidModelError{
		Provider:        result.Provider,
		Model:           requested,
		AvailableModels: available,
	}
}

func validateRunnerProviderModelDiscoveryResult(
	result RunnerProviderModelDiscoveryResult,
	assignmentID string,
	provider string,
) (map[string]struct{}, bool) {
	if result.AssignmentID != assignmentID || result.Provider != provider ||
		len(result.ModelIDs) == 0 || len(result.ModelIDs) > runnerProviderModelMaxCount {
		return nil, false
	}
	models := make(map[string]struct{}, len(result.ModelIDs))
	for _, rawModelID := range result.ModelIDs {
		modelID := strings.TrimSpace(rawModelID)
		if modelID == "" || modelID != rawModelID ||
			len(modelID) > runnerProviderModelIDMaxBytes || !utf8.ValidString(modelID) ||
			strings.ContainsRune(modelID, '\x00') {
			return nil, false
		}
		if _, duplicate := models[modelID]; duplicate {
			return nil, false
		}
		models[modelID] = struct{}{}
	}
	return models, true
}

func intersectRunnerProviderModels(
	manifest []AgentModelOption,
	discovered map[string]struct{},
) ([]AgentModelOption, bool) {
	models := make([]AgentModelOption, 0, len(manifest))
	defaultAvailable := false
	for _, model := range manifest {
		if _, ok := discovered[strings.TrimSpace(model.ID)]; !ok {
			continue
		}
		if model.IsDefault {
			defaultAvailable = true
		}
		model.SupportsImageInput = cloneFixedProviderBoolPointer(model.SupportsImageInput)
		models = append(models, model)
	}
	return models, defaultAvailable
}

func runnerProviderModelsUnavailableError(provider string) error {
	return &ProviderUnavailableError{
		Provider:   fixedProviderRuntimeDisplayProvider(provider),
		ReasonCode: FixedProviderRunnerModelsUnavailableReason,
		Message:    "provider models are unavailable in the assignment runner",
	}
}

func (c *RunnerProviderModelCatalog) readCachedModels(
	provider string,
	now time.Time,
) (AgentModelCatalogResult, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.cache[provider]
	if !ok || !now.Before(entry.expiresAt) {
		if ok {
			delete(c.cache, provider)
		}
		return AgentModelCatalogResult{}, false
	}
	return cloneAgentModelCatalogResult(entry.result), true
}

func (c *RunnerProviderModelCatalog) writeCachedModels(
	provider string,
	result AgentModelCatalogResult,
	expiresAt time.Time,
) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cache == nil {
		c.cache = make(map[string]runnerProviderModelCacheEntry)
	}
	c.cache[provider] = runnerProviderModelCacheEntry{
		result:    cloneAgentModelCatalogResult(result),
		expiresAt: expiresAt,
	}
}

func isNilRunnerProviderModelDiscoveryClient(client RunnerProviderModelDiscoveryClient) bool {
	if client == nil {
		return true
	}
	value := reflect.ValueOf(client)
	switch value.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return value.IsNil()
	default:
		return false
	}
}

var _ AgentModelCatalog = (*RunnerProviderModelCatalog)(nil)
var _ EnforcedAgentModelCatalog = (*RunnerProviderModelCatalog)(nil)
