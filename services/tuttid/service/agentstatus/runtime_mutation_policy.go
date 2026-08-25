package agentstatus

import "errors"

// RuntimeMutationPolicy controls whether the service may install or repair
// provider runtimes. The zero value is intentionally equivalent to Local so
// existing local-desktop composition keeps its current setup experience.
type RuntimeMutationPolicy uint8

const (
	// RuntimeMutationPolicyUnspecified preserves the local runtime-mutation
	// behavior for existing Service zero values.
	RuntimeMutationPolicyUnspecified RuntimeMutationPolicy = iota
	// RuntimeMutationPolicyLocal allows the existing local install and repair
	// actions.
	RuntimeMutationPolicyLocal
	// RuntimeMutationPolicyImmutableImage requires provider runtimes to be
	// supplied by an immutable image and disables runtime install or repair.
	RuntimeMutationPolicyImmutableImage
)

// ErrRuntimeMutationDisabled reports that the configured runtime policy does
// not allow provider installation or repair.
var ErrRuntimeMutationDisabled = errors.New("agent provider runtime mutation is disabled")

func (policy RuntimeMutationPolicy) allowsRuntimeMutation() bool {
	switch policy {
	case RuntimeMutationPolicyUnspecified, RuntimeMutationPolicyLocal:
		return true
	default:
		// Unknown policy values fail closed rather than silently enabling an
		// install path in a restricted edition.
		return false
	}
}

func (s Service) runtimeMutationAllowed() bool {
	return s.RuntimeMutationPolicy.allowsRuntimeMutation()
}

func (s Service) projectProviderActions(actions []Action) []Action {
	if s.runtimeMutationAllowed() {
		return actions
	}
	projected := make([]Action, 0, len(actions))
	for _, action := range actions {
		if action.ID == ActionInstall {
			continue
		}
		projected = append(projected, action)
	}
	return projected
}

func (s Service) projectActiveAction(provider string) *ActiveAction {
	action := activeActionForProvider(provider)
	if action != nil && action.ID == ActionInstall && !s.runtimeMutationAllowed() {
		return nil
	}
	return action
}

func (s Service) runtimeInstallInFlight(provider string) bool {
	return s.runtimeMutationAllowed() && providerInstallInFlight(provider)
}
