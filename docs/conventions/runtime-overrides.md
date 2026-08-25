# Runtime Overrides

This document indexes supported runtime override environment variables for local state, transport, logging, diagnostics, and tests.

Use the owner documents linked below for detailed behavior. This file exists to make the supported override surface easy to scan before adding another `TUTTI_*` or `TUTTID_*` variable.

## Rules

- prefer repository-owned generated defaults when no override is required
- prefer shared root overrides such as `TUTTI_STATE_DIR` or `TUTTI_LOG_DIR` before adding per-file variables
- treat override variables as development, packaging, test, and diagnostics controls, not primary product settings
- document a new supported override here and in the narrow owner document in the same change

## Local State And Runtime Paths

| Variable                    | Owner document                                                                                             | Purpose                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `TUTTI_ENV`                 | [Local State Storage](./local-state-storage.md)                                                            | Selects production or development default state roots.                                |
| `TUTTI_STATE_DIR`           | [Local State Storage](./local-state-storage.md)                                                            | Overrides the shared local state root.                                                |
| `TUTTI_LOG_DIR`             | [Local State Storage](./local-state-storage.md), [Logging](./logging.md)                                   | Overrides the shared log directory under the state model.                             |
| `TUTTID_DB_PATH`            | [Local State Storage](./local-state-storage.md)                                                            | Overrides the daemon SQLite database path for narrow operational needs.               |
| `TUTTID_RUN_DIR`            | [Local State Storage](./local-state-storage.md)                                                            | Overrides the daemon runtime directory for files such as listener info and pid files. |
| `TUTTID_PID_PATH`           | [Local State Storage](./local-state-storage.md)                                                            | Overrides the daemon pid file path.                                                   |
| `TUTTID_LISTENER_INFO_PATH` | [Local State Storage](./local-state-storage.md), [Desktop Transport](../architecture/desktop-transport.md) | Overrides the listener-info file path used by managed desktop-to-daemon transport.    |
| `CODEX_HOME`                | [Local State Storage](./local-state-storage.md)                                                            | Injected per Codex agent run by tuttid; points at the run-scoped `codex-home`.        |
| `TUTTI_AGENT_HOME`          | [Local State Storage](./local-state-storage.md)                                                            | Injected per Tutti Agent run by tuttid; points at the run-scoped `tutti-agent-home`.  |

## Workspace App Catalog

| Variable                 | Owner document                                      | Purpose                                                                                                              |
| ------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `TUTTI_APP_CATALOG_FILE` | [Workspace App Catalog](./workspace-app-catalog.md) | Loads remote built-in app catalog entries from a local JSON file for mocks.                                          |
| `TUTTI_APP_CATALOG_URL`  | [Workspace App Catalog](./workspace-app-catalog.md) | Overrides the default remote built-in app catalog URL. Set to an empty string to disable the default remote catalog. |

## Workspace App Runtime

| Variable                       | Owner document                                      | Purpose                                                                                           |
| ------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `TUTTI_APP_RUNTIME_CATALOG`    | [Workspace App Runtime](./workspace-app-runtime.md) | Overrides the default HTTP(S) runtime catalog for first-use runtime downloads. Empty disables it. |
| `TUTTI_APP_RUNTIME_CACHE_ROOT` | [Workspace App Runtime](./workspace-app-runtime.md) | Overrides the daemon-owned managed runtime cache root.                                            |
| `TUTTI_APP_RUNTIME_ROOT`       | [Workspace App Runtime](./workspace-app-runtime.md) | Points tuttid at one exact prepared runtime root, mainly for tests and local debugging.           |
| `TUTTI_APP_PYTHON`             | [Workspace App Runtime](./workspace-app-runtime.md) | Injected by tuttid into workspace app processes; app packages should use it to launch Python.     |
| `TUTTI_APP_NODE`               | [Workspace App Runtime](./workspace-app-runtime.md) | Injected by tuttid into workspace app processes; app packages should use it to launch Node.js.    |
| `TUTTI_APP_NPM`                | [Workspace App Runtime](./workspace-app-runtime.md) | Injected by tuttid into workspace app processes; prepare scripts should use it for npm work.      |

## Desktop Transport

| Variable                    | Owner document                                                                                             | Purpose                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `TUTTID_ACCESS_TOKEN`       | [Desktop Transport](../architecture/desktop-transport.md)                                                  | Supplies the desktop-issued bearer token required by tuttid. |
| `TUTTID_ADDR`               | [Desktop Transport](../architecture/desktop-transport.md)                                                  | Overrides the TCP listener or client address.                |
| `TUTTID_LISTENER_INFO_PATH` | [Desktop Transport](../architecture/desktop-transport.md), [Local State Storage](./local-state-storage.md) | Overrides the daemon listener-info file path.                |

### Enterprise Remote And Fixed-Assignment Composition

Enterprise remote bootstrap and fixed-assignment daemon policy are not
environment-variable overrides:

- `RemoteBackendConfig` comes from authenticated or signed enterprise
  bootstrap and is verified before window creation. `TUTTID_ADDR`,
  `TUTTID_ACCESS_TOKEN`, `TUTTI_ACCOUNT_BASE_URL`, and other Local overrides
  must not select remote mode or replace its Gateway, assignment, capability,
  minimum-version, or watermark values.
- Electron main passes normalized window policy to the shared preload with the
  internal arguments `--tutti-runtime-mode=remote`,
  `--tutti-remote-capabilities=<typed-list>`, and
  `--tutti-remote-watermark=<encoded-text>`. These are main-to-preload
  projection details, not supported user configuration or authorization. They
  contain no bearer token, are accepted exactly once, and the Gateway remains
  authoritative. Packaged and Remote main startup rejects user-supplied copies
  together with high-risk Electron/Chromium/Node switches and environment
  inputs before Electron readiness.
- Remote desktop logging is discard-only and renderer analytics is disabled;
  `TUTTI_DESKTOP_LOG_*` and `TUTTI_ANALYTICS_*` overrides must not turn Local
  file logging or `/v1/track` reporting back on for an enterprise assignment.
- fixed-assignment `tuttid` receives assignment ID/name, physical and logical
  workspace roots, assignment-bound Agent transport, terminal/Git execution
  backends, provider runtime manifest, runner-backed provider model-discovery
  client, and runner-backed provider readiness probe through trusted
  composition inputs. There is no public environment variable or CLI switch
  that creates a fixed assignment. The Git runner client must return the exact
  canonical assignment ID and cwd in every branch, diff, patch-support, and
  patch-application result envelope; values are compared without normalization
  and a mismatch is discarded before its payload is read.
- the fixed provider manifest is authoritative for commands, explicit
  environment, model membership/default/metadata, and composer capabilities.
  Local host probes, provider config files, runtime installation, and Local
  provider diagnostic overrides must not mutate that projection. The effective
  fixed-assignment model list is a 30-second cached intersection with model IDs
  discovered through the assignment runner; extra IDs, cross-assignment or
  mismatched-provider results, oversized/malformed IDs, and a missing manifest
  default fail closed. The discovery contract carries no command, environment,
  credential, or raw diagnostics. Manifest membership is never readiness;
  absent, failed, cross-assignment/provider, or inconsistent runner probe
  results remain unavailable. The result must echo the exact assignment and
  canonical provider before readiness facts are accepted. Each readiness call
  has a three-second service-owned deadline by default; this is a trusted
  composition setting rather than an environment override, and the private
  runner client must honor context cancellation directly.
  Runner-provided readiness reason codes are limited to a 64-byte lowercase
  ASCII slug; diagnostic text, paths, control characters, and oversized values
  fail closed to a package-owned invalid-probe reason.
- resolver-required built-in adapters do not merge the daemon host environment,
  scan `HOME`, read Claude/Codex provider config, or run a host CLI version
  probe. `TUTTI_CLAUDE_CODE_RUNTIME` cannot select the SDK path,
  `TUTTI_ACP_TOOL_DEBUG` cannot enable raw tool diagnostics, and the Codex
  host-temp startup trace is disabled. Session environment entries named
  `TUTTI_CLAUDE_SYSTEM_PROMPT_FILE` or `TUTTI_CLAUDE_PLUGIN_DIR` are rejected
  before host file access. The injected resolver remains a trusted composition
  dependency and must preserve the same rule.

The private signed assignment image has one explicit composition opt-in,
`TUTTI_ENTERPRISE_SANDBOX=1`. When enabled, the image must inject
`TUTTI_RUNNER_URL` (HTTPS only), `TUTTI_RUNNER_TOKEN`,
`TUTTI_ASSIGNMENT_PHYSICAL_ROOT`, and the bounded
`TUTTI_ASSIGNMENT_PROVIDER_MANIFEST` JSON. It also requires absolute bounded
PEM files through `TUTTI_RUNNER_CA_FILE`,
`TUTTI_RUNNER_CLIENT_CERT_FILE`, and `TUTTI_RUNNER_CLIENT_KEY_FILE`; the
client enforces TLS 1.3, disables proxy inheritance and redirects, and
presents the assignment service identity on every runner request. A direct
regular file is accepted; a Kubernetes projected-Secret symlink is accepted
only when its canonical target remains under the configured mount directory.
These values are private control-plane inputs, not customer-selectable Local
overrides; the public binary remains Local when the opt-in is absent. Runner
tokens are held only in the tuttid process memory and are never projected to
Electron or the renderer.

The repository's Kubernetes Remote-client reference overlay also has
runner-owned **deployment inputs**. They are not accepted as desktop or user
overrides and must be supplied by the manifest/Secret wiring only:

| Variable                                                       | Purpose                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `WORKSPACE_HOST_PATH`                                          | Runner-owned physical workspace mount used by the reference child container; it is validated as an absolute, non-escaping path. |
| `TUTTI_AGENT_RUNTIME_IMAGE`                                    | Runner-selected Agent runtime image; the fixed overlay policy, not the client, selects the Codex image.                         |
| `LLM_PROXY_URL`                                                | Internal assignment LLM proxy URL used only for server-side token exchange and provider traffic.                                |
| `LLM_TOKEN_EXCHANGE_TOKEN`                                     | Runner-to-LLM-proxy service credential; it never leaves the runner process.                                                     |
| `MTLS_PORT`, `MTLS_CA_FILE`, `MTLS_CERT_FILE`, `MTLS_KEY_FILE` | Runner mTLS listener and projected certificate material; TLS 1.3 and client authentication are mandatory when configured.       |
| `PREVIEW_RUNNER_URL`, `PREVIEW_RUNNER_TOKEN`                    | Gateway-to-runner preview dispatch endpoint and Secret-backed internal token; the desktop cannot set either value.              |
| `PREVIEW_TARGET_HOST`                                          | Runner-owned fixed workspace-network target host for the reference overlay. The requested port is appended only after assignment/port validation; the desktop cannot set the host. |
| `PREVIEW_TARGET_MODE=assignment-containers`                    | Production-shaped runner mode that resolves the single assignment workspace container's private Docker IP at request time; ambiguous or missing containers fail closed. |
| `PREVIEW_TICKET_SECRET`, `PREVIEW_TICKET_TTL_MS`               | Gateway-only signing secret and bounded lifetime for assignment/port preview tickets; production values come from Vault.        |
| `MINIMUM_CLIENT_VERSION`                                       | Gateway-owned semantic-version floor projected by authenticated reference bootstrap; it is not a desktop override.              |
| `ASSIGNMENT_OIDC_SUBJECT`                                      | Reference Gateway assignment binding used by the single-user fixture; production reads this policy from the control plane.      |

The reference images reject partial mTLS or LLM configuration. Production
control-plane policy must replace these fixture inputs with Secret/Vault
projections and an immutable signed image reference. The runner also rejects
client-selected `OPENAI_BASE_URL` and app-server provider arguments; it derives
the assignment-scoped provider URL and injects the fixed provider configuration
at process start.

Keep Local override behavior unchanged. Do not reuse a convenient Local
`TUTTI_*` variable as a hidden enterprise control-plane input.

### Enterprise Remote Client Composition Fixture

These variables belong only to the repository test runner documented in
[Scripts](../../tools/scripts/README.md). They must not select Remote mode or
act as enterprise product configuration in a release build.

| Variable                                                | Purpose                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT_SMOKE`            | Build-time flag that selects the isolated test-only Electron main and `.tmp` output. |
| `TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_TIMEOUT_MS`       | Bounds the Electron fixture run; the runner enforces cleanup headroom.               |
| `TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_BUILD_TIMEOUT_MS` | Independently bounds the full renderer/main/preload build.                           |
| `TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_ROOT`             | Runner-owned absolute root for isolated HOME, Electron, and state data.              |
| `TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_EVIDENCE`         | Runner-owned absolute path for the schema-checked summary.                           |
| `TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_MAIN_TIMEOUT_MS`  | Internal child deadline set by the runner below its outer process deadline.          |

The production-shaped Enterprise package seam uses additional **build-time
only** controls. The package script owns the boolean flag; callers provide the
private product module path and release-policy pins. None is a packaged runtime
override, and the injected module is bundled into `app.asar`, so it must not
contain secrets or long-lived credentials.

| Variable                                 | Purpose                                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT`   | Internal package-script flag selecting the fixed public Enterprise product main plus its workspace and isolated preview Remote preloads. |
| `TUTTI_ENTERPRISE_PRODUCT_MODULE`        | Platform-absolute regular TS/JS build input exporting the synchronous private Enterprise composition factory.                            |
| `TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256` | Optional lowercase entry-module digest pin; mandatory for the public signed-mac command and checked by Vite.                             |
| `TUTTI_ENTERPRISE_MAC_TEAM_ID`           | Required ten-character TeamIdentifier for the signed-mac command; every generated app bundle is revalidated.                             |

### Desktop Packaging And Package Smoke

These are repository build/test controls, not packaged application settings.
The package script owns the sidecar target values; callers must not use them to
mix host and target runtime resources.

| Variable                                 | Owner document                          | Purpose                                                              |
| ---------------------------------------- | --------------------------------------- | -------------------------------------------------------------------- |
| `TUTTI_DESKTOP_BUILD_VERSION`            | [Desktop Release](./desktop-release.md) | Overrides generated package version metadata for a controlled build. |
| `TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS`     | [Desktop Release](./desktop-release.md) | Internal package target OS for native Claude SDK vendoring.          |
| `TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS`   | [Desktop Release](./desktop-release.md) | Internal comma-separated target CPUs for Claude SDK vendoring.       |
| `TUTTI_LINUX_PACKAGE_SMOKE_TIMEOUT_MS`   | [Desktop Release](./desktop-release.md) | Bounds packaged Linux Local startup evidence collection.             |
| `TUTTI_WINDOWS_PACKAGE_SMOKE_TIMEOUT_MS` | [Desktop Release](./desktop-release.md) | Bounds packaged Windows Local startup evidence collection.           |

## Account Remote Services

| Variable                  | Owner document                                                                 | Purpose                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `TUTTI_ACCOUNT_BASE_URL`  | [AgentGUI Tutti Account Menu](../architecture/agent-gui-tutti-account-menu.md) | Overrides the daemon account auth/user-info API base URL.                                         |
| `TUTTI_AUTH_LOGIN_URL`    | [AgentGUI Tutti Account Menu](../architecture/agent-gui-tutti-account-menu.md) | Overrides the desktop account login URL used by the auth bridge.                                  |
| `TUTTI_COMMERCE_BASE_URL` | [AgentGUI Tutti Account Menu](../architecture/agent-gui-tutti-account-menu.md) | Overrides the Tutti commerce gateway base URL for session-cookie membership and credits fetches.  |
| `TUTTI_WEB_BASE_URL`      | [AgentGUI Tutti Account Menu](../architecture/agent-gui-tutti-account-menu.md) | Overrides the Tutti web origin used by tuttid when returning account profile links to desktop UI. |

## Analytics

| Variable                         | Owner document                                                                                                   | Purpose                                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `TUTTI_APP_VERSION`              | [Analytics Tracking](../architecture/analytics-tracking.md), [Workspace App Catalog](./workspace-app-catalog.md) | Supplies the shared desktop app version used for analytics and workspace-app compatibility selection. |
| `TUTTI_ANALYTICS_DISABLED`       | [Analytics Tracking](../architecture/analytics-tracking.md)                                                      | Disables DataFinder reporting and constructs `NoopReporter`.                                          |
| `TUTTI_ANALYTICS_APP_ID`         | [Analytics Tracking](../architecture/analytics-tracking.md)                                                      | Overrides the DataFinder app id for development or test backends.                                     |
| `TUTTI_ANALYTICS_APP_KEY`        | [Analytics Tracking](../architecture/analytics-tracking.md)                                                      | Overrides the DataFinder app key for development or test backends.                                    |
| `TUTTI_ANALYTICS_CHANNEL_DOMAIN` | [Analytics Tracking](../architecture/analytics-tracking.md)                                                      | Overrides the DataFinder reporting endpoint.                                                          |
| `TUTTI_ANALYTICS_APP_VERSION`    | [Analytics Tracking](../architecture/analytics-tracking.md)                                                      | Compatibility override for the analytics app version common param.                                    |

## Logging And Diagnostics

| Variable                   | Owner document                                                           | Purpose                                                               |
| -------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `TUTTI_LOG_DIR`            | [Logging](./logging.md), [Local State Storage](./local-state-storage.md) | Overrides the shared log directory.                                   |
| `TUTTI_LOG_MAX_SIZE_MB`    | [Logging](./logging.md)                                                  | Overrides per-file rotation size budget.                              |
| `TUTTI_LOG_MAX_BACKUPS`    | [Logging](./logging.md)                                                  | Overrides rotated file count budget.                                  |
| `TUTTI_LOG_MAX_AGE_DAYS`   | [Logging](./logging.md)                                                  | Overrides rotated file age budget.                                    |
| `TUTTI_LOG_MAX_TOTAL_MB`   | [Logging](./logging.md)                                                  | Overrides managed log directory total size budget.                    |
| `TUTTID_LOG_PATH`          | [Logging](./logging.md)                                                  | Overrides the daemon log file path.                                   |
| `TUTTID_LOG_OUTPUT`        | [Logging](./logging.md)                                                  | Selects daemon log output mode.                                       |
| `TUTTID_LOG_LEVEL`         | [Logging](./logging.md)                                                  | Selects daemon log level.                                             |
| `TUTTI_DESKTOP_LOG_PATH`   | [Logging](./logging.md)                                                  | Overrides the desktop main-process log file path.                     |
| `TUTTI_DESKTOP_LOG_OUTPUT` | [Logging](./logging.md)                                                  | Selects desktop main-process log output mode.                         |
| `TUTTI_DESKTOP_LOG_LEVEL`  | [Logging](./logging.md)                                                  | Selects desktop main-process log level.                               |
| `TUTTID_FORWARD_STDIO`     | [Logging](./logging.md)                                                  | Requests desktop forwarding of managed daemon stdout for diagnostics. |
| `TUTTI_SESSION_ID`         | [Logging](./logging.md)                                                  | Correlates desktop and daemon logs for one local run.                 |

## Agent Runtime Diagnostics

| Variable                               | Owner document                                  | Purpose                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `TUTTI_AGENT_CONTEXT_CONFIG`           | [Local State Storage](./local-state-storage.md) | Overrides the migrated agent context config path for tests and diagnostics.                                                               |
| `TUTTI_AGENT_CWD`                      | This document                                   | Mirrors the prepared agent runtime working directory for diagnostics.                                                                     |
| `TUTTI_AGENT_SESSION_ID`               | This document                                   | Identifies the caller agent session for CLI invoke context and agent runtime logs.                                                        |
| `TUTTI_AGENT_ROUTING`                  | This document                                   | Marks provider subprocesses launched through the migrated agent routing path.                                                             |
| `TUTTI_ACP_TOOL_DEBUG`                 | This document                                   | Enables verbose Local ACP tool-call normalization diagnostics; resolver-required mode ignores it.                                         |
| `TUTTI_CLAUDE_CODE_RUNTIME`            | This document                                   | Selects the Local Claude Code runtime adapter. Default is `sdk`; `acp` selects the legacy ACP adapter. Resolver-required mode forces ACP. |
| `TUTTI_CLAUDE_PLUGIN_DIR`              | This document                                   | Supplies a Local Claude plugin directory; resolver-required mode rejects this path input.                                                 |
| `TUTTI_CLAUDE_SYSTEM_PROMPT_FILE`      | This document                                   | Supplies a Local Claude system-prompt append file; resolver-required mode rejects this path input.                                        |
| `TUTTI_CLAUDE_SDK_SIDECAR_COMMAND`     | This document                                   | Overrides the command used by tuttid to launch the experimental Claude SDK sidecar.                                                       |
| `TUTTI_CLAUDE_SDK_SIDECAR_ENTRY_PATH`  | This document                                   | Internal packaged-desktop handoff pointing tuttid at the vendored Claude SDK sidecar entry.                                               |
| `TUTTI_CLAUDE_SDK_SIDECAR_TEST_DRIVER` | This document                                   | Enables the deterministic Claude SDK sidecar test driver instead of the real SDK query loop.                                              |
| `TUTTI_MOCK_AGENT_UNBOUND`             | This document                                   | Forces Codex unbound and Claude Code auth-required for onboarding diagnostics.                                                            |
| `TUTTI_WORKSPACE_ID`                   | This document                                   | Supplies a workspace id to migrated agent context readers when no input id is provided.                                                   |

Claude Code provider availability follows `TUTTI_CLAUDE_CODE_RUNTIME`: the
default `sdk` runtime checks the `claude` CLI plus the Claude SDK sidecar entry
and Node runtime, while `acp` keeps using the legacy `claude-acp` package from
the ACP External Agent Registry.

OpenCode provider availability checks the `opencode` CLI directly and launches
sessions through the official `opencode acp` command. Do not add model,
agent, or auto-mode CLI flags to that ACP command. Session model selection must
be passed through OpenCode config; Tutti injects `OPENCODE_CONFIG_CONTENT` with
`{"model":"provider/model"}` when a session model override is present. The
custom-provider environment allowlist for OpenCode includes `OPENCODE_CONFIG`,
`OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG_CONTENT`, and `OPENCODE_PERMISSION`
so operator-supplied OpenCode config stays explicit and provider-owned.
OpenCode composer model options come from `opencode models` and are cached by
the daemon model catalog. The provider auth/config watcher invalidates that
cache when OpenCode's auth marker (`~/.local/share/opencode/auth.json`) or
configured OpenCode config files change, so local model-list updates refresh
through the same `agent.model.catalog.invalidated` event path used by Codex and
Claude Code. OpenCode composer skill options are discovered with slash triggers
from native `.opencode/skills/*/SKILL.md`, Claude-compatible `.claude/skills`,
agent-compatible `.agents/skills`, global `~/.config/opencode/skills`,
`~/.claude/skills`, `~/.agents/skills`, and the `OPENCODE_CONFIG_DIR` skills
directory. Prompt image capability for those options is resolved by the
daemon model capability service: Models.dev is fetched first as the public
model source of truth and cached in memory, then provider-specific rules fill
gaps for private composer models such as Cursor's `composer-*` ids. Speed
derived model ids such as `openai/gpt-5.5-fast` keep the exact Models.dev id
authoritative when it exists, then try the base id (`openai/gpt-5.5`) so
orthogonal speed tiers do not hide base model image support. OpenCode also
advertises the provider-level `imageInput` composer capability; AgentGUI enables
image paste only when both that provider capability and the selected model's
`supportsImageInput` are true. Unknown model image capability remains
unsupported in AgentGUI.

## Desktop Renderer Diagnostics

| Variable                               | Owner document                                        | Purpose                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `ELECTRON_RENDERER_URL`                | [Desktop Windows](../architecture/desktop-windows.md) | Supplies the explicit renderer dev-server URL only to the default unpackaged Local composition; packaged and all Remote builds ignore it.    |
| `TUTTI_ENABLE_PERF_MONITOR`            | This document                                         | Enables the development-only ReactRenderTracker injection in the desktop renderer dev server.                                                |
| `TUTTI_ELECTRON_JS_FLAGS`              | [Troubleshooting](./troubleshooting.md)               | Appends Electron `js-flags` only in the default unpackaged Local composition; packaged, injected-runtime, and Remote startup reject it.      |
| `TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT` | [Troubleshooting](./troubleshooting.md)               | Appends Electron `remote-debugging-port` only in the default unpackaged Local composition; packaged, injected-runtime, and Remote reject it. |

## Browser MCP

| Variable                       | Owner document                          | Purpose                                                                                                            |
| ------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `TUTTI_BROWSER_MCP_COMMAND`    | [Troubleshooting](./troubleshooting.md) | Overrides the command used by tuttid to launch `chrome-devtools-mcp`.                                              |
| `TUTTI_BROWSER_MCP_ARGS`       | [Troubleshooting](./troubleshooting.md) | Overrides the full argument list for `chrome-devtools-mcp`; desktop browser-mode preferences are ignored when set. |
| `TUTTI_BROWSER_MCP_ENTRY_PATH` | [Troubleshooting](./troubleshooting.md) | Internal packaged-desktop handoff pointing tuttid at the vendored `chrome-devtools-mcp` entry script.              |

## Review Questions

When adding or changing an override, ask:

1. Can an existing generated default or shared root override express this?
2. Is the variable owned by state, transport, logging, or a narrower subsystem?
3. Is the variable for diagnostics or packaging rather than normal product configuration?
4. Which convention or architecture document must change with this registry?
