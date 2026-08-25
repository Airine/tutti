package agentruntime

// hostRuntimeDiscoveryAdapter lets the controller turn off Local-only host
// inspection for resolver-required runtimes. In that mode provider processes
// and their runtime metadata must come entirely from the injected assignment
// resolver and session environment, never from the daemon host's PATH, HOME,
// or provider configuration files.
type hostRuntimeDiscoveryAdapter interface {
	setHostRuntimeDiscoveryAllowed(bool)
}

func setHostRuntimeDiscoveryAllowed(adapters []Adapter, allowed bool) {
	for _, adapter := range adapters {
		if configurable, ok := adapter.(hostRuntimeDiscoveryAdapter); ok {
			configurable.setHostRuntimeDiscoveryAllowed(allowed)
		}
	}
}
