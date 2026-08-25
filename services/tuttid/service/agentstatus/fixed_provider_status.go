package agentstatus

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/tutti-os/tutti/services/tuttid/biz/agentprovider"
)

const (
	ReasonFixedProviderRunnerProbeUnavailable = "fixed_provider_runner_probe_unavailable"
	ReasonFixedProviderRunnerProbeFailed      = "fixed_provider_runner_probe_failed"
	ReasonFixedProviderRunnerProbeInvalid     = "fixed_provider_runner_probe_invalid"
	ReasonFixedProviderRunnerProbeTimedOut    = "fixed_provider_runner_probe_timed_out"
	ReasonFixedProviderRunnerReady            = "fixed_provider_runner_ready"

	fixedProviderRunnerReasonCodeMaxLength = 64
	defaultFixedProviderRunnerProbeTimeout = 3 * time.Second
)

var (
	ErrFixedProviderAssignmentRequired       = errors.New("fixed provider assignment id is required")
	ErrFixedProviderProvidersRequired        = errors.New("fixed provider list is required")
	ErrFixedProviderProviderInvalid          = errors.New("fixed provider is invalid")
	ErrRunnerProviderProbeClientRequired     = errors.New("runner provider probe client is required")
	ErrRunnerProviderProbeAssignmentMismatch = errors.New("runner provider probe assignment does not match binding")
	ErrRunnerProviderProbeResultMismatch     = errors.New("runner provider probe result does not match request")
	ErrFixedProviderProbeTimeoutInvalid      = errors.New("fixed provider probe timeout is invalid")
)

// RunnerProviderProbe is the fixed-assignment provider readiness seam. Private
// code supplies a RunnerProviderProbeClient to NewRunnerProviderProbe; fixed
// composition recognizes only that package-owned assignment-bound adapter.
// tuttid must never replace an absent probe with host executable, HOME,
// network, or credential discovery.
type RunnerProviderProbe interface {
	ProbeProvider(context.Context, RunnerProviderProbeRequest) (RunnerProviderProbeResult, error)
}

// RunnerProviderProbeClient is the narrow private runner client seam. Callers
// bind it to one assignment through NewRunnerProviderProbe instead of
// implementing RunnerProviderProbe directly at the composition boundary.
type RunnerProviderProbeClient interface {
	ProbeProvider(context.Context, RunnerProviderProbeRequest) (RunnerProviderProbeResult, error)
}

type RunnerProviderProbeBinding struct {
	AssignmentID string
}

type RunnerProviderProbeRequest struct {
	AssignmentID string
	Provider     string
}

// RunnerProviderProbeResult contains only client-safe readiness facts. It
// deliberately excludes runner paths, commands, environment, credentials, and
// raw diagnostics.
type RunnerProviderProbeResult struct {
	AssignmentID     string
	AdapterInstalled bool
	AuthStatus       AuthStatus
	Availability     AvailabilityStatus
	CheckedAt        time.Time
	CLIInstalled     bool
	Provider         string
	ReasonCode       string
}

type runnerProviderProbe struct {
	assignmentID string
	client       RunnerProviderProbeClient
}

func NewRunnerProviderProbe(
	client RunnerProviderProbeClient,
	assignmentID string,
) (RunnerProviderProbe, error) {
	if isNilRunnerProviderProbeClient(client) {
		return nil, ErrRunnerProviderProbeClientRequired
	}
	assignmentID = strings.TrimSpace(assignmentID)
	if assignmentID == "" {
		return nil, ErrFixedProviderAssignmentRequired
	}
	return &runnerProviderProbe{
		assignmentID: assignmentID,
		client:       client,
	}, nil
}

func RunnerProviderProbeRuntimeBinding(
	probe RunnerProviderProbe,
) (RunnerProviderProbeBinding, bool) {
	runner, ok := probe.(*runnerProviderProbe)
	if !ok || runner == nil || isNilRunnerProviderProbeClient(runner.client) {
		return RunnerProviderProbeBinding{}, false
	}
	return RunnerProviderProbeBinding{AssignmentID: runner.assignmentID}, true
}

func (p *runnerProviderProbe) ProbeProvider(
	ctx context.Context,
	request RunnerProviderProbeRequest,
) (RunnerProviderProbeResult, error) {
	if p == nil || isNilRunnerProviderProbeClient(p.client) {
		return RunnerProviderProbeResult{}, ErrRunnerProviderProbeClientRequired
	}
	if strings.TrimSpace(request.AssignmentID) != p.assignmentID {
		return RunnerProviderProbeResult{}, ErrRunnerProviderProbeAssignmentMismatch
	}
	request.AssignmentID = p.assignmentID
	request.Provider = agentprovider.Normalize(request.Provider)
	if request.Provider == "" {
		return RunnerProviderProbeResult{}, ErrFixedProviderProviderInvalid
	}
	result, err := p.client.ProbeProvider(ctx, request)
	if err != nil {
		return RunnerProviderProbeResult{}, err
	}
	if !runnerProviderProbeResultMatches(result, p.assignmentID, request.Provider) {
		return RunnerProviderProbeResult{}, ErrRunnerProviderProbeResultMismatch
	}
	return result, nil
}

type FixedProviderStatusServiceConfig struct {
	AssignmentID string
	Providers    []string
	Probe        RunnerProviderProbe
	ProbeTimeout time.Duration
	Now          func() time.Time
}

// FixedProviderStatusService projects runner-observed readiness for the
// immutable provider set. Manifest membership selects what may be probed; it
// is never treated as evidence that a provider is installed or authenticated.
type FixedProviderStatusService struct {
	assignmentID string
	providerSet  map[string]struct{}
	providers    []string
	probe        RunnerProviderProbe
	probeTimeout time.Duration
	now          func() time.Time
}

func NewFixedProviderStatusService(
	config FixedProviderStatusServiceConfig,
) (*FixedProviderStatusService, error) {
	assignmentID := strings.TrimSpace(config.AssignmentID)
	if assignmentID == "" {
		return nil, ErrFixedProviderAssignmentRequired
	}
	providers, providerSet, err := normalizeFixedStatusProviders(config.Providers)
	if err != nil {
		return nil, err
	}
	probeTimeout := config.ProbeTimeout
	if probeTimeout < 0 {
		return nil, ErrFixedProviderProbeTimeoutInvalid
	}
	if probeTimeout == 0 {
		probeTimeout = defaultFixedProviderRunnerProbeTimeout
	}
	return &FixedProviderStatusService{
		assignmentID: assignmentID,
		providerSet:  providerSet,
		providers:    providers,
		probe:        config.Probe,
		probeTimeout: probeTimeout,
		now:          config.Now,
	}, nil
}

func (s *FixedProviderStatusService) List(
	ctx context.Context,
	input ListInput,
) (Snapshot, error) {
	if err := ctx.Err(); err != nil {
		return Snapshot{}, err
	}
	providers, err := s.requestedProviders(input.Providers)
	if err != nil {
		return Snapshot{}, err
	}
	statuses := make([]ProviderStatus, 0, len(providers))
	for _, provider := range providers {
		status, err := s.statusForProvider(ctx, provider)
		if err != nil {
			return Snapshot{}, err
		}
		statuses = append(statuses, status)
	}
	return Snapshot{
		CapturedAt: s.currentTime(),
		Providers:  statuses,
	}, nil
}

func (s *FixedProviderStatusService) Probe(
	ctx context.Context,
	input ProbeInput,
) (ProbeResult, error) {
	provider, err := s.requestedProvider(input.Provider)
	if err != nil {
		return ProbeResult{}, err
	}
	status, err := s.statusForProvider(ctx, provider)
	if err != nil {
		return ProbeResult{}, err
	}
	result := ProbeResult{
		Provider:   provider,
		Status:     ProbeFailed,
		CheckedAt:  valueOrNow(status.Availability.CheckedAt, s.currentTime()),
		ReasonCode: status.Availability.ReasonCode,
		Checks:     cloneProviderChecks(status.Checks),
	}
	switch status.Availability.Status {
	case AvailabilityReady:
		result.Status = ProbeReady
	case AvailabilityUnknown:
		result.Status = ProbeSkipped
	}
	if status.LastError != nil {
		result.LastError = &ProviderLastError{
			Code:    status.LastError.Code,
			Message: status.LastError.Message,
		}
		result.Message = status.LastError.Message
	}
	return result, nil
}

func (s *FixedProviderStatusService) RunAction(
	ctx context.Context,
	input RunActionInput,
) (RunActionResult, error) {
	if err := ctx.Err(); err != nil {
		return RunActionResult{}, err
	}
	if _, err := s.requestedProvider(input.Provider); err != nil {
		return RunActionResult{}, err
	}
	return RunActionResult{}, ErrInvalidAction
}

func (s *FixedProviderStatusService) statusForProvider(
	ctx context.Context,
	provider string,
) (ProviderStatus, error) {
	if err := ctx.Err(); err != nil {
		return ProviderStatus{}, err
	}
	checkedAt := s.currentTime()
	if s == nil || isNilRunnerProviderProbe(s.probe) {
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			ReasonFixedProviderRunnerProbeUnavailable,
			"runner provider probe is unavailable",
		), nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, s.probeTimeout)
	defer cancel()
	result, err := s.probe.ProbeProvider(probeCtx, RunnerProviderProbeRequest{
		AssignmentID: s.assignmentID,
		Provider:     provider,
	})
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ProviderStatus{}, ctxErr
		}
		if errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			return fixedProviderUnknownStatus(
				provider,
				checkedAt,
				ReasonFixedProviderRunnerProbeTimedOut,
				"runner provider probe timed out",
			), nil
		}
		reasonCode := ReasonFixedProviderRunnerProbeFailed
		message := "runner provider probe failed"
		if errors.Is(err, ErrRunnerProviderProbeResultMismatch) {
			reasonCode = ReasonFixedProviderRunnerProbeInvalid
			message = "runner provider probe returned mismatched assignment or provider"
		}
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			reasonCode,
			message,
		), nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ProviderStatus{}, ctxErr
	}
	if errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			ReasonFixedProviderRunnerProbeTimedOut,
			"runner provider probe timed out",
		), nil
	}
	if !runnerProviderProbeResultMatches(result, s.assignmentID, provider) {
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			ReasonFixedProviderRunnerProbeInvalid,
			"runner provider probe returned mismatched assignment or provider",
		), nil
	}
	return fixedProviderStatusFromProbe(provider, checkedAt, result), nil
}

func runnerProviderProbeResultMatches(
	result RunnerProviderProbeResult,
	assignmentID string,
	provider string,
) bool {
	return result.AssignmentID == assignmentID && result.Provider == provider
}

func fixedProviderStatusFromProbe(
	provider string,
	fallbackTime time.Time,
	result RunnerProviderProbeResult,
) ProviderStatus {
	checkedAt := result.CheckedAt.UTC()
	if checkedAt.IsZero() {
		checkedAt = fallbackTime
	}
	availability := normalizeFixedProviderProbeAvailability(result.Availability)
	authStatus := normalizeFixedProviderProbeAuthStatus(result.AuthStatus)
	reasonCode, reasonCodeValid := normalizeFixedProviderRunnerReasonCode(result.ReasonCode)
	if !reasonCodeValid {
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			ReasonFixedProviderRunnerProbeInvalid,
			"runner provider probe returned an invalid reason code",
		)
	}
	validReady := availability == AvailabilityReady &&
		result.CLIInstalled &&
		result.AdapterInstalled &&
		authStatus == AuthAuthenticated
	if availability == AvailabilityReady && !validReady {
		return fixedProviderUnknownStatus(
			provider,
			checkedAt,
			ReasonFixedProviderRunnerProbeInvalid,
			"runner provider probe returned inconsistent readiness",
		)
	}
	if reasonCode == "" {
		if validReady {
			reasonCode = ReasonFixedProviderRunnerReady
		} else {
			reasonCode = string(availability)
		}
	}
	status := ProviderStatus{
		Provider: provider,
		Availability: Availability{
			Status:     availability,
			ReasonCode: reasonCode,
			CheckedAt:  &checkedAt,
		},
		CLI:     CLIStatus{Installed: result.CLIInstalled},
		Adapter: AdapterStatus{Installed: result.AdapterInstalled},
		Auth:    AuthInfo{Status: authStatus, AuthMethod: "assignment-runner"},
		Checks: []ProviderCheck{{
			Name:   "runner-probe",
			Passed: validReady,
			Detail: fixedProviderProbeDetail(availability),
		}},
	}
	if !validReady {
		status.LastError = &ProviderLastError{
			Code:    reasonCode,
			Message: fixedProviderProbeDetail(availability),
		}
	}
	return status
}

func fixedProviderUnknownStatus(
	provider string,
	checkedAt time.Time,
	reasonCode string,
	message string,
) ProviderStatus {
	return ProviderStatus{
		Provider: provider,
		Availability: Availability{
			Status:     AvailabilityUnknown,
			ReasonCode: reasonCode,
			CheckedAt:  &checkedAt,
		},
		CLI:     CLIStatus{Installed: false},
		Adapter: AdapterStatus{Installed: false},
		Auth:    AuthInfo{Status: AuthUnknown, AuthMethod: "assignment-runner"},
		Checks: []ProviderCheck{{
			Name:   "runner-probe",
			Passed: false,
			Detail: message,
		}},
		LastError: &ProviderLastError{Code: reasonCode, Message: message},
	}
}

func (s *FixedProviderStatusService) requestedProviders(requested []string) ([]string, error) {
	if s == nil || len(s.providers) == 0 {
		return nil, ErrFixedProviderProvidersRequired
	}
	if len(requested) == 0 {
		return append([]string(nil), s.providers...), nil
	}
	providers := make([]string, 0, len(requested))
	for _, raw := range requested {
		provider, err := s.requestedProvider(raw)
		if err != nil {
			return nil, err
		}
		providers = append(providers, provider)
	}
	return providers, nil
}

func (s *FixedProviderStatusService) requestedProvider(raw string) (string, error) {
	if s == nil || len(s.providerSet) == 0 {
		return "", ErrFixedProviderProvidersRequired
	}
	provider := agentprovider.Normalize(raw)
	if provider == "" {
		return "", ErrInvalidProvider
	}
	if _, ok := s.providerSet[provider]; !ok {
		return "", ErrInvalidProvider
	}
	return provider, nil
}

func normalizeFixedStatusProviders(values []string) ([]string, map[string]struct{}, error) {
	if len(values) == 0 {
		return nil, nil, ErrFixedProviderProvidersRequired
	}
	providers := make([]string, 0, len(values))
	providerSet := make(map[string]struct{}, len(values))
	for _, raw := range values {
		provider := agentprovider.Normalize(raw)
		if provider == "" {
			return nil, nil, ErrFixedProviderProviderInvalid
		}
		if _, exists := providerSet[provider]; exists {
			continue
		}
		providerSet[provider] = struct{}{}
		providers = append(providers, provider)
	}
	if len(providers) == 0 {
		return nil, nil, ErrFixedProviderProvidersRequired
	}
	return providers, providerSet, nil
}

func normalizeFixedProviderProbeAvailability(value AvailabilityStatus) AvailabilityStatus {
	switch value {
	case AvailabilityReady,
		AvailabilityNotInstalled,
		AvailabilityAuthRequired,
		AvailabilityUnsupported,
		AvailabilityUnknown:
		return value
	default:
		return AvailabilityUnknown
	}
}

func normalizeFixedProviderProbeAuthStatus(value AuthStatus) AuthStatus {
	switch value {
	case AuthAuthenticated, AuthRequired, AuthUnknown:
		return value
	default:
		return AuthUnknown
	}
}

// normalizeFixedProviderRunnerReasonCode keeps the private runner result a
// client-safe machine code instead of an arbitrary diagnostics channel. Empty
// is valid because the service derives a package-owned reason from availability.
func normalizeFixedProviderRunnerReasonCode(value string) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", true
	}
	if len(value) > fixedProviderRunnerReasonCodeMaxLength {
		return "", false
	}
	for index := range len(value) {
		character := value[index]
		if isFixedProviderReasonCodeLetterOrDigit(character) {
			continue
		}
		if index > 0 && index < len(value)-1 && (character == '_' || character == '-') {
			continue
		}
		return "", false
	}
	return value, true
}

func isFixedProviderReasonCodeLetterOrDigit(value byte) bool {
	return value >= 'a' && value <= 'z' || value >= '0' && value <= '9'
}

func fixedProviderProbeDetail(availability AvailabilityStatus) string {
	switch availability {
	case AvailabilityReady:
		return "runner provider probe reported ready"
	case AvailabilityNotInstalled:
		return "runner provider probe reported runtime unavailable"
	case AvailabilityAuthRequired:
		return "runner provider probe reported authentication required"
	case AvailabilityUnsupported:
		return "runner provider probe reported provider unsupported"
	default:
		return "runner provider availability is unknown"
	}
}

func valueOrNow(value *time.Time, fallback time.Time) time.Time {
	if value == nil || value.IsZero() {
		return fallback
	}
	return value.UTC()
}

func (s *FixedProviderStatusService) currentTime() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

func isNilRunnerProviderProbe(value RunnerProviderProbe) bool {
	if value == nil {
		return true
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return reflected.IsNil()
	default:
		return false
	}
}

func isNilRunnerProviderProbeClient(value RunnerProviderProbeClient) bool {
	if value == nil {
		return true
	}
	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return reflected.IsNil()
	default:
		return false
	}
}
