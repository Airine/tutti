package agentstatus

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	managedruntime "github.com/tutti-os/tutti/services/tuttid/service/managedruntime"
)

func TestRuntimeMutationPolicySemantics(t *testing.T) {
	tests := []struct {
		name    string
		policy  RuntimeMutationPolicy
		allowed bool
	}{
		{name: "zero value preserves local behavior", allowed: true},
		{name: "explicit local", policy: RuntimeMutationPolicyLocal, allowed: true},
		{name: "immutable image", policy: RuntimeMutationPolicyImmutableImage, allowed: false},
		{name: "unknown values fail closed", policy: RuntimeMutationPolicy(255), allowed: false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := test.policy.allowsRuntimeMutation(); got != test.allowed {
				t.Fatalf("allowsRuntimeMutation() = %v, want %v", got, test.allowed)
			}
		})
	}
}

func TestLocalAndZeroRuntimeMutationPoliciesPreserveInstallAction(t *testing.T) {
	for _, test := range []struct {
		name   string
		policy RuntimeMutationPolicy
	}{
		{name: "zero value"},
		{name: "explicit local", policy: RuntimeMutationPolicyLocal},
	} {
		t.Run(test.name, func(t *testing.T) {
			service := testService(func(string) (string, error) {
				return "", errors.New("not found")
			}, map[string]bool{})
			service.RuntimeMutationPolicy = test.policy

			snapshot, err := service.List(context.Background(), ListInput{Providers: []string{"codex"}})
			if err != nil {
				t.Fatalf("List() error = %v", err)
			}
			status := onlyStatus(t, snapshot)
			if len(status.Actions) != 1 || status.Actions[0].ID != ActionInstall {
				t.Fatalf("Actions = %#v, want one install action", status.Actions)
			}
		})
	}
}

func TestImmutableImagePolicyProjectsNoInstallAction(t *testing.T) {
	tests := []struct {
		name             string
		newService       func() Service
		wantAvailability AvailabilityStatus
		wantActionIDs    []ActionID
	}{
		{
			name: "CLI not installed",
			newService: func() Service {
				return testService(func(string) (string, error) {
					return "", errors.New("not found")
				}, map[string]bool{})
			},
			wantAvailability: AvailabilityNotInstalled,
		},
		{
			name: "adapter not installed",
			newService: func() Service {
				service := testService(func(name string) (string, error) {
					if name == "codex" {
						return "/usr/local/bin/codex", nil
					}
					return "", errors.New("not found")
				}, map[string]bool{"/home/test/.codex/auth.json": true})
				service.Registry = Registry{Specs: []ProviderSpec{specWithSeparateAdapter()}}
				return service
			},
			wantAvailability: AvailabilityNotInstalled,
		},
		{
			name: "runtime ready and authenticated",
			newService: func() Service {
				return testService(func(name string) (string, error) {
					return "/usr/local/bin/" + name, nil
				}, map[string]bool{"/home/test/.codex/auth.json": true})
			},
			wantAvailability: AvailabilityReady,
			wantActionIDs:    []ActionID{ActionLogin},
		},
		{
			name: "runtime ready but authentication required",
			newService: func() Service {
				return testService(func(name string) (string, error) {
					return "/usr/local/bin/" + name, nil
				}, map[string]bool{})
			},
			wantAvailability: AvailabilityAuthRequired,
			wantActionIDs:    []ActionID{ActionLogin, ActionRefresh},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			service := test.newService()
			service.RuntimeMutationPolicy = RuntimeMutationPolicyImmutableImage

			snapshot, err := service.List(context.Background(), ListInput{Providers: []string{"codex"}})
			if err != nil {
				t.Fatalf("List() error = %v", err)
			}
			status := onlyStatus(t, snapshot)
			if status.Availability.Status != test.wantAvailability {
				t.Fatalf("Availability.Status = %q, want %q", status.Availability.Status, test.wantAvailability)
			}
			assertActionIDs(t, status.Actions, test.wantActionIDs)
		})
	}
}

func TestImmutableImagePolicyRejectsInstallBeforeAnySideEffect(t *testing.T) {
	resetCtx := withActiveActionToken(context.Background(), nextActiveActionToken())
	claimActiveAction(resetCtx, "codex", ActiveAction{})
	clearActiveAction(resetCtx, "codex")

	var sideEffects atomic.Int64
	recordSideEffect := func() {
		sideEffects.Add(1)
	}
	service := Service{
		RuntimeMutationPolicy: RuntimeMutationPolicyImmutableImage,
		Environ: func() []string {
			recordSideEffect()
			return nil
		},
		FileExists: func(string) bool {
			recordSideEffect()
			return false
		},
		HomeDir: func() (string, error) {
			recordSideEffect()
			return "", errors.New("unexpected home lookup")
		},
		HTTPClient: &http.Client{Transport: networkRoundTripFunc(func(*http.Request) (*http.Response, error) {
			recordSideEffect()
			return &http.Response{StatusCode: http.StatusNoContent, Body: http.NoBody}, nil
		})},
		ResolveProxy: func(*http.Request) (*url.URL, error) {
			recordSideEffect()
			return nil, nil
		},
		LookPath: func(string) (string, error) {
			recordSideEffect()
			return "", errors.New("unexpected path lookup")
		},
		InstallCommand: func(context.Context, InstallCommandInput) (InstallCommandResult, error) {
			recordSideEffect()
			return InstallCommandResult{}, errors.New("unexpected install")
		},
		RunAuthStatusCommand: func(context.Context, ProviderSpec, string) (AuthInfo, bool) {
			recordSideEffect()
			return AuthInfo{}, false
		},
		IsExecutableFile: func(string) bool {
			recordSideEffect()
			return false
		},
		Now: func() time.Time {
			recordSideEffect()
			return time.Time{}
		},
		ManagedRuntime: recordingManagedRuntimeResolver{record: recordSideEffect},
	}

	for _, provider := range []string{"codex", "not-a-provider"} {
		result, err := service.RunAction(context.Background(), RunActionInput{
			Provider: provider,
			ActionID: ActionInstall,
		})
		if !errors.Is(err, ErrRuntimeMutationDisabled) {
			t.Fatalf("RunAction(%q) error = %v, want ErrRuntimeMutationDisabled", provider, err)
		}
		if !reflect.DeepEqual(result, RunActionResult{}) {
			t.Fatalf("RunAction(%q) result = %#v, want zero result", provider, result)
		}
	}
	if got := sideEffects.Load(); got != 0 {
		t.Fatalf("RunAction() side effects = %d, want 0", got)
	}
	if action := activeActionForProvider("codex"); action != nil {
		t.Fatalf("ActiveAction = %#v, want nil", action)
	}
}

func TestImmutableImagePolicyIgnoresRunningInstallAction(t *testing.T) {
	const provider = "codex"
	installCtx := withActiveActionToken(context.Background(), nextActiveActionToken())
	claimActiveAction(installCtx, provider, ActiveAction{
		ID:     ActionInstall,
		Status: "running",
		Step:   "adapter",
	})
	t.Cleanup(func() { clearActiveAction(installCtx, provider) })

	var networkCalls atomic.Int64
	service := testService(func(string) (string, error) {
		return "", errors.New("not found")
	}, map[string]bool{})
	service.RuntimeMutationPolicy = RuntimeMutationPolicyImmutableImage
	service.HTTPClient = &http.Client{Transport: networkRoundTripFunc(func(*http.Request) (*http.Response, error) {
		networkCalls.Add(1)
		return &http.Response{StatusCode: http.StatusNoContent, Body: http.NoBody}, nil
	})}
	service.ResolveProxy = func(*http.Request) (*url.URL, error) { return nil, nil }

	snapshot, err := service.List(context.Background(), ListInput{
		Providers:      []string{provider},
		IncludeNetwork: true,
	})
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	status := onlyStatus(t, snapshot)
	if status.ActiveAction != nil {
		t.Fatalf("ActiveAction = %#v, want immutable projection to ignore install", status.ActiveAction)
	}
	assertActionIDs(t, status.Actions, nil)
	if calls := networkCalls.Load(); status.Network == nil || calls == 0 {
		t.Fatalf("Network = %#v, calls = %d; want install action not to suppress immutable status probing", status.Network, calls)
	}
	if action := activeActionForProvider(provider); action == nil || action.ID != ActionInstall {
		t.Fatalf("global ActiveAction = %#v, want policy projection not to mutate shared action", action)
	}
}

type recordingManagedRuntimeResolver struct {
	record func()
}

func (r recordingManagedRuntimeResolver) Resolve(context.Context) (managedruntime.ResolvedRuntime, error) {
	r.record()
	return managedruntime.ResolvedRuntime{}, errors.New("unexpected managed runtime resolve")
}

func assertActionIDs(t *testing.T, actions []Action, want []ActionID) {
	t.Helper()
	got := make([]ActionID, 0, len(actions))
	for _, action := range actions {
		got = append(got, action.ID)
	}
	if len(got) != len(want) {
		t.Fatalf("action IDs = %#v, want %#v; actions=%#v", got, want, actions)
	}
	for index := range got {
		if got[index] != want[index] {
			t.Fatalf("action IDs = %#v, want %#v; actions=%#v", got, want, actions)
		}
	}
}
