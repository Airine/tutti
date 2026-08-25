# Desktop Windows

This document describes the current window model for `apps/desktop`.

## Purpose

The desktop app currently has two user-facing window forms:

- a workspace window for the backend-selected workspace
- an Agent-only window for a lighter detached Agent experience

The window model is intentionally simple:

- let the selected backend resolve the startup workspace
- treat a missing startup workspace as a startup error
- keep workspace-specific behavior in the workspace window
- keep Agent-only windows tied to the same workspace, preload, renderer
  bundle, selected backend session, and account state as the workspace window

## Current Window Types

### Workspace Window

The workspace window is the primary product surface for a single workspace.

Current responsibilities:

- load the selected workspace shell
- receive the active `workspaceId`
- host the long-lived Workbench and its workspace features

### Agent-Only Window

The Agent-only window is a validation shell for users who want the AgentGUI
without the full workspace desktop around it.

It is responsible for:

- loading the selected workspace's AgentGUI surface directly
- using a frameless native window and the AgentGUI header controls instead of
  platform-provided titlebar buttons
- preserving shared workspace, account, provider, project, and activity state
  through the same renderer services and `tuttid` APIs used by the workspace
  window
- hosting AgentGUI-triggered settings, external import, and environment
  detection panels without mounting the full workspace chrome
- opening an existing session when launched with an `agentSessionId`

It is not responsible for:

- becoming a separate packaged macOS application or bundle identifier
- owning a second login state, database, or provider runtime
- mounting the full workspace shell, launchpad, or app dock

## Startup Behavior

Desktop startup follows the selected backend runtime:

1. compose exactly one Local or remote backend runtime
2. in Local mode, start or reconnect to managed `tuttid`; the public remote
   runtime does not own daemon or assignment-VM lifecycle
3. ask the selected `tuttid` client for the backend-selected startup workspace
4. open the returned workspace; a missing startup workspace is an error rather
   than an implicit dashboard or arbitrary-workspace fallback

Remote startup, workspace handoff, and Agent-window launch fail closed when the
requested workspace ID differs from the authenticated assignment ID. The
Remote `createWorkspaceWindow` primitive also requires and invokes the live
authorization guard before allocating the native window, so future direct
callers cannot bypass the launch coordinator's check.

The default product composition is still Local. Remote startup uses the public
remote-only enterprise entrypoint wrapper, which requires an injected runtime,
client/ticket resolver, enterprise update service, required-update handler,
authentication bootstrap, and bootstrap verifier. The wrapper checks the
runtime discriminator again and never supplies a Local fallback. The public
repository provides OIDC PKCE/auth-callback orchestration, a standard
explicit-trust token/JWKS client, secure storage, verifier interfaces, and the
window-level policy plumbing, but not the private main entry, company identity
registration/endpoints, product construction, a signed bootstrap verifier,
Gateway services, or assignment provisioning.

Enterprise credential storage resolves and pins the Electron user-data store
on first use, bounds disk and decrypted payloads before parsing, and rejects
unsafe POSIX file objects. Linux VDI PoC authentication also rejects Electron's
`basic_text`/unknown password-store fallback; this does not replace signed
macOS Keychain and Windows DPAPI/DACL package validation.

On macOS activation with no open windows, the app follows the same startup
resolution.

## Open Behavior

When a user opens the Agent-only window from a workspace window:

1. desktop creates the Agent-only window for the same workspace
2. desktop passes the source window's Agent provider target and provider status
   snapshots as bootstrap data so the detached window does not start from an
   unknown availability state
3. desktop sizes the Agent-only window to fit the current display work area,
   then centers it horizontally and vertically
4. once the Agent-only window is ready and shown, desktop minimizes the source
   workspace window

## Current Renderer Shell Mapping

Current renderer shell mapping:

- workspace window -> `view=workspace&workspaceId=<id>`
- Agent-only window -> `view=agent&workspaceId=<id>`

Both forms share one renderer bundle and the `WorkspaceWindow` renderer entry.
Within a runtime mode they also share that mode's preload: Local uses the full
desktop preload, while Remote uses the restricted sandbox-compatible preload.
The `view` route selects the full workspace Workbench or the Agent-only
presentation rather than booting a separate renderer application. Agent-only
windows also share the selected mode's host-window preload capabilities; their
AgentGUI header close, minimize, and maximize controls call typed host window
IPC instead of relying on native traffic lights.

## Runtime-Specific Window Policy

Local windows retain the existing desktop capability surface and persistent
product behavior.

The public remote foundation applies stricter primitives to workspace and Agent
windows:

- derive a nonpersistent, no-`persist:` Electron session partition from a
  truncated SHA-256 of the assignment ID, so different assignments do not
  share cookies, cache, or storage (the hash is a namespace, not a secret)
- disable DevTools and webviews
- select the dedicated self-contained Remote preload and enable Electron
  `sandbox: true`; the built entry may require Electron but must not require
  relative chunks or Node filesystem/OS modules
- deny downloads, permission requests, new windows, navigation, and redirects
- restrict Gateway HTTPS requests by normalized assignment, capability,
  resource type, HTTP method, and a closed route table rather than a base-prefix
  allowlist; nested encoding, sibling/admin routes, uploads, terminal `/ws`,
  Git mutation, and unadvertised capability routes are denied. Preview accepts
  only `GET`/`HEAD` image loads. Gateway WebSocket requests still require an
  exact URL registered by main for one local consumption within 30 seconds;
  arbitrary same-origin WSS paths and replay are denied, with no renderer-origin
  WS/WSS exception
- restrict packaged `file:` requests to the renderer bundle root and resolve
  existing symlinks before the containment comparison
- block preload/DOM clipboard and copy/cut/paste capture, drag/drop, native
  file-picker, print shortcut, and programmatic `window.print()` paths; main
  also blocks macOS Meta+C/X/V and Windows/Linux Ctrl+V and Shift+Insert while
  retaining Ctrl+C for terminal interrupt semantics
- reject programmatic file-input clicks and closed renderer shadow roots in
  the main world, and inspect open-shadow composed click paths so a shadow DOM
  cannot hide a local file picker from the Remote capture guard
- render assignment-controlled HTML previews as escaped text through the
  shared file-preview policy. Child iframe documents have their own DOM and
  JavaScript realm, so top-document clipboard, picker, drop, and print guards
  cannot secure an active `srcdoc` preview
- never load an assignment page in a workspace child iframe. Open localhost
  preview in a separate main-owned sandboxed WebContents with a no-bridge
  self-contained preload, assignment-scoped memory partition, exact preview
  HTTPS/WSS prefix policy, export/input guards, and deterministic cleanup
- expose the selected runtime mode to renderer composition, omit Browser and
  workspace-app preload bridges remotely, and omit file-manager copy/import,
  local-open, open-with, reveal, and drop actions
- ignore `ELECTRON_RENDERER_URL` for every Remote composition, including
  unpackaged builds, and reject a development renderer URL at both Remote
  service and window composition boundaries; only the default unpackaged Local
  composition may select an explicit renderer dev server and use its HMR socket
- ignore Local CDP/V8 diagnostic environment switches in packaged or injected
  enterprise composition
- omit Local file, Browser Node, workspace-app, computer-use, developer-log,
  notification, wallpaper, and dock-preview-cache IPC registration
- close Remote partition connections before clearing browsing data, auth cache,
  code cache, storage, and HTTP cache; cleanup still attempts every later phase
  when connection shutdown reports an error
- discard Remote renderer crash/React diagnostic console payloads as well as
  main-process and analytics logs; platform crash-dump policy remains signed
  product acceptance work
- require an exact schema-v1 remote backend config, verify it through the
  injected enterprise verifier, require a forced-update handler, and reject an
  installed version below the configured minimum before opening a window
- force Remote updates to stable automatic policy, reject unavailable/failed
  updater state before starting the backend or opening a window, prevent
  renderer or remote preference events from weakening that policy, and
  continuously invalidate authorization plus destroy Remote windows if channel,
  policy, or allowlisted readiness later drifts
- fail packaged enterprise startup when a required custom OIDC callback
  protocol cannot be registered
- pass only normalized typed capabilities to preload/renderer composition;
  AgentGUI, files/file preview, and terminal fail closed when absent, and the
  file-manager/reference/preview adapters re-check `files` before a Gateway
  call
- enable Electron content protection and install a persistent overlay using
  the verified bootstrap watermark text

These primitives are not a production security boundary. Remote now uses a
dedicated `sandbox: true` preload and, after local authorization invalidation,
synchronously destroys assignment windows and initiates connection,
cache/storage cleanup for their in-memory partition. Runtime stop also aborts
the main-owned HttpOnly Gateway session bootstrap, waits for any in-flight
establishment to settle, and performs a final serialized clear. Remote logging
is discard-only and renderer analytics cannot use assignment `/v1/track`.
Crash-dump controls, a concrete signed update feed/installer, hostile-client
testing, and platform verification
remain incomplete. The watermark can be removed by a modified client. The
public `git` surface is a bounded assignment-workspace diff reader,
`merge-request` is a bounded status/create-or-update intent, and `preview`
opens a separately sandboxed interactive WebContents without exposing its
resolved ticket URL or Tutti IPC to assignment JavaScript. The private Gateway
still has to provide the broker-backed MR mutation route and authenticated
localhost-port proxy, enforce assignment/port/path/ticket scope and active
revocation, and supply production TLS. A private enterprise product entry,
identity, packaging, and platform controls must close those gaps before a
remote client is distributed.

## Workspace Close And Reload Behavior

Workspace window close is a native window lifecycle intent. The main process
intercepts the Electron `close` event and sends a typed close request to the
renderer through preload. Renderer code may collect workbench close effects,
show product close guards, and clean up renderer-owned sessions. Once that
work has completed, renderer calls the approved-close host capability and main
destroys the window.

Renderer workspace code should not infer native close intent from
`beforeunload`. Reload and close are distinct intents, and `beforeunload`
cannot reliably distinguish Electron menu accelerators, keyboard shortcuts,
and native window close events.

Development reload shortcuts such as `Cmd+R`, `Ctrl+R`, and `F5` are owned by
the workspace window shell in main. They are enabled only for development
renderer sessions and are intercepted without entering the close-guard flow.
Packaged builds intercept those shortcuts without reloading the product window.

## Relationship To Layering

This window model follows the desktop layering rules:

- `renderer` may use the preload-provided backend config to call Local `tuttid`
  or the remote Gateway for business APIs
- `preload` exposes typed host capabilities and runtime bootstrap metadata
- `main` owns runtime selection, Local daemon supervision, startup resolution,
  window creation, and native host capabilities
- `tuttid` remains the business source of truth; in remote mode the client
  reaches the assignment daemon only through the Gateway

## Near-Term Deferrals

The following are still intentionally deferred:

- in-workspace switching UX
- a dedicated settings window
- a dedicated launcher or dashboard window, if future product requirements need
  one
- broader coordination between workspace and Agent-only windows
