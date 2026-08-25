package agentstatus

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestFixedProviderStatusServiceUsesRunnerProbeWithoutLeakingRuntimeDetails(t *testing.T) {
	t.Parallel()

	checkedAt := time.Date(2026, time.July, 10, 12, 0, 0, 0, time.UTC)
	probe := &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
		AssignmentID:     "assignment-1",
		AdapterInstalled: true,
		AuthStatus:       AuthAuthenticated,
		Availability:     AvailabilityReady,
		CheckedAt:        checkedAt,
		CLIInstalled:     true,
		Provider:         "codex",
	}}
	service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
		AssignmentID: "assignment-1",
		Providers:    []string{"codex"},
		Probe:        probe,
		Now:          func() time.Time { return checkedAt },
	})

	snapshot, err := service.List(context.Background(), ListInput{IncludeNetwork: true})
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if !snapshot.CapturedAt.Equal(checkedAt) || len(snapshot.Providers) != 1 {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	status := snapshot.Providers[0]
	if status.Provider != "codex" || status.Availability.Status != AvailabilityReady ||
		status.Availability.ReasonCode != ReasonFixedProviderRunnerReady ||
		!status.CLI.Installed || !status.Adapter.Installed ||
		status.Auth.Status != AuthAuthenticated || status.Auth.AuthMethod != "assignment-runner" ||
		status.Network != nil || len(status.Actions) != 0 || status.ActiveAction != nil ||
		status.LastError != nil || len(status.Checks) != 1 || !status.Checks[0].Passed {
		t.Fatalf("status = %#v", status)
	}
	if status.CLI.BinaryPath != "" || status.Adapter.BinaryPath != "" || len(status.Adapter.Command) != 0 {
		t.Fatalf("status leaked runner command/path = %#v", status)
	}
	if !reflect.DeepEqual(probe.requests, []RunnerProviderProbeRequest{{
		AssignmentID: "assignment-1",
		Provider:     "codex",
	}}) {
		t.Fatalf("probe requests = %#v", probe.requests)
	}

	result, err := service.Probe(context.Background(), ProbeInput{Provider: "codex"})
	if err != nil {
		t.Fatalf("Probe() error = %v", err)
	}
	if result.Status != ProbeReady || result.BinaryPath != "" || len(result.Command) != 0 ||
		result.ReasonCode != ReasonFixedProviderRunnerReady {
		t.Fatalf("probe result = %#v", result)
	}
}

func TestFixedProviderStatusServiceFailsClosedWithoutRunnerProbe(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, time.July, 10, 12, 0, 0, 0, time.UTC)
	service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
		AssignmentID: "assignment-1",
		Providers:    []string{"codex"},
		Now:          func() time.Time { return now },
	})
	snapshot, err := service.List(context.Background(), ListInput{})
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	status := snapshot.Providers[0]
	if status.Availability.Status != AvailabilityUnknown ||
		status.Availability.ReasonCode != ReasonFixedProviderRunnerProbeUnavailable ||
		status.CLI.Installed || status.Adapter.Installed || status.Auth.Status != AuthUnknown ||
		status.LastError == nil || status.LastError.Code != ReasonFixedProviderRunnerProbeUnavailable ||
		len(status.Checks) != 1 || status.Checks[0].Passed {
		t.Fatalf("status = %#v", status)
	}
	probe, err := service.Probe(context.Background(), ProbeInput{Provider: "codex"})
	if err != nil {
		t.Fatalf("Probe() error = %v", err)
	}
	if probe.Status != ProbeSkipped || probe.ReasonCode != ReasonFixedProviderRunnerProbeUnavailable {
		t.Fatalf("Probe() = %#v", probe)
	}
}

func TestFixedProviderStatusServiceBoundsRunnerProbe(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name          string
		returnSuccess bool
	}{
		{name: "deadline error"},
		{name: "late success", returnSuccess: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			probe := &deadlineRunnerProviderProbe{
				finished:      make(chan struct{}),
				returnSuccess: test.returnSuccess,
			}
			service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
				AssignmentID: "assignment-1",
				Providers:    []string{"codex"},
				Probe:        probe,
				ProbeTimeout: 20 * time.Millisecond,
			})
			snapshot, err := service.List(context.Background(), ListInput{})
			if err != nil {
				t.Fatalf("List() error = %v", err)
			}
			status := snapshot.Providers[0]
			if status.Availability.Status != AvailabilityUnknown ||
				status.Availability.ReasonCode != ReasonFixedProviderRunnerProbeTimedOut ||
				status.LastError == nil ||
				status.LastError.Code != ReasonFixedProviderRunnerProbeTimedOut ||
				status.LastError.Message != "runner provider probe timed out" {
				t.Fatalf("status = %#v", status)
			}
			select {
			case <-probe.finished:
			case <-time.After(time.Second):
				t.Fatal("runner provider probe did not honor the bounded context")
			}
		})
	}
}

func TestFixedProviderStatusServiceFailsClosedWhenRunnerProbeFailsOrLies(t *testing.T) {
	t.Parallel()

	runnerErr := errors.New("runner /private/path unavailable")
	for _, test := range []struct {
		name       string
		probe      RunnerProviderProbe
		wantReason string
	}{
		{
			name:       "runner failure",
			probe:      &recordingRunnerProviderProbe{err: runnerErr},
			wantReason: ReasonFixedProviderRunnerProbeFailed,
		},
		{
			name: "inconsistent ready result",
			probe: &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
				AssignmentID: "assignment-1",
				Availability: AvailabilityReady,
				AuthStatus:   AuthUnknown,
				Provider:     "codex",
			}},
			wantReason: ReasonFixedProviderRunnerProbeInvalid,
		},
		{
			name: "mismatched result binding",
			probe: &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
				AssignmentID: "assignment-2",
				Provider:     "codex",
			}},
			wantReason: ReasonFixedProviderRunnerProbeInvalid,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
				AssignmentID: "assignment-1",
				Providers:    []string{"codex"},
				Probe:        test.probe,
			})
			snapshot, err := service.List(context.Background(), ListInput{})
			if err != nil {
				t.Fatalf("List() error = %v", err)
			}
			status := snapshot.Providers[0]
			if status.Availability.Status != AvailabilityUnknown ||
				status.Availability.ReasonCode != test.wantReason ||
				status.LastError == nil || status.LastError.Code != test.wantReason {
				t.Fatalf("status = %#v", status)
			}
			if status.LastError.Message == runnerErr.Error() {
				t.Fatalf("status leaked runner error = %#v", status.LastError)
			}
		})
	}
}

func TestFixedProviderStatusServiceProjectsNonReadyRunnerFacts(t *testing.T) {
	t.Parallel()

	service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
		AssignmentID: "assignment-1",
		Providers:    []string{"codex"},
		Probe: &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
			AssignmentID:     "assignment-1",
			AdapterInstalled: true,
			AuthStatus:       AuthRequired,
			Availability:     AvailabilityAuthRequired,
			CLIInstalled:     true,
			Provider:         "codex",
			ReasonCode:       "assignment_token_expired",
		}},
	})
	snapshot, err := service.List(context.Background(), ListInput{})
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	status := snapshot.Providers[0]
	if status.Availability.Status != AvailabilityAuthRequired ||
		status.Availability.ReasonCode != "assignment_token_expired" ||
		!status.CLI.Installed || !status.Adapter.Installed || status.Auth.Status != AuthRequired ||
		status.LastError == nil {
		t.Fatalf("status = %#v", status)
	}
	probe, err := service.Probe(context.Background(), ProbeInput{Provider: "codex"})
	if err != nil || probe.Status != ProbeFailed {
		t.Fatalf("Probe() = %#v, %v", probe, err)
	}
}

func TestFixedProviderStatusServiceFailsClosedForUnsafeRunnerReasonCode(t *testing.T) {
	t.Parallel()

	for _, test := range []struct {
		name       string
		reasonCode string
	}{
		{name: "diagnostic text", reasonCode: "token=/private/runner/path\nretry later"},
		{name: "oversized slug", reasonCode: strings.Repeat("a", fixedProviderRunnerReasonCodeMaxLength+1)},
		{name: "non ascii", reasonCode: "assignment_token_过期"},
		{name: "leading separator", reasonCode: "_assignment_token_expired"},
	} {
		t.Run(test.name, func(t *testing.T) {
			service := mustFixedProviderStatusService(t, FixedProviderStatusServiceConfig{
				AssignmentID: "assignment-1",
				Providers:    []string{"codex"},
				Probe: &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
					AssignmentID:     "assignment-1",
					AdapterInstalled: true,
					AuthStatus:       AuthAuthenticated,
					Availability:     AvailabilityReady,
					CLIInstalled:     true,
					Provider:         "codex",
					ReasonCode:       test.reasonCode,
				}},
			})

			snapshot, err := service.List(context.Background(), ListInput{})
			if err != nil {
				t.Fatalf("List() error = %v", err)
			}
			status := snapshot.Providers[0]
			if status.Availability.Status != AvailabilityUnknown ||
				status.Availability.ReasonCode != ReasonFixedProviderRunnerProbeInvalid ||
				status.CLI.Installed || status.Adapter.Installed ||
				status.Auth.Status != AuthUnknown ||
				status.LastError == nil ||
				status.LastError.Code != ReasonFixedProviderRunnerProbeInvalid ||
				strings.Contains(status.LastError.Message, test.reasonCode) {
				t.Fatalf("status = %#v", status)
			}

			probe, err := service.Probe(context.Background(), ProbeInput{Provider: "codex"})
			if err != nil {
				t.Fatalf("Probe() error = %v", err)
			}
			if probe.Status != ProbeSkipped ||
				probe.ReasonCode != ReasonFixedProviderRunnerProbeInvalid ||
				probe.LastError == nil ||
				probe.LastError.Code != ReasonFixedProviderRunnerProbeInvalid ||
				strings.Contains(probe.Message, test.reasonCode) {
				t.Fatalf("Probe() = %#v", probe)
			}
		})
	}
}

func TestNormalizeFixedProviderRunnerReasonCodeAcceptsBoundedSlug(t *testing.T) {
	t.Parallel()

	value := " assignment-token_expired "
	if got, ok := normalizeFixedProviderRunnerReasonCode(value); !ok || got != "assignment-token_expired" {
		t.Fatalf("normalizeFixedProviderRunnerReasonCode(%q) = (%q, %t)", value, got, ok)
	}
	boundary := strings.Repeat("a", fixedProviderRunnerReasonCodeMaxLength)
	if got, ok := normalizeFixedProviderRunnerReasonCode(boundary); !ok || got != boundary {
		t.Fatalf("normalizeFixedProviderRunnerReasonCode(boundary) = (%q, %t)", got, ok)
	}
}

func TestFixedProviderStatusServiceValidatesConfigurationProviderAndCancellation(t *testing.T) {
	t.Parallel()

	valid := FixedProviderStatusServiceConfig{
		AssignmentID: "assignment-1",
		Providers:    []string{"codex"},
	}
	for _, test := range []struct {
		name    string
		config  FixedProviderStatusServiceConfig
		wantErr error
	}{
		{name: "assignment", config: FixedProviderStatusServiceConfig{Providers: valid.Providers}, wantErr: ErrFixedProviderAssignmentRequired},
		{name: "providers", config: FixedProviderStatusServiceConfig{AssignmentID: valid.AssignmentID}, wantErr: ErrFixedProviderProvidersRequired},
		{name: "provider", config: FixedProviderStatusServiceConfig{AssignmentID: valid.AssignmentID, Providers: []string{"unknown"}}, wantErr: ErrFixedProviderProviderInvalid},
		{name: "probe timeout", config: FixedProviderStatusServiceConfig{AssignmentID: valid.AssignmentID, Providers: valid.Providers, ProbeTimeout: -1}, wantErr: ErrFixedProviderProbeTimeoutInvalid},
	} {
		t.Run(test.name, func(t *testing.T) {
			service, err := NewFixedProviderStatusService(test.config)
			if service != nil || !errors.Is(err, test.wantErr) {
				t.Fatalf("NewFixedProviderStatusService() = %T, %v; want nil, %v", service, err, test.wantErr)
			}
		})
	}

	service := mustFixedProviderStatusService(t, valid)
	if service.probeTimeout != defaultFixedProviderRunnerProbeTimeout {
		t.Fatalf("default probe timeout = %s, want %s", service.probeTimeout, defaultFixedProviderRunnerProbeTimeout)
	}
	if _, err := service.List(context.Background(), ListInput{Providers: []string{"opencode"}}); !errors.Is(err, ErrInvalidProvider) {
		t.Fatalf("List(unknown) error = %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := service.List(ctx, ListInput{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("List(canceled) error = %v", err)
	}
}

func mustFixedProviderStatusService(
	t testing.TB,
	config FixedProviderStatusServiceConfig,
) *FixedProviderStatusService {
	t.Helper()
	service, err := NewFixedProviderStatusService(config)
	if err != nil {
		t.Fatalf("NewFixedProviderStatusService() error = %v", err)
	}
	return service
}

type recordingRunnerProviderProbe struct {
	err      error
	requests []RunnerProviderProbeRequest
	result   RunnerProviderProbeResult
}

type deadlineRunnerProviderProbe struct {
	finished      chan struct{}
	returnSuccess bool
}

func (p *deadlineRunnerProviderProbe) ProbeProvider(
	ctx context.Context,
	_ RunnerProviderProbeRequest,
) (RunnerProviderProbeResult, error) {
	<-ctx.Done()
	close(p.finished)
	if p.returnSuccess {
		return RunnerProviderProbeResult{
			AssignmentID:     "assignment-1",
			AdapterInstalled: true,
			AuthStatus:       AuthAuthenticated,
			Availability:     AvailabilityReady,
			CLIInstalled:     true,
			Provider:         "codex",
		}, nil
	}
	return RunnerProviderProbeResult{}, ctx.Err()
}

func TestRunnerProviderProbeBindsPackageOwnedAdapter(t *testing.T) {
	t.Parallel()

	client := &recordingRunnerProviderProbe{result: RunnerProviderProbeResult{
		AssignmentID: "assignment-1",
		Provider:     "codex",
	}}
	probe, err := NewRunnerProviderProbe(client, " assignment-1 ")
	if err != nil {
		t.Fatalf("NewRunnerProviderProbe() error = %v", err)
	}
	binding, ok := RunnerProviderProbeRuntimeBinding(probe)
	if !ok || binding.AssignmentID != "assignment-1" {
		t.Fatalf("RunnerProviderProbeRuntimeBinding() = (%#v, %t)", binding, ok)
	}
	if _, ok := RunnerProviderProbeRuntimeBinding(client); ok {
		t.Fatal("arbitrary probe implementation acquired runner provenance")
	}
	if _, err := probe.ProbeProvider(context.Background(), RunnerProviderProbeRequest{
		AssignmentID: "assignment-2",
		Provider:     "codex",
	}); !errors.Is(err, ErrRunnerProviderProbeAssignmentMismatch) {
		t.Fatalf("ProbeProvider(mismatch) error = %v, want %v", err, ErrRunnerProviderProbeAssignmentMismatch)
	}
	if len(client.requests) != 0 {
		t.Fatalf("mismatched probe reached client: %#v", client.requests)
	}
	if _, err := probe.ProbeProvider(context.Background(), RunnerProviderProbeRequest{
		AssignmentID: "assignment-1",
		Provider:     " codex ",
	}); err != nil {
		t.Fatalf("ProbeProvider(valid) error = %v", err)
	}
	if !reflect.DeepEqual(client.requests, []RunnerProviderProbeRequest{{
		AssignmentID: "assignment-1",
		Provider:     "codex",
	}}) {
		t.Fatalf("probe requests = %#v", client.requests)
	}

	for _, result := range []RunnerProviderProbeResult{
		{AssignmentID: "assignment-2", Provider: "codex"},
		{AssignmentID: "assignment-1", Provider: "opencode"},
		{AssignmentID: " assignment-1 ", Provider: "codex"},
		{AssignmentID: "assignment-1", Provider: " codex "},
	} {
		client.result = result
		if _, err := probe.ProbeProvider(context.Background(), RunnerProviderProbeRequest{
			AssignmentID: "assignment-1",
			Provider:     "codex",
		}); !errors.Is(err, ErrRunnerProviderProbeResultMismatch) {
			t.Fatalf("ProbeProvider(mismatched result %#v) error = %v", result, err)
		}
	}

	var typedNil *recordingRunnerProviderProbe
	for _, invalidClient := range []RunnerProviderProbeClient{nil, typedNil} {
		if value, err := NewRunnerProviderProbe(invalidClient, "assignment-1"); value != nil || !errors.Is(err, ErrRunnerProviderProbeClientRequired) {
			t.Fatalf("NewRunnerProviderProbe(invalid) = (%#v, %v)", value, err)
		}
	}
}

func (*recordingRunnerProviderProbe) RunnerBackedProviderProbe() {}

func (p *recordingRunnerProviderProbe) ProbeProvider(
	_ context.Context,
	request RunnerProviderProbeRequest,
) (RunnerProviderProbeResult, error) {
	p.requests = append(p.requests, request)
	return p.result, p.err
}
