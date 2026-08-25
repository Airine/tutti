# Desktop Backend Access

This document records the desktop backend access model for `tutti`, including
the Local default and the public runtime seam for Enterprise Sandbox remote
mode.
The planned shared business-stream protocol is documented in
[Business Event Stream](./business-event-stream.md).

## Decision

`tuttid` is the product business backend. Desktop chooses exactly one runtime
mode for a running client:

| Mode   | Business route                                     | Runtime ownership                                                                       |
| ------ | -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Local  | `renderer -> managed loopback tuttid`              | Electron main starts and supervises local `tuttid`                                      |
| Remote | `renderer -> Sandbox Gateway -> assignment tuttid` | The company control plane owns the assignment VM; desktop does not start local `tuttid` |

Desktop uses a dual-path model:

- `renderer -> selected business endpoint` for business capabilities and
  streaming transports
- `renderer -> preload -> main` for Electron and OS capabilities

In Local mode, `main -> tuttid` remains available for a small number of
host-assisted flows. Remote mode must not turn Electron main into a generic
Gateway or daemon relay. It is not the default business access path in either
mode.

## Why

This model keeps one business authority while improving three areas that are
awkward under a main-process relay-only design:

- streaming transports such as WebSocket and SSE
- CLI access to the same local product backend
- desktop feature work that should not require a manual IPC wrapper for every
  daemon capability

The goal is not to make Electron `main` irrelevant. The goal is to stop using
it as a broad business transport relay.

## Ownership Model

### `tuttid`

`tuttid` owns:

- business rules
- durable product state within its current runtime boundary
- domain workflows
- backend contracts shared by desktop and CLI

### `main`

`main` owns:

- Local daemon lifecycle supervision
- mode selection, Local loopback discovery, and remote bootstrap composition
- desktop-only logging and diagnostics
- Electron and OS integrations
- host-assisted flows that require both native capability and daemon access

`main` must not become a second business core. In the enterprise client it may
own OIDC interaction, secure refresh-credential storage, native policy, and
minimum-version enforcement, but business authorization remains at the Gateway
and private control plane.

Generic bootstrap does not infer edition from optional object presence. Every
injected backend factory declares `runtimeMode`; Remote requires enterprise
authentication up front, and the constructed runtime must match that
declaration before config or startup. Desktop logging selects discard-only
Remote behavior from the same declaration before invoking the factory.

### `preload`

`preload` owns the narrow renderer-facing desktop SDK.

It should expose:

- discriminated runtime configuration needed to reach the managed Local
  backend or remote Gateway
- narrow resolved route helpers for managed transport families when renderer
  should not assemble route-local WebSocket URLs itself
- explicit host capabilities such as file pickers, window control, shell open,
  notifications, and similar native actions
- a small number of host-assisted commands when renderer cannot complete the
  flow alone

It should not expose:

- a generic `invoke(channel, payload)` surface for ordinary renderer work
- transport policy details beyond the minimum needed to reach the selected
  Local backend or remote Gateway

### `renderer`

`renderer` owns:

- UI
- view state
- direct business calls to the selected business endpoint through the typed
  client
- direct SSE / WebSocket consumption when the stream is business-facing

Renderer should treat its typed business client as the backend and
`window.tutti` as the host capability surface. The client targets Local
`tuttid` directly or the Gateway in remote mode; feature code must not invent a
third routing path.

## Default Routing Rule

When adding or changing a desktop capability, choose the path by
responsibility.

### Direct `renderer -> business endpoint`

Use for:

- ordinary query and command APIs
- workbench and workspace data
- search, list, get, update, save
- terminal and agent streams
- business event subscriptions

In Local mode the endpoint is managed loopback `tuttid`. In remote mode it is
the authenticated Sandbox Gateway. Business event subscriptions and
bidirectional business event publishing should follow the shared event-stream
contract rather than route-local ad hoc socket payloads.

### Direct `renderer -> main`

Use for:

- file and directory pickers
- shell reveal and shell open
- notifications
- menus, tray, clipboard, window lifecycle, updater
- any capability that requires Electron or OS APIs

Remote capability policy may deny these host operations even though their Local
adapters exist. Local file selection, upload/download, drag export, clipboard,
printing, host device/display capture, context menus, OS spellcheck, shell
reveal/open, App Center, computer-use, and production DevTools are not part of
Enterprise Sandbox V1. Enforcement belongs at main/preload and Gateway
boundaries, not only in hidden renderer controls. Electron permission
check/request handlers are not the whole device boundary: Remote sessions also
install explicit device and display-media denials and disable the native macOS
display picker path.

The preload also exposes the main-selected `runtimeMode` as renderer
composition metadata. This is used to omit fixed Local-only surfaces such as
Browser/workspace-app bridges and file-manager export, picker, local-open,
open-with, reveal, and drop actions. It is a UI/host-policy projection, not an
authorization credential; the Gateway remains authoritative for every remote
business request.

The same projection applies inside Workspace Settings. Remote composition
exposes only client-safe General and Appearance sections. Agent provider
selection, managed model credentials, computer-use, Tutti account, developer
logs, Lab flags, and update-channel controls stay Local-only, and the settings
service rechecks that policy before every native or backend mutation rather
than relying on hidden navigation. Local managed-model operations use the
injected typed `TuttidClient`; feature adapters must not read backend config,
construct Gateway URLs, or choose authentication behavior themselves.

Remote config capabilities are a closed TypeScript union: `agent`, `files`,
`git`, `merge-request`, `preview`, and `terminal`. Main projects the full set
into `DesktopHostPolicy`; preload exposes the normalized set; Workbench
registers AgentGUI, files/file preview, and terminal only when allowed. The
existing Browser, App Center, and Issue Manager contributions stay omitted in
remote mode regardless of the list. `preview` enables the Remote preload's
assignment/port/relative-path launcher and a Workbench panel. Main owns
capability, assignment, path, port, authorization epoch, returned-prefix
validation, and the resolved ticket URL. It opens a separate sandboxed,
no-bridge, memory-partitioned preview WebContents; assignment JavaScript never
runs in a workspace child iframe or receives Tutti IPC. The injected private
resolver alone receives the short-lived access token. The private authenticated
assignment-port proxy and ticket enforcement remain unimplemented here.
`git` remains only a bounded workspace-diff capability. When `merge-request` is
advertised, runtime construction requires injected private status and ensure
clients; the public assignment package defines the transport-neutral intent,
projection, and receipt schema but no default route or private adapter. The
renderer can read status or send one create-or-update intent containing only
the authenticated assignment ID. Main supplies a UUIDv4 idempotency key and
an independent UUIDv4 caller correlation plus current access/abort context,
then applies the public
assignment/status/text/URL/token-leak normalizer to the client's `unknown`
result. An uncertain failure keeps that request identity in memory for the next
retry; a validated success rotates it. Project, branch, title, concrete GitLab
mutation behavior, and authoritative idempotency persistence remain private.

`DesktopHostPolicy` and the workspace-window security helpers are public
fail-closed primitives for this composition. Remote window construction now
requires a live authorization guard before `BrowserWindow` allocation and uses
the dedicated self-contained `sandbox: true` preload; Local retains its
existing preload and `sandbox: false` behavior. Private packaging must still
audit OS crash handling and every future native or IPC path rather than treating
renderer visibility as the security boundary.

### Host-assisted `renderer -> main -> tuttid`

Reserve for flows that require both native host authority and daemon authority
in one operation.

Examples:

- choose an export destination, then ask `tuttid` to write backend-owned data
- open a file or resource whose resolution depends on daemon-owned metadata plus
  native shell behavior
- choose a host directory, then pass that directory to a host capability that
  needs explicit filesystem input

These flows should stay explicit and few. They are Local-mode capabilities
unless an enterprise contract explicitly defines a safe remote equivalent.

## Transport Policy

Local desktop transport follows these rules:

- `tuttid` binds to loopback only
- desktop prefers a managed random loopback port over a fixed public port
- `main` discovers or allocates the endpoint, then provides renderer with
  runtime config
- business streaming uses HTTP, SSE, and WebSocket directly where appropriate

This favors a product-style local backend over a desktop-private relay model.

Remote desktop transport follows different rules:

- `RemoteBackendConfig.apiBaseUrl` identifies only the Sandbox Gateway
- business-event and terminal WebSocket URLs are obtained from
  `DesktopRemoteWebSocketTicketClient`
- runtime startup requires a main-owned renderer-session bootstrap. It uses the
  short-lived OIDC access token to establish an assignment-bound Secure,
  HttpOnly session in the assignment's in-memory Electron partition; the token
  is never returned in renderer config
- private Gateway tickets must be short-lived, single-use, assignment- and
  route-scoped. The public runtime requests a fresh URL and validates its origin
  and token non-disclosure, registers it for one local consumption within 30
  seconds, and denies arbitrary same-origin WSS paths. Remote composition
  rejects development renderer URLs, and the Remote request filter has no
  renderer-origin WS/WSS exception; every Gateway WSS request must consume an
  exact registered URL. It cannot prove server TTL or replay rejection
- reconnect requests a fresh ticket, then reconciles durable state through HTTP
- the Gateway binds OIDC identity to one assignment on every request
- neither renderer nor main receives the assignment daemon capability or
  service credentials
- stop aborts an in-flight session bootstrap, starts serialized cleanup, waits
  for bootstrap settlement, and performs a final idempotent cleanup so a late
  commit cannot survive; OIDC invalidation also destroys windows and clears the
  same partition
- ticket issuance receives a runtime-owned abort signal; private failures are
  replaced by a fixed IPC-safe error and authorization invalidation wins over a
  late private rejection

The public repository provides the runtime/configuration adapter plus reusable
enterprise bootstrap primitives: OIDC Authorization Code + S256 PKCE session
orchestration, an explicit-trust token/JWKS verification client, startup
callback routing, encrypted context-bound V2 refresh-credential/subject storage through an
injected `safeStorage`, a mandatory remote-config verifier seam, minimum-client
enforcement, and per-window watermark projection. It does not provide company
OIDC registration/endpoints or product construction, the signed bootstrap
verifier, private Gateway, assignment services, or internal updater.

## Desktop Capability Classification

The desktop surface should be designed as three explicit capability groups.

### Backend Business Capabilities

These belong on the direct `renderer -> business endpoint` path:

- health, availability, and backend bootstrap checks
- workspace catalog queries and mutations
- workbench snapshot load and save
- workspace file listing, search, creation, and deletion
- Local host-path upload flows; remote mode rejects client-device and VM
  service-zone host-path uploads
- streaming business APIs such as terminal, agent, and event streams

Terminal streams and business event streams are both direct business transports,
but they should remain separate protocol surfaces because they serve different
semantics.

Workspace file APIs on this path should stay logical-path based in remote mode,
for example `/workspace/...`, rather than exposing VM physical paths as part of
the business contract. Existing Local path behavior remains governed by
[Workspace Domain](../conventions/workspace-domain.md).

This is the default path for business-facing desktop product behavior.

### Host Capabilities

These belong on the direct `renderer -> main` path through preload:

- system locale and system theme signals
- host-side preference sync needed for Electron-only side effects
- updater state and update actions
- file and directory pickers
- dropped-path resolution
- workspace and Agent-only window display
- shell reveal, shell open, native preview affordances
- window creation, focus, and replacement
- notifications, menu actions, tray, clipboard, and similar Electron or OS APIs

These capabilities should stay explicit on surfaces such as
`window.tutti.host.*`, `window.tutti.update.*`, and
`window.tutti.platform.*`.

Host capability rules:

- host adapters should normalize Electron-native outputs into durable product values before returning to renderer
- host window commands should stay window-oriented and avoid hiding backend mutations inside IPC handlers

Preference ownership rule:

- renderer should read and write user desktop preferences through `tuttid`
- `main` should stay limited to system-environment inputs and host-only effects such as theme application

### Host-assisted Compound Flows

These belong on the `renderer -> main -> tuttid` path:

- resolve and open a local file whose authority crosses daemon metadata and host
  shell behavior
- read local preview content when host file access is still part of the
  product contract

Use this path when host absolute-path resolution is required at runtime. Do not
push that resolution into the workspace catalog or ordinary business DTOs.

These flows should stay narrow, named, and intentional. They are not a second
business transport layer.

Update capability rule:

- Local preload-facing update configuration remains a typed contract, so
  `main/update/*` validates supported `channel` and `policy` values instead of
  silently coercing unknown fields.
- Remote bootstrap owns a mandatory automatic policy. The Remote preload and
  main IPC do not expose update-policy mutation, and remote preference events
  do not reconfigure the enterprise updater.

## Security Constraints

Moving Local business traffic to managed loopback requires explicit guardrails:

- bind only to `127.0.0.1` or equivalent loopback
- prefer random allocated ports over fixed defaults
- require explicit desktop-issued authentication or capability material for
  renderer-visible backend access
- keep untrusted content, external webviews, and arbitrary browser surfaces off
  the desktop backend path
- keep preload surfaces narrow even when renderer can talk to `tuttid`

Renderer visibility of a local backend is acceptable only when the backend is
treated as a real product surface, not as an unguarded internal helper.

Remote mode adds these guardrails:

- trust only signed/authenticated enterprise bootstrap, not renderer-supplied
  Gateway or assignment values
- require schema version `1`, the exact config fields, and only allowlisted
  remote capabilities
- store only a canonical V2 refresh-credential/verified-subject envelope bound
  to issuer, client, token/revocation endpoints, and product namespace through
  platform secure storage; keep the short-lived access token in memory and
  never expose either credential to the renderer
- coalesce concurrent refreshes, serialize secure-store rotation/logout, and
  reject late refresh or authorization-code results after logout
- prohibit refresh during interactive authorization, require logout before
  direct reauthentication, keep a pre-logout code exchange single-flight until
  it settles, and include late issued-credential cleanup in the authorization
  cleanup barrier
- require token-family revocation; on terminal refresh or token-acceptance
  failure, attempt to revoke both the source and every distinct returned
  refresh credential, and expose only stable errors without retaining raw
  provider or storage failures
- validate authorization at the Gateway for every HTTP request and WebSocket
  ticket
- fail closed on OIDC revocation, assignment-state changes, unsupported client
  versions, and private-service outages
- do not deliberately persist remote content or credentials in desktop caches,
  logs, SQLite, update metadata, or crash dumps; the fixed Enterprise main must
  install the no-crash-reporter/temporary-directory policy before importing the
  private product module, and packaging must parse the built main to verify that
  call ordering in the ASAR
- isolate each assignment in its own hashed, in-memory Electron session
  partition and re-check file capability at the request adapter, not only in
  renderer contribution visibility
- reject development renderer URLs at both Remote service and window
  composition boundaries. Local unpackaged HMR remains a Local-only transport
  and must never create a same-origin WebSocket exception in Remote policy

The public client can enforce its local minimum-version comparison and deny
startup, but only the private bootstrap/Gateway and updater can make that value
authoritative and deliver an upgraded signed binary. The watermark and Electron
content-protection calls are deterrence primitives, not defenses against a
modified client. Remote windows now use a dedicated self-contained preload with
`sandbox: true` and a per-assignment non-persistent session partition; the
existing Local preload and its `sandbox: false` behavior remain unchanged.
Production crash-reporting policy, dump retention, and OS-level cache validation
still belong to the signed private enterprise distribution and its operational
runbook.

## CLI Relationship

The Local model supports a cleaner CLI story:

- CLI talks to `tuttid` as a client of the same local product backend
- desktop renderer talks to the same backend
- `main` stays a host supervisor, not a CLI dependency

That shared backend contract should reduce duplication across desktop, CLI, and
tests.

The Enterprise Sandbox desktop does not start, install, or expose a local Tutti
CLI. Agent and command processes run through the assignment runner instead. See
[Enterprise Sandbox](./enterprise-sandbox.md) for ownership and delivery status.
