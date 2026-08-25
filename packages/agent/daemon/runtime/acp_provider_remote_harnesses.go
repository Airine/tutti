package agentruntime

// ACP configurations for harnesses that are installed in the enterprise
// assignment image. Keeping these declarative means the same controller works
// in Local mode when the corresponding CLI is installed, while the remote
// runner supplies the command resolver and short-lived LLM credentials.

func newPiAdapterWithHostMetadataAndCommandResolver(transport ProcessTransport, host HostMetadata, resolver ProviderCommandResolver) *standardACPAdapter {
	adapter := newRemoteHarnessACPAdapter(transport, host, resolver, standardACPConfig{
		provider: ProviderPi, adapterName: "pi-acp", command: []string{"pi-acp"},
		defaultTitle: "Pi", defaultTitleAliases: []string{"Pi", ProviderPi},
		authRequiredMessage: "Pi requires authentication in the assignment runtime; configure its provider through the enterprise LLM gateway.",
	})
	// pi-acp exposes session/set_mode as a thinking-level selector (off through
	// xhigh), not as a permission channel. Tutti's permission tiers therefore
	// must not be forwarded as mode ids such as "auto".
	adapter.config.permissionModeID = func(string) string { return "" }
	return adapter
}

func newPenguinAdapterWithHostMetadataAndCommandResolver(transport ProcessTransport, host HostMetadata, resolver ProviderCommandResolver) *standardACPAdapter {
	return newRemoteHarnessACPAdapter(transport, host, resolver, standardACPConfig{
		provider: ProviderPenguin, adapterName: "penguin-acp", command: []string{"penguin-acp"},
		defaultTitle: "Penguin", defaultTitleAliases: []string{"Penguin", ProviderPenguin},
		authRequiredMessage: "Penguin requires authentication in the assignment runtime; configure its provider through the enterprise LLM gateway.",
	})
}

func newKimiCodeAdapterWithHostMetadataAndCommandResolver(transport ProcessTransport, host HostMetadata, resolver ProviderCommandResolver) *standardACPAdapter {
	return newRemoteHarnessACPAdapter(transport, host, resolver, standardACPConfig{
		provider: ProviderKimiCode, adapterName: "kimi-code-acp", command: []string{"kimi", "acp"},
		defaultTitle: "Kimi Code", defaultTitleAliases: []string{"Kimi Code", "Kimi", ProviderKimiCode},
		authRequiredMessage: "Kimi Code requires authentication in the assignment runtime; configure its provider through the enterprise LLM gateway.",
	})
}

func newRemoteHarnessACPAdapter(transport ProcessTransport, host HostMetadata, resolver ProviderCommandResolver, config standardACPConfig) *standardACPAdapter {
	config.permissionModeID = func(mode string) string {
		switch mode {
		case "read-only", "auto", "full-access":
			return mode
		default:
			return ""
		}
	}
	config.initializeParams = func() map[string]any { return defaultACPInitializeParams(host) }
	config.env = func(session Session) []string { return standardACPEnv(session, host) }
	config.commandResolver = resolver
	return &standardACPAdapter{config: config, transport: transport, host: host, sessions: make(map[string]*standardACPSession)}
}
