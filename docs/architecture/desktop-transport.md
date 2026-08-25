# Desktop Transport

This document describes the desktop business transport boundary. Tutti Local
uses the current managed-loopback path. The Enterprise Sandbox public landing
adds a mode-aware runtime contract for a future Gateway-backed path; it does not
ship the private Gateway or identity system.

The matching backend access model is documented in
[Desktop Backend Access](./desktop-backend-access.md).
The planned shared business-stream protocol is documented in
[Business Event Stream](./business-event-stream.md).

## Purpose

`tuttid` remains the business layer in both desktop modes. In Local mode it runs
under desktop supervision. In Enterprise Sandbox remote mode it runs inside the
assigned company VM and is reachable only through the Sandbox Gateway.

The desktop app must use a controlled runtime access path that keeps:

- business logic in `tuttid`
- Electron-specific capabilities in `apps/desktop`
- transport details out of renderer code

## Access Flow

Desktop access follows a runtime-selected path:

```text
Local:  renderer -> managed localhost tuttid
Remote: renderer -> Sandbox Gateway -> assignment tuttid

Both:   renderer -> preload typed host API -> main IPC
```

Each layer has one job:

- `renderer` handles UI and interaction, and talks to the selected business
  endpoint through typed clients
- `preload` exposes typed host capabilities and narrow, mode-aware runtime
  bootstrap metadata
- `main` owns Electron-specific bridge behavior, Local daemon supervision, and
  runtime startup composition
- transport owns managed-loopback details in Local mode and Gateway/ticket URL
  resolution in remote mode
- `tuttid` owns business semantics

## Why Renderer Does Not Discover Transport Directly

Renderer code does not discover daemon or Gateway endpoints on its own for
three reasons:

1. `main` remains the only Local daemon supervisor and the owner of runtime
   selection
2. Local can issue a per-run backend capability while remote can obtain
   assignment-scoped stream tickets without hardcoding long-lived credentials
3. renderer features consume typed backend clients instead of ad hoc endpoint
   discovery logic

Renderer should not know:

- how to boot or monitor `tuttid`
- how the daemon selected its final port
- any Electron-only recovery or lifecycle behavior

## Local Transport Strategy

Desktop-to-daemon communication is managed loopback transport over one resolved
daemon endpoint.

Current default strategy:

- desktop asks `tuttid` to bind `127.0.0.1:0`
- the daemon publishes the actual bound address and per-run bearer auth to `<state-dir>/run/tuttid.listener.json`
- `main` reads that listener info and exposes the resolved backend config to renderer windows
- renderer and `main` both use a desktop-issued bearer token for daemon requests

This keeps the daemon under desktop supervision while giving renderer and CLI
clients a stable local backend contract.

The managed loopback endpoint may carry more than one transport family:

- HTTP request-response APIs
- terminal-specific WebSocket streams
- dedicated business-event WebSocket streams

Those families share endpoint discovery and bearer-token auth, but they do not
share one catch-all application protocol.

## Remote Transport Foundation

The public desktop contract defines:

- `DesktopRuntimeMode = "local" | "remote"`
- `DesktopBackendConfig`, discriminated by `mode`
- `RemoteBackendConfig`, carrying `assignmentId`, `apiBaseUrl`, `wsTicketUrl`,
  `previewBaseUrl`, six typed capability identifiers,
  `minimumClientVersion`, `schemaVersion: 1`, and `watermarkText`
- `DesktopBackendRuntime`, with Local and remote implementations
- `DesktopRemoteWebSocketTicketClient`, which resolves business-event and
  terminal stream URLs for one assignment
- `DesktopRemotePreviewResolverClient`, a main-process seam that exchanges the
  current short-lived access token plus assignment/port/relative-path intent for
  an authenticated preview URL without defining the private Gateway route
- `DesktopRemoteRendererSessionBootstrap`, which exchanges main-owned,
  short-lived OIDC access for renderer-safe Gateway session state and clears it
  idempotently on stop

`DesktopLocalBackendRuntime` keeps the existing `DesktopDaemonRuntime`
behavior. `DesktopRemoteBackendRuntime` does not manage a daemon. Its `stop()`
is instead a monotonic authorization barrier: it synchronously invalidates the
runtime, cannot be restarted, and rejects later config, main-process REST, and
ticket work. It provides an authorization-guarded assignment-scoped
`TuttidClient`, resolves each WebSocket URL through the ticket client, and
resolves localhost previews through the separately injected preview client.

The public desktop also supplies OIDC Authorization Code + S256 PKCE session
orchestration, an explicit-trust token/JWKS client, a `safeStorage`-backed
refresh-credential store adapter, a
required enterprise-bootstrap verifier seam, a pre-window minimum-version
gate, watermark propagation, typed main/preload/renderer capability projection,
and a remote-only enterprise entrypoint wrapper. The wrapper requires explicit
authentication, remote runtime, bootstrap verifier, enterprise updater, and
required-update handler dependencies; it cannot fall through to the default
Local runtime. A fixed public product main and distinct Remote-only builder
configuration now accept one private synchronous composition factory at build
time, load its module behind a bounded fixed-error boundary, register the
fixed privileged asset scheme before that load, isolate all Vite output from
Local, exclude Local runtime resources/preloads and privileged main-process
modules, and bind the declared `tutti-enterprise` callback scheme. A
post-package verifier reads ASAR metadata/content and Electron fuses plus the
macOS or Windows target identity. These remain packaging and integration
primitives, not a production remote deployment. The private enterprise
implementation must supply the product module, company OIDC
registration/endpoints and client construction, authenticated/signed bootstrap
verifier, Gateway clients and ticket service, updater, and revocation behavior.

The Electron credential adapter pins the lazily resolved user-data store on its
first access. Plaintext, encrypted bytes, and canonical Base64 disk data are
bounded independently; POSIX persistence rejects symlinks, hardlinks,
non-regular or wrong-owner/wide-mode files before a bounded handle read, and
syncs the temporary file plus directory around atomic replacement. Linux
enterprise authentication permits only reported libsecret/KWallet backends and
fails closed for Electron `basic_text`, `unknown`, or a missing backend API.
Production signed-package Keychain/DPAPI and Windows DACL/reparse-point evidence
remain separate acceptance work.

Remote updater readiness remains a live authorization condition, not only a
startup assertion. Main subscribes before reading the updater snapshot and
before starting the Remote backend, then continues only while the channel is
`stable`, policy is `auto`, and status is one of `idle`, `checking`,
`available`, `downloading`, `downloaded`, or `up_to_date`. The first later
error, unsupported/unknown status, channel drift, or policy drift synchronously
invalidates the Remote authorization lease with `update_readiness_failed`; a
transient recovery cannot reactivate it. Existing Remote cleanup then disposes
every stream/resource, destroys assignment windows, and clears the in-memory
session partition even when an earlier resource or the diagnostic logger
throws. The guard unregisters after failure and is lifecycle-disposable. It is
not created for Local mode, and it does not implement or validate the private
signed feed or installer.

Expired-token callers coalesce onto one refresh. Interactive authorization and
refresh are mutually exclusive, and active or stored authorization must be
logged out before direct reauthentication. An old code exchange remains marked
interactive-in-flight after logout until its tracked cleanup settles, so a new
login cannot overlap it. The external-browser handoff itself is also registered
with the authorization cleanup barrier before its first await, preventing a
late browser-open completion from silently outliving Sign Out and Quit.
Secure-store mutations are serialized during ordinary rotation. Refresh has a
60-second deadline and, after expiry, independently revokes the known source
token family and deletes local state without waiting on that serialized queue.
The raw operation gets only a bounded late-compensation window; a hung save is
a fixed cleanup failure, while a hung token request cannot block forever after
family revocation. Any timeout installs a restart latch. Logout is single-flight
and first takes a bounded source snapshot before bounded revocation and deletion,
so delete cannot erase the evidence needed for IdP revocation. Logout cleanup
failure also requires a process restart, and a detached late snapshot may
revoke only while its captured logout epoch remains current. Authorization
cleanup waits are also bounded. Epoch checks keep late refresh or code-exchange
results from restoring authorization or erasing a newer credential. A terminal
refresh or acceptance failure attempts to revoke the source and every distinct
returned refresh credential through the mandatory family-revocation client,
while session-local fingerprinting coalesces same-credential revocations that
are concurrently requested by refresh cleanup and logout. Boundary errors are
mapped to stable session failures without retaining raw injected errors. The
enterprise entrypoint
passes only `getValidAccessToken()` into the private runtime factory. Runtime
config, main-process REST, and ticket operations perform this short-lived-token
preflight before downstream work and re-check their authorization epoch after
every await. Ticket clients receive the token only in their main-process call
context, and returned WSS URLs are rejected if they expose that main token even
through repeated URL encoding. Preview resolver clients likewise receive the
token only in their main-process call context; renderer config and preview IPC
input contain no token. Merge-request status/ensure clients follow the same
rule; the ensure IPC carries only assignment intent and main creates its
idempotency key. Resolver failures are replaced by a fixed IPC-safe error, and
authorization loss aborts in-flight preview and merge-request resolver calls.
Before a Remote window opens, runtime startup also requires an
abortable renderer-session bootstrap that establishes an assignment-bound
Secure, HttpOnly Gateway session in the assignment's non-persistent Electron
partition; the token is never added to renderer bootstrap config.

OIDC logout and terminal refresh failure publish a synchronous, replayable
local invalidation signal before credential deletion or IdP revocation waits.
The enterprise entrypoint binds that signal to the runtime lease. Runtime
invalidation disposes main-owned event streams, denies further workspace
launches, destroys the assignment's workspace and Agent windows, closes the
assignment partition's connections, then clears browsing data, authentication
cache, code cache, storage, and HTTP cache after shutdown settles.
Explicit logout and failed-refresh cleanup are tracked before synchronous
invalidation, and the quit path waits for credential deletion/revocation work
to settle so window destruction cannot terminate the process first. A stale
rotated refresh credential returned after logout/re-authentication is sent to
the mandatory revocation client; failure remains a cleanup error.
When enterprise authentication is composed, Electron main exposes a native
**Sign Out and Quit** menu command. It coalesces repeated clicks, calls logout,
waits for the authorization cleanup barrier, and then requests application
quit even when remote IdP revocation reports an error. A 60-second outer
deadline guarantees exit if an injected logout or cleanup implementation never
settles. This command stays in main; no logout or credential-management
capability is exposed through preload or renderer.
Normal application quit calls runtime `stop()` but deliberately does not call
OIDC logout, so a routine restart does not delete or revoke the secure refresh
credential.

The standard token client does not perform discovery. Trusted main composition
must explicitly provide the HTTPS issuer, client ID, token endpoint, JWKS URI,
and mandatory revocation endpoint. Token and JWKS requests omit cookies, cache,
referrers, redirects, and client secrets and enforce time/body limits. ID-token
verification accepts only `RS256`, `PS256`, or `ES256`, selects a public signing
key by `kid`/algorithm/use, rejects embedded key or certificate-chain sources,
and verifies signature, issuer, sole trusted audience, authorized party,
subject, time claims, nonce, and optional `at_hash`. The external-browser
handoff allows each generated OAuth query parameter exactly once and preserves
only trusted endpoint extension parameters unchanged. Access tokens remain
opaque. Encrypted refresh state uses a reserved-magic, canonical V2 envelope.
A domain-separated hash binds issuer, client ID, canonical token/revocation
endpoints, and product credential namespace; it also derives the logical
storage key. An ID-token-less refresh reuses the bound subject and a returned
ID token must match it. V1, future, malformed, or context-mismatched state is
deleted without network traffic and never refreshed. The IdP must provide
rotation, reuse detection, and family revocation; this remains authentication
plumbing, while Gateway authorization is authoritative for group changes and
offboarding.

Remote configuration follows these rules:

- `apiBaseUrl` and ticket-returned URLs terminate at the Sandbox Gateway, never
  at a VM-local `tuttid` address
- `assignmentId` comes from authenticated control-plane policy and cannot be
  replaced by renderer input
- startup workspace, workspace handoff, and Agent-window launch targets must
  match that assignment before a remote window is opened
- the exported Remote window constructor itself requires and executes the live
  authorization guard before allocating a `BrowserWindow`
- each assignment uses a SHA-256-derived, no-`persist:` in-memory Electron
  partition; assignment partitions do not share cookies, cache, or storage
- Remote runtime start must establish renderer Gateway authentication through
  the main-owned session bootstrap; stop aborts late establishment and clears
  that session before completing
- renderer REST uses the assignment-scoped Secure, HttpOnly Gateway session,
  forces `credentials: include`, `cache: no-store`, and redirect rejection, and
  validates every request against the configured assignment API prefix
- Remote REST automatically retries only `GET` and `HEAD`, for network failures
  or `408`, `425`, `429`, `502`, `503`, and `504`. It makes at most three
  attempts, applies capped exponential/`Retry-After` delay, cancels discarded
  response bodies, and honors caller abort during both fetch and backoff
- immediately before each REST replay, the renderer asks main for backend
  config again. Authorization failure stops the replay, and any runtime mode,
  assignment, API URL, capability, minimum-version, watermark, preview, or
  ticket configuration change rejects the in-flight request rather than
  replaying it across a policy boundary
- Remote `POST`, `PUT`, `PATCH`, and `DELETE` are never automatically retried;
  mutation idempotency belongs to the authoritative service contract. Local
  HTTP behavior remains unchanged
- terminal ticket requests must use that same assignment as their workspace ID
- preview requests require `preview`, must use that same assignment, use an
  integer port from 1 through 65535, and carry only a normalized relative URL
  path; traversal, absolute URL forms, unknown fields, and late results after
  authorization invalidation fail closed
- preview resolver results must be absolute HTTPS URLs below the configured
  `previewBaseUrl` path prefix; a same-origin sibling assignment is not valid,
  nested percent-encoded dot/separator segments fail closed, and the returned
  URL must not contain the main-only access token
- preview and merge-request resolver clients receive an abort signal that the
  private client must bind to its network request. Raw private rejection
  details never cross IPC; authorization loss wins over a late rejection
- merge-request mutation requests contain only the authenticated assignment ID;
  main creates independent UUIDv4 idempotency and caller-correlation IDs for
  the injected ensure client. An uncertain failure retains that pair in memory
  for the next user retry, while a validated success rotates it. The renderer
  cannot choose project/branch/title, and public transport never automatically
  retries the mutation
- the private preview resolver must make that URL return a server-generated
  raster image with a non-sniffable image content type. Returning the assignment
  HTML page is unsupported and will not execute in the renderer
- ticket clients receive an abort signal and must return absolute `wss:` routes
  without embedded URL credentials or fragments, on the configured Gateway
  origin. Private-client rejection details are replaced by a fixed public error;
  a late rejection after invalidation surfaces only the authorization error
- ticket clients may return the staged public `{ ticket, receipt }` envelope;
  main decodes it strictly, checks assignment/channel/session/cursor and the
  expected idempotency key before validating and registering `ticket.url`.
  Legacy URL-only clients remain accepted during migration, but they do not
  bypass the existing WSS origin, token-leak, one-shot, or authorization checks
- every event/terminal ticket request also receives independent UUIDv4
  idempotency and caller-correlation IDs. Main retains an uncertain request
  identity by channel/session/cursor until a returned URL is fully validated,
  coalesces concurrent issuance for the same scope, then rotates it; at most 64
  uncertain effect scopes are retained
- a WebSocket reconnect obtains a new single-use, short-expiry ticket
- main registers each validated returned URL for one consumption and at most a
  30-second local handoff window. The Remote session request filter denies
  unregistered same-origin WSS paths, second consumption, and duplicate URL
  issuance within that window; Gateway replay/expiry checks remain authoritative
- a failed ticket lookup clears the failed connection attempt and follows the
  reconnect policy with the same uncertain idempotency identity; disposing
  while ticket resolution is pending cannot create a late socket
- event-stream disposal is terminal and generation-bound: it synchronously
  detaches socket listeners, rejects pending connect/publish work, cancels
  heartbeat/reconnect work, and ignores queued late ready/event/close callbacks
- runtime stop or OIDC invalidation aborts in-flight ticket issuance and
  preview/merge-request resolution; during access-token, REST, ticket, or
  resolver awaits it discards late results and prevents the downstream
  socket/client call
- remote startup failures after runtime creation invalidate that runtime; a
  cleanup failure is logged without replacing the verifier, version, startup,
  or host-composition error that caused startup to fail
- Remote main logging is discard-only and renderer analytics is disabled, so
  Gateway-controlled errors, assignment IDs, and renderer exception text never
  fall through to the Local rotating log or assignment `/v1/track` endpoint
- renderer Workbench contribution compositions own their transport adapters and
  dispose them in reverse registration order when the composition is replaced
  or its shell unmounts; terminal adapter disposal is idempotent, invalidates
  pending session-restore and ticket generations, closes active sockets, and
  rejects later attach, write, resize, or snapshot work
- the client never receives the internal daemon capability or long-lived New
  API, GitLab, JuiceFS, Vault, or runner credentials
- config normalization rejects missing or extra schema-v1 fields and unknown
  capabilities; the only V1 capability values are `agent`, `files`, `git`,
  `merge-request`, `preview`, and `terminal`
- remote composition requires its injected bootstrap verifier, enterprise
  updater factory, and required-update handler before opening a window and
  rejects a client below `minimumClientVersion`; these seams are not substitutes
  for a private signed bootstrap or updater
- terminal ticket resolution fails before calling the ticket client unless the
  `terminal` capability is present
- preview resolution fails before calling the injected client unless the
  `preview` capability and assignment-bound request are valid
- the public remote-window request filter carries the normalized API base,
  assignment, capabilities, optional preview base, and WSS origins rather than
  a generic list of HTTP prefixes. Main rejects nested percent encoding, dot or
  separator ambiguity, sibling assignments, and every method/route outside the
  closed core/Agent/terminal/files/read-only-Git set. Preview permits only
  `GET`/`HEAD` requests whose Chromium resource type is `image`; it is omitted
  unless `preview` is granted. Exact main-issued one-shot ticket consumption,
  not origin membership alone, remains required for WSS. API and preview route
  spaces should not overlap; preview matching wins and therefore fails an
  overlap closed. The only global preferences route is read-only
  `GET /v1/preferences/desktop` for startup hydration; renderer writes remain
  on the typed business/event path and direct `PUT` is denied
- an authoritative `401` on a permitted current-assignment API route
  synchronously invalidates the main-owned authorization lease. This applies
  both to Electron-session responses and typed main-process `TuttidProtocolError`
  failures (`401` plus `unauthorized`), so window/session/socket/ticket cleanup
  runs before the caller continues. A `403`, preview response, foreign
  assignment, or non-API route is not treated as lease authority. The
  real-Electron client-composition smoke exercises the session-response path
  over pinned loopback HTTPS and requires workspace/preview destruction,
  partition-cookie cleanup, server-observed closure of the live event-stream
  socket, old-ticket rejection, and denial of new runtime calls; it is not
  deployed Gateway or offboarding evidence. A separate isolated Node
  regression sends a structured `401` over real pinned loopback HTTPS through
  the production typed REST client and the Remote runtime wrapper, then
  requires the same lease epoch change, ticket cleanup, and future-call denial
- Remote rejects `subFrame` and `object` requests and destroys the whole window
  when any child frame is created or navigated; an initial `about:blank` or
  `srcdoc` document cannot become a second unguarded realm. The packaged main
  document also receives a complete default-deny CSP: scripts are limited to
  packaged self resources; executable `data:`/`blob:` resources, forms,
  manifests, frames, objects, and workers are denied; and image/font/media
  sources are explicitly bounded
- Remote renderer connections are constrained by CSP to the assignment API,
  ticket WSS origin, and optional preview base. Main cancels renderer
  preconnect hints, disables DNS prefetch, selects
  `disable_non_proxied_udp` WebRTC handling, and the main-world preload denies
  `RTCPeerConnection`, its WebKit alias, and `WebTransport`
- packaged `file:` requests are restricted to the packaged renderer directory;
  existing symlinks are resolved before containment, arbitrary local file URLs
  fail closed, while approved in-memory and `tutti-asset:` application
  resources remain available. Local and Enterprise builds resolve `out` versus
  `out-enterprise` at compile time and reuse that root for window loading,
  request containment, and asset resolution
- packaged builds and injected enterprise runtimes ignore the Local CDP/V8
  diagnostic environment switches
- Remote mode ignores `ELECTRON_RENDERER_URL` even when unpackaged. Only the
  default unpackaged Local composition accepts a development renderer origin
- renderer diagnostic IPC is a no-op in remote mode and renderer crash/React
  diagnostic consoles are discard-only, so arbitrary error text or stacks are
  not persisted in local desktop logs
- Local endpoint environment overrides do not select or configure remote mode

Renderer composition registers remote AgentGUI, files/file preview, and
terminal surfaces only when their corresponding capability is present. It
still omits Local-only Browser, App Center, and Issue Manager surfaces. The
`git` value is carried as a typed policy input. The `merge-request` value gates
a Remote-only Workbench status/create-or-update panel, renderer service, runtime
IPC, and explicitly injected main-process status and ensure clients. The public
assignment package defines strict transport-neutral MR envelopes but no Gateway
route, method, or private client: advertising the capability without both
clients fails during construction. The clients
alone receive main-only access context and return `unknown`; the public runtime
then rechecks authorization and strictly normalizes assignment-bound state/link
metadata, including token-leak denial, before IPC. The ensure client also
receives main-generated idempotency and correlation IDs, while repo/branch/title
remain server-owned. GitLab or broker credentials, the concrete mutation route,
and committed branch/MR diff remain private product work.
For `preview`, this repository provides a Remote-only typed preload method,
renderer launcher, Workbench panel, and main-owned interactive preview window.
The panel sends only assignment/port/relative-path intent. Main resolves a
fresh authenticated URL on every open or refresh and never returns that URL to
renderer IPC. It loads the assignment page outside the workspace renderer in a
separate sandboxed WebContents with a self-contained no-bridge preload,
non-persistent assignment partition, fixed prefix request/navigation policy,
watermark, export/input denial, and close/logout storage cleanup. It never uses
a child iframe, is not the Local Browser, and cannot open an arbitrary URL. The
private authenticated assignment-port proxy, ticket lifetime/revocation, and
server-side root/egress checks remain enterprise dependencies.
Workspace file preview is narrower: it can read assignment file bytes through
the selected `tuttid` client without using the Local host-file bridge.

Capability checks are not presentation-only. Agent host file methods, the
workspace file-manager and file-reference adapters, and the remote preview
reader all reject missing `files` before calling the Gateway. Main also blocks
Windows/Linux paste accelerators (`Ctrl+V`, `Shift+Insert`) and macOS clipboard
accelerators while preserving terminal `Ctrl+C` interrupt behavior.
Both isolated- and main-world click guards resolve a label's associated or
nested file input; blocking only `HTMLInputElement.click()` does not cover
`label[for]` activation.

See [Enterprise Sandbox](./enterprise-sandbox.md) for the complete target and
the public/private implementation status matrix.

## Agent Activity Updates

Workspace agent activity uses a signal-and-reconcile model.

The live update signal is the shared business-event WebSocket. `tuttid` emits
workspace-scoped `agent.activity.updated` events when a workspace agent session
or its messages changed. These events are intentionally small dirty signals.
They do not replace the authoritative HTTP read model.

Renderer clients reconcile through the normal agent-session HTTP APIs:

- session state is read through the workspace agent session endpoints
- messages are read through the session message list endpoint with
  `afterVersion`
- reconnect handling must reload the active workspace/session state before
  trusting local renderer memory

In remote mode, the signal still follows this protocol, but each connection URL
comes from `DesktopRemoteWebSocketTicketClient`. A ticket changes transport
authorization only; it does not change the signal-and-reconcile data model.

Do not add a per-session SSE route or a workspace-scoped SSE route for agent
activity. If a new agent activity update needs to be delivered live, add it to
the business-event protocol and keep durable state in `tuttid` HTTP-backed
projection reads.

## Current Local Endpoint Rules

Desktop and daemon resolve loopback endpoint intent from the same shared defaults.

Supported endpoint-specific overrides:

- `TUTTID_ACCESS_TOKEN`
- `TUTTID_ADDR`
- `TUTTID_LISTENER_INFO_PATH`

These transport variables are override-only controls for development, test, packaging, and diagnostics.
They are not the primary source of the default transport policy.

Current transport override surface:

- `TUTTID_ACCESS_TOKEN`
- `TUTTID_ADDR`
- `TUTTID_LISTENER_INFO_PATH`

Rules:

- prefer the generated repository defaults when no override is required
- do not add a new transport environment variable if an existing endpoint override or shared state-root rule already covers the use case
- when a new transport override is truly necessary, update this document and [Local State Storage](../conventions/local-state-storage.md) if the change touches default local paths
- treat `TUTTID_ACCESS_TOKEN` as a per-run desktop-issued capability token, not a long-lived product setting

## Local State Integration

Default local transport runtime files derive from the shared local state root.

Examples:

- CLI shim: `<state-dir>/bin/tutti`
- development CLI shim: `<state-dir>/bin/tutti-dev`
- listener info: `<state-dir>/run/tuttid.listener.json`
- daemon pid file: `<state-dir>/run/tuttid.pid`

The listener-info file is also the user-level CLI endpoint file. It is written
with restrictive permissions and contains the daemon loopback address plus the
current per-run bearer token. CLI clients should read it directly and send the
token in the HTTP `Authorization` header.

The packaged desktop app may repair the user-level CLI shim during startup. The
shim path derives from the same state root and must not mutate shell profiles or
write to global locations such as `/usr/local/bin`.

Local development scripts install a separate `tutti-dev` command so developer
shells can target the development daemon without shadowing a packaged `tutti`
installation.

The state root rules are defined in [Local State Storage](../conventions/local-state-storage.md).

## Desktop-Side Rules

In `apps/desktop`:

- only `main` owns runtime-mode selection and backend endpoint resolution
- only Local transport code bootstraps the managed loopback endpoint
- `main` startup composition assembles `DesktopBackendRuntime` and host services
  before IPC registration
- remote startup waits for the injected enterprise OIDC authentication
  bootstrap, requires `EnterpriseBootstrapVerifier`, verifies the exact backend
  config, and enforces `minimumClientVersion` before window creation
- remote startup composition must inject its enterprise update service; it may
  not silently inherit the Local/public release updater
- Local lifecycle handling waits for managed daemon shutdown before the final
  app quit path continues; the remote runtime does not own assignment VM
  lifecycle through `start` or `stop`
- `preload` exposes typed APIs and narrow transport bootstrap helpers, not
  arbitrary transport policy surfaces or generic relay APIs
- `renderer` consumes typed backend clients, typed business-stream adapters, and typed host capabilities

This means transport changes should not require renderer feature rewrites.

Current acceptable preload bootstrap helpers include:

- the discriminated resolved backend config for Local HTTP or remote Gateway
  access
- resolved terminal stream URL helpers for terminal-specific WebSocket routes
- resolved business-event stream URL helpers for `/v1/events/ws`
- a Remote-only assignment/port/relative-path localhost-preview URL resolver;
  Local preload behavior remains unchanged

## Local Daemon-Side Rules

In `services/tuttid`:

- server setup binds a loopback TCP listener
- the daemon writes its actual bound address to the shared listener-info file
- browser-originated requests require the desktop-issued bearer token
- direct daemon startup must provide `TUTTID_ACCESS_TOKEN`; desktop-managed startup generates and injects it automatically
- local HTTP requests keep browser-facing CORS behavior because renderer uses standard `fetch`
- route-local streaming protocols such as terminal and business-event WebSockets should keep their own typed contracts instead of sharing ad hoc frame shapes

## Validation

The repository includes a transport smoke test:

- `pnpm smoke:desktop-transport`

The smoke test starts `tuttid`, reads the listener-info file, probes `/v1/health` through the current managed loopback path, and shuts the daemon down again.

Use this test when changing:

- transport resolution
- daemon listener setup
- desktop transport client behavior
- local state path derivation

This smoke test verifies Local mode only. Public unit coverage proves that
Remote GET/HEAD REST retries are bounded, abortable, prefix-confined, gated by a
fresh main runtime-config/authorization check, and never applied to mutations.
A focused integration regression also runs the production desktop typed client
in a subprocess that trusts only the public synthetic fixture certificate,
sends its GET to a real loopback HTTPS server, receives one `503`, waits through
the production minimum backoff, re-reads main-owned runtime config, and then
decodes the second successful response without a daemon bearer header. This is
paired with a real-HTTPS negative case where a changed assignment identity on
that re-read prevents the second network request. This is client/TLS transport
evidence, not a production Gateway, cookie-jar, public-PKI, proxy, or HTTP/2
test. Public coverage also proves that a failed ticket request reuses its
uncertain idempotency/correlation identity while resolving a new URL, a success
rotates that identity, disposal during ticket resolution cannot create a late
socket, event-stream disposal ignores queued socket callbacks, and runtime/OIDC
invalidation blocks normal renderer REST and late main-process
REST/ticket/preview results. Preview unit coverage also rejects foreign
assignments, invalid ports, traversal/absolute paths, missing capability, and
resolver URLs outside the configured prefix. A
real-Electron Remote composition smoke now returns strict public ticket/receipt
envelopes for both automatic event reconnect and terminal attach, so the
preload/IPC/main/WSS path exercises receipt decoding and scope validation rather
than only the URL-only migration path. A
Remote-only contribution test also fixes its capability gate, single-instance
launch contract, port parsing, stale-request suppression, and image-snapshot policy. A
production remote implementation still needs private contract tests for authenticated bootstrap,
ticket scope and replay, authenticated port proxy routing, preview-ticket
expiry/replay, Gateway closure of existing sockets, assignment binding, forced
upgrade, group/offboarding detection, and revocation within the Enterprise
Sandbox acceptance window.
