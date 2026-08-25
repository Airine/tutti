# Enterprise Sandbox

Status: architecture target with implemented public-repository primitives;
private services and production evidence are still required

## Purpose

Enterprise Sandbox is a dedicated enterprise deployment shape for controlled
assignments. It reuses Tutti's AgentGUI, Workbench, terminal surface, file and
diff experiences, and agent runtime mechanics while moving execution,
persistence, model access, source-control access, datasets, and long-lived
credentials into a company-controlled environment.

This document defines the intended trust boundaries and the division between:

- the public `tutti` repository
- a private enterprise control-plane repository
- company-managed Kubernetes, KubeVirt, storage, identity, model, and GitLab
  infrastructure

It also records the limits of the initial VDI proof of concept and the exact
gap between the public-repository landing and a production deployment.

## Product Boundary

Enterprise Sandbox V1 is not yet the complete public Tutti · VM product
described in the root README.

The public Tutti · VM direction describes multi-user Rooms and local agents
whose working state is shared through the cloud. Enterprise Sandbox V1 instead
uses one company-managed assignment VM per user and assignment, with execution
and credentials kept inside the company environment. V1 deliberately delivers
the single-person Sandbox first. Multi-user Room collaboration and delegated
Agent use are a committed V2 architecture layer over that isolation and
execution foundation; App Center, computer-use, and mixed local/remote
workspaces remain outside the current plan.

Keep V1 status and the eventual product identity distinct in code, packaging,
documentation, and release channels. Do not rewrite Tutti · VM marketing as if
the single-person V1 already implemented the V2 collaboration contract.

## Goals

Enterprise Sandbox V1 should provide:

- one isolated assignment per OIDC subject and assignment definition
- AgentGUI conversations and approvals
- Workbench state
- an interactive terminal
- workspace file browsing, previews, and diffs
- GitLab feature-branch and merge-request workflows
- authenticated previews of assignment-localhost ports
- real `docker build`, `docker run`, and `docker compose` inside the assignment
  workspace
- model access through company policy and short-lived assignment identity
- auditable lifecycle, Git, model, dataset, and output-promotion actions

The supported V1 presentation path is the existing Tutti renderer inside a
locally installed, enterprise-branded Electron client. It authenticates to the
Gateway and consumes remote REST/WSS transports; Electron, AgentGUI, terminal,
file/diff, and Workbench UI do not need to run in the VM. VNC/noVNC is retained
only for the early Linux VDI PoC or for a future policy where only pixels may
leave the company environment. It is not the target transport for the custom
desktop client. The OrbStack functional overlay now proves the same seam with
the real local renderer, runner-backed terminal, fixed-workspace Git/process
routes, and a private runner TLS 1.3/mTLS handshake. The checked-in Remote
client overlay now supplies the approved Codex runtime image built from a
digest-pinned base and assignment-scoped LLM token exchange; the live smoke
treats provider readiness and Agent completion as explicit gates rather than
hiding an unavailable provider behind the desktop.

Remote renderer capability projection also applies to rich-text link actions,
not only visible Workbench contributions. Agent and Message Center content may
open assignment Agent sessions when `agent` is granted and workspace file
targets when `files` is granted. It must not recover Local Browser, Issue
Manager, App Center, or Group Chat launchers from an `open-url`, issue, or app
link. Gateway and fixed-workspace path checks remain the authoritative boundary;
the renderer check prevents hidden Local surfaces from becoming an accidental
fallback.

Remote file browsing is projected to exactly one logical root, `/workspace`.
The desktop file manager and Agent `@`-reference source do not expose the
client home directory, Downloads/Desktop/Recent locations, or Local user-project
create/use/delete APIs. Restored file-manager navigation is clamped to that
root before the renderer session is created; the Gateway/daemon still performs
the authoritative path and symlink checks.

Remote startup must not run the Local Tutti-Agent install bootstrap or expose
provider-management/environment setup panels. Assignment provider readiness and
model policy come from the remote target/runner projection; only an explicitly
authorized remote status refresh may be requested from the client.

The design should preserve Tutti Local behavior. Local mode remains a
local-first desktop that starts and supervises its own `tuttid`.

## V1 Non-Goals

The first enterprise version does not provide:

- multi-user Rooms, cross-user live collaboration, or delegated Agent use;
  these are deferred to the committed V2 architecture below
- App Center or workspace app runtimes
- computer-use
- local and remote workspaces in the same running client
- intern-selected repositories, datasets, branches, or model combinations
- a claim that client controls can prevent screenshots or a modified client
  from capturing displayed content

## V2 Collaborative Sandbox

V2 extends, rather than replaces, the V1 assignment boundary. V1 remains the
priority delivery and must reach its single-person security and reliability
gates before multi-user rollout. The V2 core adds Room, membership policy,
replayable real-time events, and delegated Agent leases so multiple authorized
people and their Agents can work in one live context without sharing provider
credentials.

### Core aggregates

- `Room` identifies one collaboration workspace generation, its lifecycle,
  policy version, event sequence, and shared preview namespace. A Room is the
  authorization and collaboration boundary; a Kubernetes node, VM, container,
  Git repository, or WebSocket connection is not a Room identity.
- `RoomMember` binds one OIDC `sub` to one Room and one role. The initial roles
  are `owner`, `editor`, `agent-operator`, and `viewer`; authorization evaluates
  explicit permissions and their policy version rather than trusting a role
  string supplied by a client.
- `RoomEvent` is an append-only, room-scoped envelope with a runner/control-plane
  assigned monotonic sequence, policy version, actor identity, correlation ID,
  event kind, bounded payload, and server timestamp. Snapshots plus replay close
  gaps after reconnect; every sequence after a cursor is an event or an explicit
  typed gap, so clients never infer that a missing sequence represented no work.
- `AgentGrant` records which owner may delegate which policy-approved Agent
  target, maximum capabilities, and policy version. It never contains a
  provider refresh token, CLI home, daemon capability, or raw service
  credential.
- `AgentLease` is a short-lived, revocable use authorization derived from a
  grant. It binds Room, grant, lessor, lessee, Agent target, permitted actions,
  expiry, turn/budget limits, and policy version. A `DelegatedAgentSession`
  binds each launched session and its audit correlation to exactly one active
  lease.

### Authorization and event rules

- Every REST mutation, WebSocket subscription, terminal/Agent input, preview
  request, Git action, and file mutation reauthorizes the current member and
  policy version. Removing a member or revoking a lease closes existing tickets
  and streams; a previously issued URL or session ID is not continuing proof of
  authority.
- Room event publication and durable state mutation use one transactional
  outbox boundary. Gateway replicas may fan out events, but only the
  authoritative room sequence is used for resume, deduplication, and audit.
- Presence, cursor hints, and typing indicators may be ephemeral and lossy.
  Agent timeline changes, prompts, approvals, tool activity, file versions,
  Git/MR state, preview revisions, member changes, grants, leases, and
  revocations are durable replayable events.
- The borrowed Agent continues to execute in its approved owner/company
  environment through the runner boundary. The lessee receives activity,
  diff, and result projections and permitted input/approval controls, never the
  Agent account, CLI home, model token, or daemon capability.

### Shared workspace and preview rules

- V2 provisioning maps a Room to one authoritative collaboration workspace
  generation while preserving assignment-scoped process, credential, quota,
  and audit identities for every member and delegated Agent session.
- File mutations carry a base revision and observed Room policy version. The
  first V2 writer model uses
  optimistic version checks plus bounded file/write leases for non-editor
  tools; stale writes fail with an explicit conflict and never silently win.
  The public `@tutti-os/sandbox-assignment-contracts` package exposes this seam
  as `RoomWorkspaceRevision`, `RoomWorkspaceMutation`, and
  `RoomWorkspaceConflict`; it carries canonical logical `/workspace/...`
  descendant paths and content digests, not raw bytes or VM paths. The private
  Room service remains
  responsible for atomic compare-and-swap, authorization, and durable event
  publication.
  Text-editor CRDT/OT can be added behind the same revisioned event contract,
  but arbitrary shell/Agent writes are not mislabeled as conflict-free CRDT
  operations.
- Shared localhost preview resolves one Room-authorized preview revision through
  the Gateway. All authorized viewers can observe changes, while port discovery,
  process control, and preview mutation remain permission-gated and audited.
- Agent Lease does not imply filesystem write permission. A viewer may be
  allowed to observe a leased Agent, and an `agent-operator` may be allowed to
  prompt it, without either role receiving editor or Git-push authority.

V2 production acceptance must add concurrent-member ordering/replay tests,
role-change and lease-revocation termination within 60 seconds, stale-write and
Agent/Git conflict exercises, shared-preview authorization, cross-Room denial,
and proof that delegated use exposes no long-lived provider credential. These
gates do not block the prioritized single-person V1 acceptance program.

## Security Assumptions

The design assumes authorized source code and data may be displayed on the
user's managed or personal device. A desktop client can reduce accidental
export and make policy violations auditable, but it cannot prevent a camera,
screen capture outside its control, or a modified client from collecting
pixels already displayed to the user.

If a future policy requires that only pixels leave the company sandbox, the
supported solution remains VDI or another server-rendered display boundary.
The custom desktop client is not equivalent to that boundary.

The New API integration requires a private token-exchange ingress that can
issue and revoke short-lived assignment credentials and is contract-compatible
with the required OpenAI Responses and Anthropic Messages streaming and
tool-call semantics. Its deployment is private and distinct from the direct
public New API route: no exchange handler is added to
`https://api.singularity-x.ai:9443`, and the route must not be treated as a
general assignment-control API.

Real nested Docker support is a V1 requirement. Because users must be able to
build and run arbitrary containers, the outer isolation boundary is a KubeVirt
VM rather than a shared Kubernetes pod or a host Docker socket.

## System Overview

```text
company OIDC
    |
    v
enterprise desktop client
    |
    | HTTPS + short-lived user access
    | ticketed WebSocket connections
    v
Sandbox Gateway --------------------> private control plane
    |                                  | PostgreSQL
    | assignment-scoped proxy          | Vault
    |                                  | Kubernetes/KubeVirt API
    v                                  | GitLab broker
assignment VM                          | audit index
  trusted service zone                 v
    tuttid                         company services
    runnerd                          New API
    LLM proxy                        GitLab
    preview proxy                    JuiceFS
    |
    | internal mTLS execution API
    v
  long-lived workspace container
    non-root user
    agent processes
    terminal processes
    git processes
    rootless Docker Engine
      user build/run/compose containers
```

The Gateway authenticates every request and routes it to exactly one
assignment. The desktop never receives the daemon's internal capability token
or service credentials for New API, GitLab, JuiceFS, Vault, Kubernetes, or the
VM runtime.

## Trust Boundaries

| Boundary                   | Trusted responsibilities                                                                                            | Must not be trusted with                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Enterprise desktop         | OIDC interaction, secure refresh-credential storage, presentation, capability enforcement, reconnect behavior       | daemon capability, service credentials, arbitrary assignment selection, durable remote content |
| Sandbox Gateway            | OIDC validation, RBAC, assignment binding, minimum-client enforcement, REST/WS routing, short-lived ticket issuance | arbitrary client-supplied upstreams or assignment rewrites                                     |
| Private control plane      | assignment policy, lifecycle, quotas, audit metadata, Kubernetes/KubeVirt orchestration, credential coordination    | user-selected repo/data/model combinations outside policy                                      |
| Assignment VM service zone | `tuttid`, `runnerd`, LLM proxy, preview proxy, internal credentials                                                 | direct user command execution on the VM host                                                   |
| Workspace container        | user terminal, agent, and Git processes within assignment quotas                                                    | VM host, cluster credentials, host Docker socket, writable input datasets                      |
| Rootless Docker children   | real Docker build/run/compose workloads                                                                             | outer cgroup expansion, privileged host mounts, VM or cluster control                          |

Long-lived credentials stay behind the company boundary. The desktop may hold
an OIDC refresh credential only in macOS Keychain or Windows DPAPI-backed
storage. Access tokens should be short-lived and kept in memory when practical.
Remote content must not be deliberately persisted in desktop caches, logs,
SQLite databases, update metadata, or crash dumps. The fixed Enterprise entry
installs its crash-data policy before importing the private product module: it
makes both Electron and process crash-reporter startup permanently fail, points
`crashDumps` at a process-temporary directory (`0700` on POSIX; inherited
per-user temp DACL on Windows), removes stale
policy-owned directories on the next start without deleting a directory whose
recorded owner PID is still live, and removes the active directory on quit.
This prevents accidental minidump capture or upload; native operating
system crash reporting and production endpoint hardening still require
platform acceptance. Other crash-reporter parameter APIs are not a capture
path because the reporter can never be started; the policy deliberately avoids
freezing Electron's entire module object.

## Desktop Runtime Contract

The desktop runtime has two explicit modes:

```ts
type DesktopRuntimeMode = "local" | "remote";
```

### Local Mode

Local mode keeps the existing behavior:

- Electron main creates a per-run daemon capability.
- Electron main starts, monitors, reconnects to, and stops local `tuttid`.
- The renderer uses the managed loopback backend.
- The desktop may install or repair the local `tutti` CLI shim.
- Local host file, clipboard, App Center, computer-use, and provider setup
  capabilities continue to follow their current product policy.

### Remote Mode

Remote mode uses an assignment-scoped backend configuration equivalent to:

```ts
interface RemoteBackendConfig {
  assignmentId: string;
  apiBaseUrl: string;
  wsTicketUrl: string;
  previewBaseUrl: string;
  capabilities: readonly RemoteDesktopCapability[];
  minimumClientVersion: string;
  schemaVersion: 1;
  watermarkText: string;
}

type RemoteDesktopCapability =
  | "agent"
  | "files"
  | "git"
  | "merge-request"
  | "preview"
  | "terminal";
```

The exact TypeScript definition in the landing code is authoritative. This
document records its security meaning:

- `assignmentId` is assigned by the control plane, not chosen by the user.
- `apiBaseUrl` identifies the Sandbox Gateway, never an assignment daemon
  address.
- `wsTicketUrl` issues short-lived, assignment- and route-scoped WebSocket
  tickets.
- `previewBaseUrl` identifies the authenticated preview boundary.
- `capabilities` accepts only the six typed V1 values above. Unknown values,
  missing fields, extra fields, and a schema version other than `1` fail
  closed.
- `minimumClientVersion` is compared with the installed desktop version before
  any assignment window opens.
- `watermarkText` is verified bootstrap data projected into every remote
  window; it should identify the user and assignment without embedding a
  credential.

The public desktop now validates and copies this exact contract, projects
capabilities into main, preload, and renderer composition, requires a remote
bootstrap verifier, enforces the minimum-version check, enables Electron
content protection, selects a dedicated sandbox-compatible Remote preload, and
installs a persistent per-window watermark overlay. Its reusable authenticated
bootstrap client sends the main-process OIDC access token only to a
compile-time-pinned HTTPS Gateway prefix, accepts an exact schema-v1 response,
and requires the API, ticket, and preview URLs to be the canonical paths for
the returned assignment below that same prefix.
Those are client primitives, not proof of authorization: the private product
must implement signed or authenticated bootstrap verification, authoritative
Gateway policy, the internal signed update source, and the policy that
constructs watermark text. Public bootstrap forces Remote update policy to
`auto`, rejects disabled, unsupported, failed, or non-automatic updater state
before starting the authenticated Remote runtime, and does not let renderer or
remote preference events reconfigure that policy. It requires an initial
update check to settle within 30 seconds and accepts only `stable` + `auto` with
a fresh `checkedAt` and a settled status (`available`, `downloading`,
`downloaded`, or `up_to_date`). `idle`, a hung check, a stale timestamp, and a
raw check failure all fail closed before `backendRuntime.start()` or window
creation. A subscribe-before-snapshot runtime guard then permits `checking` for
at most two minutes after a fresh successful check and requires a new
successful check at least every four hours. A later error, stale or
unsupported/unknown status, channel drift, or policy drift synchronously
invalidates the Remote authorization lease as `update_readiness_failed`; a
later healthy state cannot restore it. The normal stream, window, and in-memory
session cleanup path isolates resource and diagnostic failures so one broken
cleanup cannot skip the rest. Local update behavior is unchanged and does not
create the guard.

Packaged and Remote bootstrap also rejects high-risk Electron, Chromium, V8,
proxy, certificate, logging, inspector, extension, cache/profile, updater-test,
and Node environment/command-line inputs before Electron becomes ready. The
runtime mode, Remote capability set, and watermark accept exactly one
main-owned product argument, so a later duplicate cannot override verified
bootstrap policy. This is client hardening rather than an authorization
boundary; the Gateway must still reject every unauthorized request.

In remote mode the desktop must not start local `tuttid`, start an Agent CLI,
install a CLI shim, discover providers from the client machine, or treat local
paths as assignment paths.

Remote bootstrap is an enterprise product configuration, not a normal runtime
`TUTTI_*` environment override. Remote composition refuses to start without an
injected `EnterpriseBootstrapVerifier`. This repository provides the
origin/path-pinning authenticated client primitive and a synthetic Gateway
implementation of `GET /api/v1/desktop/bootstrap`, but it does not provide the
company endpoint configuration, signing key, policy source, or production
verifier. The public packaging seam accepts one absolute,
regular build-time product module, bundles it into the ASAR, and selects a
fixed Enterprise product main; it is not a channel for runtime configuration or
secrets. Production modules must receive assignment configuration from a
signed enterprise configuration or authenticated bootstrap response.
An injected backend factory must also declare its bootstrap runtime mode.
Remote declaration requires enterprise authentication before the factory is
called, selects discard-only logging before any runtime work, and is checked
against the constructed runtime before config, startup, or window creation.
The Electron product main registers the fixed privileged asset scheme
synchronously before any product-module wait, statically imports
`bootstrapDesktopApp`, and loads the private module through a 15-second,
fixed-error boundary before passing its synchronous composition factory to
`bootstrapEnterpriseDesktopApp`. It requires the `tutti-enterprise` callback
scheme. `electron-builder.enterprise.yml` supplies a distinct app ID, name,
executable, protocol, output root, and hardened macOS entitlements. Enterprise
package variants isolate `out-enterprise` from Local `out`, omit Local builtin
apps, `tuttid`, the CLI, Browser MCP, the Claude sidecar, Local preloads, and
their post-pack vendoring hook. The Enterprise-only post-pack hook replaces
Electron's permissive macOS transport defaults before signing. A compile-time
edition resolver uses the isolated renderer root consistently for window load,
file containment, and `tutti-asset:` lookup. Rollup rejects Local privileged
main-process modules and static or dynamic `child_process` imports; the Remote
host uses a no-local-file-dialog service and an explicit Remote-only IPC
registry. A post-package Linux x64/macOS/Windows verifier checks fixed ASAR
paths/metadata, exactly the workspace and no-bridge preview Remote preloads,
fuses, resources, target identity, and every main/preload/renderer JavaScript
asset for fixed service/daemon credential-channel markers through an AST-backed
gate, including private-key PEM headers; renderer HTML must also contain no
inline script content. Linux requires one exact executable ELF64 x86-64
AppImage plus the adjacent unpacked executable and ASAR; the platform-specific
checks also cover macOS ASAR-integrity/ATS/code objects and PE/blockmap without
treating that as runtime evidence. Windows layout resolution also requires a
non-empty regular `resources/elevate.exe`, rejects symlink chains, and exposes
only the exact installer/main/elevation-helper paths to a separate native
signature verifier. The native Windows x64 signed variant uses its own ignored
output root and requires a pinned product-module digest, private certificate
input, and exact expected signer SHA-1/subject. Its builder overlay forces
SHA-256 signing through a fixed DigiCert RFC 3161 timestamp service, and its
packaging wrapper forces JavaScript/native debug-command tracing and competing
generic certificate variables empty while the certificate password is present;
using present keys also prevents electron-builder's late env-file load from
refilling them. It drops the PFX path/password before layout and signature
verification, which retain only expected public signer pins. The
Authenticode gate requires `Valid` signatures, Code Signing and Time Stamping
EKUs, a timestamp certificate, and clean signer/timestamp chain builds for all
three artifacts. This is a public release seam, not installer, updater,
SmartScreen, or deployed company-client evidence.
The static marker gate detects explicit known credential entrypoint names; it
does not identify arbitrary embedded secret values, computed names, or secrets
delivered by a private protocol. Private release provenance/secret scanning and
the deployed no-credential acceptance suite remain mandatory.

### OIDC And Local Credential Handling

The public desktop provides reusable Authorization Code + S256 PKCE session
orchestration. It generates `state`, `nonce`, and a verifier, checks callback
state and the exact callback URL, passes the expected nonce to the main-owned
verified-token client, keeps the short-lived access token in memory, restores
or rotates a refresh credential bound to the verified OIDC `sub`, routes
custom-protocol callbacks through
first- and second-instance startup, and deletes the local refresh credential
during logout. A safe-storage adapter encrypts the refresh credential before
a bounded, handle-validated, synced atomic file replacement; Electron
`safeStorage` uses the platform credential protection backed by Keychain on
macOS and DPAPI on Windows. Linux PoC composition accepts only reported
libsecret/KWallet backends and rejects `basic_text`, `unknown`, or a missing
backend API before opening the browser. A packaged custom-protocol callback
also fails startup when Electron cannot register its required scheme; HTTPS
callback composition does not register a local protocol.

`createElectronEnterpriseDesktopAuthentication` is the public main-process
composition for those primitives. It accepts only company OIDC configuration
and an injected token client, loads Electron's real `safeStorage` and
`shell`, and resolves then pins `app.getPath("userData")` only when
authentication first touches the credential store. This preserves
bootstrap-time user-data path selection, prevents later path drift from
stranding a credential during logout, and prevents callers from supplying a
credential directory. The refresh credential is stored under
`enterprise-credentials` using a hashed filename, separately bounded
plaintext/ciphertext/Base64 forms, regular single-link file checks, atomic
replacement, sync, and restrictive POSIX ownership/permissions.
`createElectronEnterpriseDesktopAuthenticationFromRuntime` is the synchronous
entrypoint variant for a main process that already imported Electron. Private
enterprise product code must use that variant during pre-ready composition;
the asynchronous loader remains useful only where privileged schemes have
already been registered safely.
The encrypted plaintext is a reserved-magic, canonical V2 envelope containing
`{ contextHash, refreshCredential, subject, version }`. Its domain-separated
context hash binds the exact issuer, client ID, canonical token/revocation
endpoints, and product credential namespace; the same context derives the
logical storage key. This keeps an ID-token-less refresh bound to the original
subject while preventing a copied or rollback V1 credential from being sent to
a newly configured provider. V1, future, malformed, or context-mismatched state
is deleted without refresh/revocation traffic and requires interactive
reauthentication. The token client must provide revocation; the IdP must enforce
refresh rotation, reuse detection, and token-family revocation. Access tokens
remain memory-only.
If platform encryption is unavailable,
`prepare()` fails before an authorization browser can open. Ciphertext deletion
still works if Keychain or DPAPI later becomes unavailable, so logout can
remove local refresh state while failing closed on the remaining cleanup error.

Concurrent access-token requests coalesce onto one refresh, while interactive
authorization and refresh are mutually exclusive. Direct reauthentication is
refused while active or stored authorization exists; callers must complete
logout first, and a code exchange remains interactive-in-flight across logout
until its tracked cleanup settles. The external-browser handoff is registered
with the same cleanup barrier before its first await. Every refresh has one
session-level deadline, armed before waiting on the serialized credential
store and capped at 60 seconds. Deadline expiry increments the authorization
epoch and emits local invalidation before aborting or rejecting the caller.
Injected token clients and credential-store load/purge/save operations receive
that abort signal. Deadline cleanup does not trust cancellation: it independently
revokes the already-known source token family and deletes the current and legacy
local keys without queuing behind a possibly poisoned store operation. Both
steps are bounded, and any failure is retained as the fixed
`OIDC authorization cleanup failed.` result for current and later cleanup
waiters. The raw refresh receives one additional bounded compensation-observation
window. A never-returning token refresh cannot hold cleanup forever after its
source family is revoked and local state is deleted; a never-returning credential
save is instead a cleanup failure because it could still commit. Every refresh
deadline installs a process-lifetime restart latch, including when logout has
already won, so the same process cannot reauthenticate through a poisoned
credential queue. A late source or rotated credential that does return is
rejected, revoked, and deleted rather than becoming active. Credential-store
mutations remain serialized during ordinary rotation. An authorization epoch
prevents a late refresh or authorization code exchange from restoring
authorization or deleting a newer credential.
The complete code exchange, token acceptance, and late-credential cleanup are
registered before their first asynchronous step, so the logout barrier cannot
finish before a late issued credential is handled. On a terminal refresh or
token-acceptance failure, both the source refresh credential and any distinct
issued/rotated credential are sent through the mandatory revocation client.
Concurrent revocation of the same credential is coalesced by a session-local
SHA-256 fingerprint; the raw credential is not retained as a map key, and the
entry is removed after settlement so an explicit retry remains possible.
Boundary failures expose only stable session errors and do
not retain raw provider, token-client, or secure-store errors. Logout and
terminal refresh failure emit synchronous local invalidation before awaiting
credential deletion or IdP revocation. The enterprise entrypoint binds that
signal to a monotonic Remote runtime lease, and application exit waits for the
registered cleanup barrier without turning routine quit into logout.

Logout itself is single-flight and does not join the ordinary credential-store
queue. It first takes a bounded source snapshot, then runs bounded token-family
revocation and local deletion, so deletion cannot turn a real source into a
false `null` load and an abandoned rotation cannot block logout forever.
Snapshot/deletion/revocation failure also installs the process-lifetime restart
latch. A detached late snapshot may revoke only while its captured logout epoch
is still current, so it cannot revoke a credential installed by later state.
Authorization cleanup waits also have a fixed deadline; a hung browser handoff,
code exchange, or injected store is reported as the same stable cleanup error.

When enterprise authentication is present, Electron main adds an explicit
**Sign Out and Quit** command to the native application menu on macOS and the
File menu on Windows/Linux. The command is single-flight: it invokes OIDC
logout, waits for the already-registered authorization cleanup barrier, and
only then requests application quit. The entire command also has a 60-second
hard deadline, after which it records a fixed timeout and exits the already
invalidated Remote client rather than hanging on an injected dependency.
Credential deletion or IdP revocation failures are recorded through the
main-process logger but still fail closed by exiting. The renderer never
receives a logout or credential-management bridge.

Every public Remote config, main-process REST, and WebSocket-ticket operation
preflights the same narrowed `getValidAccessToken()` provider and re-checks its
authorization epoch after asynchronous work. Stop or invalidation aborts
in-flight ticket issuance, rejects late REST/ticket results, disposes main event
streams, prevents new workspace launches, destroys assignment windows, and
closes partition connections before clearing browsing/auth/code/storage/HTTP
cache data. Routine application
quit invalidates runtime transports but does not perform OIDC logout or revoke
the stored refresh credential.

Remote runtime startup additionally requires an abortable, idempotently
clearable renderer-session bootstrap. It uses the main-owned short-lived access
token to establish an assignment-scoped Secure, HttpOnly Gateway session in
that in-memory partition. Ticket clients receive short-lived access only in
their main-process invocation context. Neither value is projected into
`RemoteBackendConfig` or the preload.
Because the packaged renderer is loaded from `file://`, a cookie-backed private
Gateway composition must use `SameSite=None; Secure` (prefer a `__Host-` cookie,
`Path=/`, and no Domain) unless the private product moves the renderer and
Gateway onto a verified same-site origin. Assignment-specific in-memory
partitions, exact credentialed CORS, request-route confinement, CSRF-safe
mutation design, and authoritative Gateway authorization are mandatory
compensating controls; `SameSite=None` is not itself an authorization boundary.

Runtime stop invalidates and aborts synchronously, starts a serialized cleanup,
waits for any in-flight bootstrap to settle, and then performs a final cleanup.
The post-bootstrap authorization check also cleans before rejecting. Cleanup
must therefore remain safe to call repeatedly; this ordering prevents an
uncancellable late cookie commit from surviving an earlier cleanup.

The public `createEnterpriseOIDCTokenClient` implements the standards-based
public-native-client portion without discovery or a client secret. Its trusted
configuration explicitly supplies issuer, client ID, token endpoint, JWKS URI,
and mandatory revocation endpoint. Endpoint traffic is HTTPS-only, cookie-free,
no-store, no-referrer, no-redirect, timeout bounded, and response-size bounded.
ID tokens accept only `RS256`, `PS256`, or `ES256`; verification pins the JWKS
key by `kid` plus algorithm/key usage, rejects token-supplied keys and private
JWK or certificate-chain material, and validates signature, exact
issuer/audience/authorized party, subject,
expiration/not-before/issued-at, authorization nonce, and optional `at_hash`.
JWKS is cached for a finite interval and an unknown key ID triggers at most one
refresh in that verification attempt. The Electron browser handoff requires
each generated OAuth parameter exactly once and permits only endpoint extension
parameters already present, unchanged, in trusted configuration. Access tokens
remain opaque and never provide client-side authorization claims. Refresh
without a new ID token uses the stored subject binding; refresh with an ID token
must verify the same subject before credential rotation is committed. Provider
bodies and tokens are not included in surfaced errors.

The checked-in functional Enterprise product module pins the company Casdoor
endpoints and uses the registered public `tutti-enterprise-desktop` client:
`https://sso.singularity-x.ai/login/oauth/authorize`,
`/api/login/oauth/access_token`, and `/.well-known/jwks`. The registration
procedure is
[`tools/enterprise-sandbox/identity/register-casdoor-desktop-client.sh`](../../tools/enterprise-sandbox/identity/register-casdoor-desktop-client.sh):
it derives interactive provider settings from the approved Casdoor application,
fixes `tutti-enterprise://oidc/callback`, enables Authorization Code plus
refresh grants, sets a 15-minute access token and 30-day refresh window, and
keeps the desktop a public native client with no distributed client secret.
Casdoor does not expose a per-application `require PKCE` field: an application
whose stored secret is empty also permits an unchallenged authorization code to
be redeemed with an empty secret. Registration therefore stores a random
256-bit server-only enforcement marker that is never returned to or embedded
in the desktop. Casdoor accepts an S256-challenged code without that marker but
requires it for an unchallenged code, making missing PKCE fail closed. The
procedure preserves a previously installed strong marker and validates its
result without printing the marker. A Casdoor upgrade must pass both the
ordinary S256 flow and a negative no-challenge exchange test before rollout;
this implementation-specific enforcement is not inferred from client behavior
alone.

Casdoor's discovery document does not advertise an OAuth RFC 7009 revocation
endpoint. Its `/api/sso-logout` endpoint is therefore configured only through
the explicit `casdoor-sso-logout` token-client mode, never as generic refresh
token revocation: the desktop uses its memory-only access token (or obtains one
from the current refresh family) and invokes the full Casdoor SSO logout. This
is deliberately broader than a client-local logout and invalidates that user's
Casdoor sessions/tokens. It does not replace the Gateway's authoritative
group, RBAC, assignment, or offboarding checks, nor does it prove the
60-second offboarding acceptance gate.

### Gateway-Only Access

All remote business traffic follows:

```text
renderer -> Sandbox Gateway -> assignment tuttid
```

Electron main remains responsible for OIDC refresh credentials and native
policy, but it must not become a second business core or a generic daemon
relay. The Gateway re-authenticates and re-authorizes requests rather than
passing a client-provided daemon capability through to the VM.

Renderer REST requests use only the short-lived HttpOnly Gateway session
established by the trusted main-process bootstrap. The private implementation
must scope that cookie to the Gateway/assignment, use Secure/HttpOnly host-only
attributes and the renderer-compatible SameSite policy above, and make exchange
plus cleanup abort-safe. Because Electron applies a partition's `webRequest`
listener to main-process `session.fetch()` as well as renderer requests, the
closed egress policy must explicitly permit only the assignment-scoped
`POST /desktop-session` exchange route needed to renew this cookie; no renderer
credential is exposed by that exception.
The public renderer transport forces no-store, credentialed, no-redirect
requests below the assignment API prefix. It retries only GET/HEAD network
failures and the closed `408/425/429/502/503/504` status set, with at most three
attempts and bounded exponential/`Retry-After` delay. Before every replay it
re-reads main-owned runtime config; authorization loss or any assignment/API/
policy drift stops the request. Mutation methods are never replayed without an
authoritative idempotency contract.
The desktop request filter does not treat an API hostname or base path as an
HTTP allowlist. It rejects ambiguous/double-encoded paths, binds every workspace
route to the configured assignment, and admits only a closed method/route set
for core workspace bootstrap plus the advertised Agent, terminal, files, and
read-only Git capabilities. App, account, CLI, upload, provider-action,
terminal `/ws`, and Git-patch routes remain denied. The preview prefix accepts
only `GET`/`HEAD` Chromium image requests, while WSS still requires an exact
main-issued ticket URL. Preview matching runs before API matching, so an equal
or broader preview prefix fails API traffic closed; production configuration
should keep the two route spaces non-overlapping. This is defense in depth; the
private L7 Gateway still authorizes method, route, identity, assignment, query,
and body on every request.

The Gateway binds the authenticated OIDC `sub` to the assignment on every
request. A path, header, or request body containing a different assignment ID
must not change that binding. Desktop bootstrap takes no caller-selected
assignment ID: the Gateway resolves exactly one active assignment from `sub`
and returns only its client-safe `RemoteBackendConfig`; zero or ambiguous
matches fail closed.

### Ticketed Remote Streams

Remote business-event and terminal WebSockets use tickets rather than durable
bearer tokens in WebSocket URLs:

1. The desktop requests a ticket from `wsTicketUrl` using its current
   short-lived Gateway access.
2. The Gateway checks the OIDC session, assignment state, route, capability,
   and minimum client version.
3. The Gateway returns a single-use, short-expiry ticket scoped to one stream.
4. The desktop connects to the returned URL.
5. Reconnect obtains a new ticket and reconciles durable state through the
   normal HTTP read model.

A ticket must not authorize another assignment, route family, or replay after
its expiry. Revoking a user or assignment must close existing sockets and make
new ticket issuance fail closed. The desktop also rejects returned WSS URLs
that contain the main Gateway access token, including repeatedly URL-encoded
forms; only the separate stream ticket may appear in the URL.
The public runtime passes an abort signal into the private issuance client and
replaces private rejection details with a fixed IPC-safe error. Authorization
loss wins over a late rejection. Main registers the validated URL for one local
consumption within 30 seconds; the Remote session request filter denies
unregistered same-origin WSS paths, duplicate issuance, and a second
consumption. The private client must actually bind the abort signal to its
network request, and Gateway contract tests remain authoritative for TTL,
one-shot server consumption, route/assignment scope, and replay denial.

### Remote Capability Policy

Remote V1 allows the assignment-scoped AgentGUI, terminal, files/diffs, GitLab
MR status/create-or-update intent, and authenticated preview experience.

Remote V1 disables or omits:

- local file selection and local folder access
- upload from the client device
- download and drag export
- clipboard transfer of protected content
- printing and PDF export
- shell reveal/open of remote paths
- App Center and workspace app bridges
- Local external-session import, Tutti Local account, and community-feedback
  chrome
- computer-use
- production DevTools

Enforcement must exist at the Electron main/preload boundary as well as in
renderer composition. Hiding a button is not a security boundary. The public
Enterprise composition owns a `remoteContentProtection` policy input. Remote
windows default it to enabled; an explicitly configured product may disable it
for screen-shared evaluation without changing Gateway authorization, export,
clipboard, print, file, or display-capture permission boundaries. Production
products should retain the default because the switch is only best-effort
pixel-capture hardening, not a substitute for VDI or a server-side trust
boundary. The public
landing projects `agent`, `files`, and `terminal` into Workbench registration,
keeps Local-only Browser/App Center/Issue Manager contributions absent, gates
terminal ticket creation in both main and preload, and keeps preview-origin
network access closed unless `preview` is present. When it is present, the
Remote preload exposes only an assignment/port/relative-path preview resolver;
main validates the request and returned URL around a main-only authorization
epoch before an injected private resolver sees the short-lived access token.
Nested encoding cannot reinterpret a path as traversal, and the resolved URL
cannot carry that access token back to preload.
Remote AgentGUI uses the exact server target projection instead of its Local
static-provider fallback. It also disables the external-session-import runtime
capability and omits the Local scan prompt/wizard, Local account menu, and
community-feedback entry from both workspace and detached Agent surfaces.
The fixed-assignment composition may omit the Local-only user-project reader.
In that case the daemon projects an empty user-project section set rather than
failing the whole session-section request; assignment-scoped pinned sessions
and conversations remain available. This keeps Local project discovery out of
the Remote trust boundary without degrading the native AgentGUI session rail.
Agent host, file-manager,
file-reference, and file-preview adapters also check `files` immediately before
calling the Gateway, so an omitted contribution cannot be bypassed by invoking
the service directly. The workspace window also sets the shared file-preview
policy to render remote HTML as escaped text instead of creating an active
`srcdoc` iframe; this covers File Manager and AgentGUI reference pickers, whose
child documents would otherwise bypass top-document clipboard, file-picker,
drop, script, and print guards. The `git` and
`merge-request` values are typed policy inputs. `git` gates a Remote-only
Workspace changes panel that reads a bounded, non-cacheable snapshot through
the typed `tuttid` client; the request contains only the authenticated workspace
ID and cannot select a repository, ref, or daemon physical path. The view keeps
staged and unstaged patches separate, lists only names for untracked files, and
renders patch content as text without clipboard, download, local-open,
persistence, polling, logging, or analytics paths. This workspace snapshot is
not a GitLab MR diff and is not an approval authority. `merge-request`
separately gates a Remote-only Workbench panel, renderer service, and runtime
IPC for status plus one server-owned create-or-update intent. The mutation
request contains only the authenticated assignment ID; main generates a UUIDv4
idempotency key for each user action. Project, source branch, target branch,
title, and GitLab credentials cannot be selected by the renderer. The public
runtime contains no default Gateway MR route, HTTP method, or wire schema;
advertising the capability without both private status and ensure clients fails
during construction. Each injected client receives the current main-only access
context and returns `unknown`, after which public main rechecks the authorization
epoch, validates the assignment and exact desktop DTO fields, normalizes
status/link values, and rejects returned URLs that expose the token. The
injected clients receive an authorization-scoped abort signal, raw private
rejection details are replaced by fixed renderer-safe errors, and the mutation
is never automatically retried by the public desktop. Concrete broker behavior,
committed branch/MR diff, and the private Gateway route remain private product
work. Public `preview` plumbing includes a typed renderer launcher, injected
resolver client, Remote-only Workbench panel, and main-owned interactive
preview window. Every open or refresh resolves a new authenticated URL, but the
URL stays in main and IPC returns only completion. Assignment JavaScript runs
in a separate `sandbox: true` WebContents with a dedicated self-contained
preload that exposes no Tutti or Electron bridge, a per-assignment non-persistent
partition separate from the workspace renderer, a fixed watermark, and no
DevTools, popup, download, permission, clipboard, drag/drop, print, local file
picker, context menu, OS spellcheck, display capture, local device grant,
WebRTC, WebTransport, object, worker, or child-frame surface. Main
restricts HTTPS/WSS requests and navigations to the configured preview prefix,
adds no-store/referrer/permissions/CSP response policy, and destroys and clears
the preview on close or authorization cleanup. The preview CSP deliberately
admits same-prefix inline, eval, and blob scripts
because arbitrary development servers commonly require them; it is defense in
depth, not the assignment-code trust boundary. Prefix-scoped session request
filtering, the no-bridge sandboxed preload, and the private Gateway's assignment
and port binding remain authoritative. The private preview resolver receives
the same abort boundary; rejection bodies or errors containing
main-only credentials are never forwarded over IPC, and authorization loss
wins a late failure.
An assignment page is never embedded in a workspace child iframe: child
documents would not inherit the workspace guards. The dedicated preview
WebContents is not the Local Browser or an arbitrary URL opener. This public
client still does not provide the private authenticated assignment-port proxy,
ticket issuance/revocation, or root/egress enforcement.
The checked-in Docker simulation now supplies a non-production reference for
that seam: Gateway issues a short-lived assignment/port ticket and sends the
request to runnerd, which validates the assignment/port headers and dispatches
to its server-configured workspace-network target host. The fixture target is
`preview-fixture`; production binds the same seam to the workspace container.
The ticket is carried in a same-prefix HttpOnly cookie and revoked with the
desktop session. This proves port-aware runner dispatch, but deliberately does
not claim a real VM workspace process, HMR runtime, or egress enforcement. The
runner also contains a production-shaped `assignment-containers` mode: it
resolves the unique running assignment-labeled workspace container's private
Docker IP for each request and rejects missing or ambiguous targets. The
reference Kubernetes overlay does not enable that mode because its DinD
network namespace is intentionally not the production workspace network.

Remote windows receive verified bootstrap watermark text, a minimum-client
check, content-protection primitives, assignment-scoped in-memory sessions,
and dedicated `sandbox: true` workspace and preview preloads. Both preloads are
self-contained entries that import only Electron at runtime. The workspace
preload exposes no local
filesystem, file-picker, clipboard, preview-cache, wallpaper, developer-log,
computer-use, Browser, arbitrary URL opener, or workspace-app bridge. Its one
localhost-preview method accepts only assignment, port, and relative path. The
Local preload and Local window policy remain unchanged. Window allocation
itself requires a live authorization guard; packaged `file:` containment
resolves existing symlinks.
Every child-frame creation/navigation is a fatal Remote window policy
violation, while request filtering and renderer CSP independently deny
subframes, objects, and workers. The workspace CSP limits connections to the
assignment API/WSS endpoints; the separate preview session admits only its
configured HTTPS/WSS prefix. Main blocks preconnect and DNS-prefetch
hints, disables non-proxied WebRTC UDP, and preload removes WebRTC/WebTransport
constructors. Both sessions install explicit permission-check/request,
device-permission, and display-media denials with the native macOS display
picker disabled. File-input protection also covers `label[for]`, nested-label,
and Enter/Space keyboard activation rather than only direct input clicks; both
the isolated preload and main WebContents suppress context menus. An authoritative permitted
assignment API `401` (including the typed main-process Tuttid client path)
invalidates the shared main authorization lease synchronously; `403`, preview,
foreign-assignment, and non-API responses do not.
Remote main logging is discard-only, renderer analytics never uses assignment
`/v1/track`, and runtime stop aborts/clears the main-owned HttpOnly renderer
session. The main runtime renews the assignment session before its short-lived
access token expires without clearing the renderer partition, and macOS
activation renews that session before restoring or recreating the primary
window; Dock activation must never leave a live process with no visible window.
Loss of mandatory updater readiness also invalidates that same lease
and destroys Remote windows; this guard observes only the public update state
and does not prove a signed feed, installer liveness, or successful silent
installation. A modified client can still remove these controls, and OS
crash-dump behavior, a concrete forced-update flow, hostile-client testing, and
platform-specific verification remain production gaps.

The General-settings `agent.env_issue_reported` action is the one exception to
the Remote analytics block, and remains consent-gated and best-effort. The
client sends only the explicit environment contract (CLI/adapter versions and
paths, bounded endpoint/proxy fields, reachability booleans, and provider
status); account email, prompts, responses, tokens, and raw logs are excluded.
The main process binds the report to the authenticated assignment and sends it
to the private Gateway diagnostics route, which persists a control-plane
`agent` audit record. Remote clients never send this report to Tutti's public
`/v1/track` endpoint.

## Private Control Plane

The enterprise control plane is a separate private service with a small
administrative console. It uses PostgreSQL for durable domain state, Vault for
credential coordination, OIDC RBAC for users and administrators, and the
Kubernetes/KubeVirt API for runtime lifecycle.

### Assignment Policy

An assignment binds at least:

- assignment ID
- OIDC `sub`
- GitLab project and target branch
- allowed sandbox branch prefix
- workspace image digest
- JuiceFS dataset and immutable version
- model allowlist
- CPU, memory, PID, disk, and runtime quotas
- LLM request/token/spend quotas
- client capability policy
- retention policy

Interns do not freely combine repositories, datasets, models, or resource
profiles. An administrator or assignment owner creates and authorizes that
combination.

### Lifecycle

The control-plane state machine is:

```text
draft
  -> provisioning
  -> ready/running
  -> paused
  -> closed/retained
  -> deleted
```

Lifecycle commands carry both an idempotency key and the assignment version
observed by the caller. The control plane compares that version atomically with
the state mutation; checking only the state is not sufficient because a
`running -> paused -> running` ABA sequence can return to the same state. The
action table is source-state specific: `start` is valid from `ready`, while
`resume` is valid from `paused`, even though both result in `running`.

The caller supplies only correlation/request identifiers. OIDC subject,
assignment binding, runtime session, and occurrence time are authoritative
server fields and must not be accepted from an untrusted client as audit facts.

For every retryable action, the service stores a server-generated fingerprint
of the normalized authorized request with its result. Repeating the same key
and fingerprint returns the original result with a replay receipt. Reusing the
key for another fingerprint fails as a conflict. Repeated start, pause, close,
ticket, merge-request, and output-promotion requests therefore do not create
duplicate resources or side effects.

Administrators can preallocate, start, pause, close, inspect audit metadata,
and approve output promotion. Users cannot bypass assignment policy by calling
the VM or Kubernetes API directly.

The public `@tutti-os/sandbox-assignment-contracts` package defines strict V1
transport-neutral envelopes for lifecycle commands plus assignment-scoped
one-shot WebSocket tickets, policy-derived merge-request ensure/status,
revision-bound output promotion, and metadata-only audit pages. Ticket expiry
is capped at 60 seconds; terminal tickets bind a session and optional replay
cursor. MR ensure input contains no client-selected project, branch, title, or
GitLab identity. Output requests are confined to canonical
`/workspace/outputs/...` descendants and a content digest. These envelopes do
not implement private endpoints or authorization; the private control plane
must bind the authenticated subject, persist idempotency atomically, and derive
all repository/dataset targets from current assignment policy.
Every mutating V1 result also carries an `AssignmentEffectReceipt` whose
operation, idempotency key, normalized-request SHA-256, applied/replayed
outcome, audit record, and completion time are cross-validated against the
returned ticket, MR projection, or promotion. A retry with the same authorized
fingerprint returns the original result; a key reused for another fingerprint
is a conflict.
The Enterprise desktop accepts WebSocket issuance only as this exact ticket
plus receipt envelope. A legacy response containing only a WSS URL is rejected:
without the envelope the client cannot bind assignment, channel, terminal
session/replay cursor, policy version, audit identity, or idempotency outcome.
The desktop main process supplies independent UUIDv4 idempotency and caller
correlation values to ticket and MR-ensure clients. It retains an uncertain
identity in memory across a failed retry, rotates it only after the returned
effect validates, coalesces concurrent calls for the same effect scope, clears
it on authorization invalidation, and bounds pending effect scopes to 64. This
narrows response-loss duplication but does not replace the private service's
durable receipt store.

## Assignment VM

Kubernetes provides a dedicated VM node pool with KubeVirt, JuiceFS CSI, Vault
integration, signed image policy, and image prewarming. Each user/assignment
pair receives one VM.

The VM service zone runs:

- `tuttid` for assignment business state and HTTP/WS behavior
- `runnerd` for process and PTY execution
- an LLM proxy for New API credential exchange, policy, and audit correlation
- a preview proxy for assignment-localhost ports

User commands do not execute directly in the VM service zone. `runnerd`
launches agent, terminal, and Git processes in one long-lived workspace
container.

The workspace container uses:

- a signed, read-only base image
- a non-root user
- cgroup v2 resource controls
- seccomp and a restricted capability set
- PID, CPU, memory, and disk quotas
- no `hostPath`
- no host networking
- no Kubernetes service-account token

## Runner And Nested Docker

The public repository defines a protocol-neutral
`packages/execution/backend` Go contract for process and PTY start/attach,
input, resize, signal, stop, replay, output, and exit behavior. The Agent daemon
adapts its `ProcessTransport` to `executionbackend.ProcessStarter`; the terminal
service adapts `PTYStarter` and `PTYAttacher`; and the Agent service has explicit
Local and assignment-bound Git use-case backends. Tutti Local keeps the Local
adapters.

The public assignment-bound adapters fail closed on a mismatched assignment or
escaping logical cwd and never fall back to Local execution. They cover:

Fixed daemon composition recognizes only package-owned process, Git, terminal,
and provider-probe adapters, then compares their immutable assignment/logical
root bindings. Public functional or descriptive marker interfaces are not
accepted as provenance, so an arbitrary host implementation cannot self-mark
itself runner-backed. The concrete clients behind those adapters remain trusted
private mTLS dependencies.

- Agent provider process start and streamed lifecycle through
  `NewRunnerProcessTransportWithConfig`, which independently binds the
  assignment logical root and rejects non-canonical or cross-root cwd values
  before invoking the runner client. Each provider-process incarnation uses a
  distinct canonical launch generation as its execution runtime-session ID and
  idempotency key; the returned exact opaque process ID remains available only
  through a trusted Go connection identity
- an Agent process-attach scaffold that maps the assignment, launch generation,
  exact opaque process ID, and replay cursor to `ProcessAttacher`, preserves
  authoritative sequences, and fails closed on missing/regressed frames
- a fixed-assignment Agent process lifecycle journal that writes a `reserved`
  row before runner start, activates it with the exact opaque process ID before
  exposing the connection, checkpoints every authoritative sequence before
  delivery, and deletes the row only after persisting an explicit exit frame.
  The row contains assignment/session/provider/launch/process identity, state,
  cursor, and timestamps only; it excludes command, environment, cwd, prompts,
  output, raw errors, and credentials. A runner start error or malformed result
  retains the reservation because it is not authoritative not-started proof;
  retrying the same launch identity is idempotent and preserves its first
  timestamp
- terminal PTY start, durable attach, write, resize, detach/close, termination,
  output, and exit through `RunnerTerminalExecutionBackend`, whose trusted
  configuration binds the same canonical non-root logical root and validates
  request and runner-returned cwd values. Attach authorizes the assignment,
  runtime-session ID, and exact opaque PTY ID tuple and forwards a cloned replay
  cursor
- Git branch listing, bounded workspace-root staged/unstaged diff reads, patch
  support, and patch application through `RunnerGitExecutionBackend`. Diff
  reads disable external diff and text-conversion helpers, never inline
  untracked or binary content, validate runner-returned logical paths and text,
  and return no partial patch when the configured budget is exceeded. Patch
  application accepts at most 2 MiB of valid UTF-8 without NUL bytes, validates
  its target before Local or runner execution, and normalizes the default target
  to `unstaged`. Client-selected Git working directories accept at most 4096
  bytes of valid UTF-8 and reject NUL or control characters before any backend
  call; the runner then applies assignment-root confinement. Every Git result
  envelope must echo the exact canonical
  assignment ID and cwd from its request before any result payload is inspected;
  cross-assignment or cross-directory echoes fail closed behind the fixed
  operation error boundary

The generic runner execution surface is designed to cover:

- process start and attach
- optional process-generation settlement for crash reconciliation
- stdin writes
- graceful input close
- signal, terminate, and kill
- output and exit frames
- PTY create and attach
- PTY resize and input
- terminal detach and stop

PTY row and column values use the portable inclusive range `1..65535` and are
rejected before any local or runner side effect when outside that range.
Termination is an idempotent, context-cancellable control operation that may
race the single receive loop, another termination, or attachment close; the
service records termination intent without holding its session mutex across
the runner call and commits the winning terminal state only after persistence.

The repository now includes a concrete HTTPS/WSS reference client in
`services/tuttid/service/executionrunner`. It keeps the bearer token in the
Authorization header, derives all paths from the configured runner origin,
validates bounded JSON/base64 frames and monotonic cursors, and implements the
process, PTY, Git, provider-model, and provider-readiness seams. A private
signed image may opt into the fixed composition only through its injected
assignment inputs. The reference client can be given a TLS 1.3/mTLS transport,
and the OrbStack overlay now does so with disposable projected-Secret
certificates. The reference runner also rejects arbitrary interactive process
commands and accepts only the exact fixed Codex Agent command plus the expected
non-secret Tutti routing environment. It re-derives the child environment
instead of forwarding client input, so the runner remains an independent policy
boundary rather than trusting the tuttid manifest alone. Production must
replace those fixtures with Vault-issued assignment identities and runner-side
identity/lease checks. This handshake is not evidence that durable PTY/process
retention, quotas, revocation, or server-side authorization are production
complete.

The Agent attach adapter is not wired as restart recovery. Public fixed
`tuttid` persists the minimal Agent process lifecycle journal in its assignment
SQLite store. On startup it verifies exclusive workspace ownership and lists
any `reserved` or `active` rows before constructing the Agent runtime or
exposing the daemon API. A transport error or EOF does not prove process exit,
so ordinary runtime failures leave the row unresolved; only a persisted
explicit exit frame removes an active row during normal operation.

An optional recovery path can instead ask the same package-owned runner
transport/client to atomically settle each unresolved launch generation. A
successful `ProcessSettler` response must echo the exact assignment, launch,
and optional opaque process ID with `Sealed=true`. Its private runner-side
linearization point must fence the generation, reap any process, and prevent an
earlier, delayed, or retried start for that generation from creating a process
after settlement. Point-in-time lookup, an accepted terminate request, EOF,
attach failure, or an expired-looking lease is insufficient. The daemon then
deletes only the complete old SQLite snapshot with a single CAS and performs a
final ownership and empty-table read. Capability absence, timeout, response
mismatch, persistence failure, CAS conflict, or a newly appeared row keeps
startup quarantined. Successfully settled rows may be removed before a later
row fails; the next startup idempotently retries only the remaining rows. The
loop is bounded and never calls process Attach.
The final read is not an assignment-lifetime database lease: fixed composition
still requires the RWO SQLite volume and daemon process to have one exclusive
owner. The private supervisor must prevent a stale daemon from writing the
journal after the handoff, while runnerd's owner fence prevents that stale
daemon from starting or controlling a process.

This safely abandons an ambiguous old generation; it does not recover an active
turn. Provider adapters still cannot reconstruct pending JSON-RPC calls,
approvals, parser state, or active-turn reducer state from a reattached byte
stream. Those protocol fields must live in private daemon runtime storage,
never `Session.RuntimeContext` (which is projected to HTTP). After successful
settlement and exact record deletion, ordinary provider resume starts a fresh
launch generation. The public contract cannot prove that an injected private
client tells the truth: production `runnerd` and its mTLS client must implement
monotonic owner fencing, serialize settle with start, retain generation
tombstones across stale-owner retry windows, and return only after authoritative
reaping. Without that private capability the assignment remains quarantined or
must follow the operator reset/reprovision runbook.

Every public runner adapter projects failures through the shared
`RunnerBoundaryError`. Its public text contains only a closed operation enum;
the original cause remains reachable through `errors.Is`/`errors.As` for
trusted retry and classification logic but is never copied into Agent
`LastError` or an HTTP developer message. Local adapters do not use this
projection and retain Local diagnostics. Runner Agent stdout remains the
structured provider protocol, while runner stderr and lifecycle messages are
suppressed before an adapter can fold them into persisted errors; malformed
runner-protocol lines and stdout diagnostic tails are not retained. The local
receive-queue budget counts only retained provider-protocol stdout, so discarded
runner diagnostics cannot terminate an otherwise valid stream by consuming
that budget. Terminal
output bytes and exit codes remain visible, but the initial title is derived
from the validated logical cwd, the profile ID comes only from validated
caller input, and arbitrary runner exit messages/signals are dropped or
allowlisted. If sanitization would otherwise erase the only proof of failure,
the adapter retains only the generic
`terminal process exited unsuccessfully` marker. Runner
Git results accept only bounded valid ref names, logical
repository roots, and canonical repository-relative paths; raw command,
stdout, and stderr diagnostics are never returned by the remote backend.

### Durable terminal attachment and replay

Fixed-assignment composition constructs the terminal service in durable mode.
It stores only bounded recovery metadata and output chunks in the assignment's
SQLite database: public session metadata, the exact opaque runner PTY ID, the
last accepted sequence, safe terminal state, and bounded replay output. Initial
input, environment, credentials, physical host paths, runner addresses, mTLS
material, and raw runner errors are not stored or projected through HTTP.

The recovery rules are:

- a new PTY is persisted as active before the session is inserted into the
  manager or can be returned to a client; persistence failure terminates and
  closes that uncommitted PTY
- output and gap sequence advances use a SQLite compare-and-swap checkpoint;
  the checkpoint commits before the corresponding event is broadcast. Every
  durable output frame and gap end must carry a runner-owned global sequence
  in the JavaScript-safe integer range `1..9007199254740991`; missing,
  non-positive, or larger sequence values fail the session instead of creating
  a daemon-local cursor that cannot be replayed after restart
- fixed-assignment daemon startup synchronously validates all record metadata,
  active capacity, and assignment ownership; it prunes ended rows beyond the
  retention window before loading bounded replay chunks. Active records attach
  at their stored `lastSeq`; retained ended records are restored replay-only
  and never attach
- one invalid/foreign record, active-capacity overflow, or attach failure fails
  startup closed. Attachments already opened by that recovery attempt are
  closed without terminating their runner-owned PTYs
- ordinary daemon shutdown closes each attachment but leaves active rows and
  PTYs for a replacement daemon. Explicit terminal delete/terminate normally
  owns process termination. A terminal persistence fault is the deliberate
  fail-closed exception: no uncommitted terminal event is broadcast, all
  terminal streams close, active peer PTYs are terminated, and the terminal
  subsystem returns service-unavailable until process restart
- ended-session retention removes the oldest durable records as well as their
  output chunks. SQLite remains single-daemon RWO state and must not be shared
  by two active daemon instances
- sequence/state CAS is authoritative; wall-clock timestamps advance with a
  logical non-decreasing maximum so VM pause, snapshot restore, or NTP rollback
  cannot manufacture a persistence conflict

For stream attach, `afterSeq` is a closed cursor in
`0 <= afterSeq <= lastSeq <= 9007199254740991`. Negative, precision-unsafe, and
ahead cursors are malformed requests. Replay walks retained output
in sequence order and emits explicit gap events for every missing prefix,
middle range, or trailing range, including eviction gaps when `afterSeq` is
zero. The client must never infer that a missing sequence was empty output.
If a live subscriber exhausts its bounded queue, the daemon closes that stream
instead of silently dropping an event; the client reconnects with its last
accepted cursor and receives authoritative output/gap replay.
Each live session accepts at most eight subscribers, so a reconnect storm fails
before allocating unbounded replay channels. Gateway-wide connection quotas
remain a required private boundary.

This recovery survives a `tuttid` restart only while private `runnerd` still
owns the PTY. A VM cold shutdown cannot preserve an ordinary process solely by
retaining the SQLite/RWO volume; the platform must either keep the runner
runtime alive for the warm-resume window or report attach failure and recover
according to assignment lifecycle policy. After a fatal persistence fault, the
private runner/control plane must also reconcile any active durable rows whose
best-effort termination outcome could not be committed; SQLite alone cannot
prove those remote processes ended.

Runner PTY start is idempotent for the assignment/runtime-session tuple; the
public execution adapter also sends the runtime session ID as the idempotency
key. Private `runnerd` must lease and garbage-collect any PTY created before a
daemon crash can commit its active SQLite row, and must retain terminal exit
state long enough for recovery attach to reconcile an active row. Public
adapter cleanup sends bounded termination before canceling the only attachment
when a negotiated start result is rejected, but this does not replace
server-side orphan collection for crash or cancellation races.

Fixed-assignment daemon composition avoids daemon-host provider/model CLI
discovery entirely. It reads an immutable trusted provider manifest containing
each provider command, explicit environment, model allowlist with exactly one
default, and composer capabilities. Required-command mode makes that manifest
authoritative for every built-in adapter and fails before process start if a
command is unavailable. A second required, assignment-bound model-discovery
client asks the private runner for the provider model IDs available inside the
workspace. The public catalog requires exact assignment/provider echoes,
rejects oversized, malformed, or duplicate IDs, intersects the result in manifest order,
ignores runner-only models, and fails closed when the manifest default is not
available. It caches only a successful, sanitized intersection for 30 seconds;
concurrent callers share one independently bounded discovery so cancellation
of one waiter cannot cancel or poison the result for the others. The contract
carries no command, environment, credential, or raw diagnostic.
Runtime auto-install and Local provider preparation are not composed. The Local
`agent-context` CLI provider is not registered either: remote AgentGUI uses the
assignment-scoped HTTP surface, while Local CLI image loading and physical
attachment paths must never run in the daemon trusted zone.

The functional Remote overlay currently publishes the 20 approved model IDs
mirrored from the operator's Pi model catalog through both the immutable daemon
manifest and the runner/LLM-proxy allowlists. Only model metadata is copied;
the catalog's API key and base URL are never embedded in manifests, images, or
the desktop bundle. Additional Agent icons remain disabled until their actual
CLI image, runner policy, protocol adapter, and provider probe are present; an
Agent brand must never be enabled by silently routing it through Codex.

Runtime readiness is deliberately separate from manifest policy: a required assignment-bound
provider probe runs through the runner under a three-second service-owned
default deadline and reports only client-safe availability, installation, and
authentication facts. The private probe client must honor that context
directly rather than abandoning an unbounded RPC. Missing, failed, timed-out,
cross-assignment/provider, or internally inconsistent probe results stay
unknown/unavailable and cannot be replaced by host discovery. The response
must echo the exact assignment and canonical provider before any readiness
fact is accepted.

### Managed Coding CLI Rollout

The SingularityX deployment binds the Enterprise desktop, Sandbox Gateway, and
New API to the same Casdoor identity domain. They use the same immutable OIDC
`sub` for policy and audit correlation, but they are distinct OAuth clients:
the desktop is a public Authorization Code + PKCE client, while Gateway and
New API authorization are server-side resource policies. A desktop refresh
credential, a Gateway session cookie, and a New API credential must never be
interchangeable.

The coding CLI network path is deliberately indirect:

```text
runner-launched CLI -> VM LLM proxy -> https://api.singularity-x.ai:9443
```

The VM proxy obtains a short-lived, assignment-, Casdoor-subject-, process-,
provider-, model-, and quota-bound credential through the private control
plane. It holds any New API service credential only in memory and forwards
only the approved OpenAI Responses or Anthropic Messages route. The workspace
process receives at most the expiring scoped credential required by its CLI;
it never receives a desktop OIDC refresh credential or a reusable New API key.
Egress policy prevents the workspace container from bypassing the VM proxy to
reach the public API endpoint directly.

Process/provider binding in that paragraph is the production target. The
checked-in V1 exchange currently binds assignment plus runtime session in the
verified certificate and returns assignment-wide protocol/model scope; the
local proxy separately gates each request. It does not yet prove an
authoritative runner process/provider identity or aggregate quota reservation,
so those claims remain private control-plane release gates.

Every approved CLI is installed into the signed assignment runtime image with
an exact version, artifact digest, SBOM, disabled self-update behavior, and a
runner-owned command profile. Users cannot install or replace an Agent runtime
at session start. A command being present in the image is not sufficient to
become an AgentGUI target: `tuttid` must also have a protocol adapter, an
immutable manifest entry, model policy, readiness probe, and a live streaming,
tool-call, cancellation, and revocation contract test.

The reference runtime image contains pinned Claude ACP and `pi-acp` bridges
plus the pinned Pi CLI that `pi-acp` launches. Codex, Claude Code, and Pi all
receive the same runner-issued process-scoped gateway credential and cannot
self-update. Penguin and Kimi Code are intentionally absent from both the
assignment manifest and runtime image; compatibility identifiers may remain
readable for historical Local sessions, but they are not selectable enterprise
harness targets.

The intended rollout is:

- Codex, Claude Code, and Pi: approved V1 harness targets. Claude Code and Pi
  use their pinned ACP bridges. Every bridge must route model traffic through
  the runner-issued short-lived gateway token.
- OpenCode, Grok Build, Hermes, and OpenClaw are not part of the enterprise
  remote catalog. They may remain available in an unrestricted Local build,
  but must never be implied by a remote assignment manifest.
- Herdr: install as the workspace terminal/session supervisor. It can launch
  or observe approved Agent processes, but it is not itself an LLM provider or
  an independent AgentGUI credential target.
  This is the target deployment design. Harness entries are not UI-only icons:
  the runner policy, pinned image executable, ACP adapter, model allowlist,
  readiness probe, and streaming/tool-call/cancellation tests are all required
  before an entry is shown as ready. The narrower live Casdoor registration and
  private New API exchange evidence recorded below is separate from the
  reference overlay and does not upgrade its functional Agent path into
  production evidence. The current OrbStack reference overlay does perform real
  New API token exchange and has completed real Codex and Pi Responses turns,
  but it remains a single-assignment development topology outside the KubeVirt
  VM security boundary.

Inside the workspace container, a separate rootless Docker Engine provides the
real user-facing `docker` and `docker compose` commands. It must not expose the
Kubernetes node, VM host, or outer container runtime socket. Nested workloads
cannot expand the outer cgroup limit or remount read-only assignment input as
writable.

## Workspace And Path Confinement

Remote `tuttid` receives one fixed assignment workspace root through the
validated fixed-file-service constructor. Resolver and fixed-assignment policy
are stored independently, so decorating path resolution cannot drop upload,
copy, or error-sanitization policy. The policy validates the requested
assignment ID and exact workspace/logical/physical root after base resolution
and every path-aware resolution before adapter dispatch. It supports exactly
one workspace for the assignment.

Fixed composition does not reuse `LocalFilesAdapter`. Without dataset roots it
constructs a `FixedAssignmentFilesAdapter` bound to the resolver's exact root.
With explicitly approved read-only roots it constructs a
`FixedAssignmentFilesRouter`: one unchanged writable adapter plus one
independently pinned adapter per approved logical/physical binding. Composition
rejects a Local adapter, a forged confinement marker, or bindings that differ
from the resolver policy. Each adapter keeps one persistent `os.Root`, derives
its Linux validation FD from that same opened root (never from a second path
lookup), and closes both with daemon wiring. Linux path access is preflighted
with `openat2` using
`RESOLVE_BENEATH`, `RESOLVE_NO_MAGICLINKS`, and `RESOLVE_NO_XDEV`; actual opened
files and directories must also have the root's `statx` mount ID before they
are read, truncated, traversed, copied, deleted, or exposed by search. Rename
uses fd-relative no-replace semantics. Copy and delete do not perform an
`Lstat`-then-open sequence: every final or descendant entry is opened from its
already-pinned parent descriptor with `O_NOFOLLOW` and
`RESOLVE_NO_SYMLINKS`, and recursive traversal carries those descriptors rather
than resolving mutable names again. The service policy does not recursively
prewalk mutable physical names before copy; the adapter rejects stable or raced
symlink and special-file entries at the authoritative descriptor-relative open.
A failed create or copy may leave one bounded partial entry rather than risk an
out-of-root preflight traversal or delete a replacement entry by name.

Normal relative symlinks may resolve for read, write, and list only when their
target remains beneath the same pinned assignment root and mount. Copy and
delete reject a symlink that is exchanged into a final or descendant name at
the actual kernel open; they never traverse its target. Absolute/out-of-root
links fail, and `/proc` magic-link, bind-mount, and sub-mount traversal fail on
Linux. This public adapter requires Linux `openat2` support for the production
assignment daemon; Darwin behavior exists for local development tests only,
and Windows is an enterprise client platform rather than a fixed-assignment
daemon platform.

Approved dataset roots are trusted composition, never client-selected paths.
Their logical roots must be canonical, non-overlapping strict descendants of
the assignment logical root; each physical root is canonical and unique. Read,
direct listing, prefetch, and root-scoped search route to that root's own pinned
adapter. Create, write, delete, move, rename, copy, upload, and upload preflight
are rejected in both `FileService` policy and the concrete router. Move and
rename validate their derived final target as well as the requested parent, so
an entry whose basename matches a dataset root cannot create a hidden writable
shadow. The concrete router also validates Copy's collision-derived target
after choosing its exact name from the pinned parent directory. The writable
root retains `RESOLVE_NO_XDEV`, and each approved root applies the same rule to
reject a nested mount. Linux startup additionally requires the approved mount
to report `ST_RDONLY`; Darwin retains the two software mutation fences for
development tests but does not claim kernel read-only validation.

Parent listings now synthesize approved roots one logical segment at a time
from those trusted bindings, including intermediate directories that do not
exist in the writable physical tree. Synthetic entries contain no physical
path or filesystem timestamps. Writable siblings remain visible, identical
directory names are deduplicated, and the existing directories-first/name
ordering is retained. Every writable collision is opened from pinned parent
descriptors without following links: files, symlinks, special entries, and
different mounts fail closed instead of shadowing a dataset. Directory-tree
prefetch follows the same virtual chain and switches to the approved root's
pinned adapter at the actual root. A virtual parent cannot be read as a file.

Workspace-wide and virtual-parent searches now merge the writable tree with all
approved dataset roots below the requested logical scope. Each pinned adapter
collects unscored candidates independently; the router rebases them to
`/workspace`, scores/orders them once, and applies one global result limit.
Writable virtual ancestors are traversed but not emitted, and the approved
logical root plus every writable shadow below it is pruned before candidate-cap
or ranking accounting. Existing namespace collisions are checked no-follow
from pinned writable descriptors: only same-mount directories may merge, while
files, symlinks, special entries, and other mounts fail the whole search closed.
Missing writable parents are valid. Direct search at or below an approved root
continues to use only that root's adapter.

Candidate caps apply per physical root; roots are scanned in deterministic
writable-then-logical-root order under one shared absolute deadline, and only
that deadline may return partial success. External cancellation or a hard error
from any root discards all candidates. Final queryless ordering and query
ranking are global and `SearchResult.Root` remains `/workspace`. The trusted
root count therefore remains a private capacity-policy input: the private
provisioner must bound it and still bind every configured root to the
assignment's authorized dataset ID and immutable version.

Fixed composition also installs an immutable single-workspace catalog. Startup,
list, get, and open expose only the configured assignment; create, rename, and
delete fail, while foreign IDs return the canonical not-found result without
revealing historical Local workspaces. Agent create, live discovery, and resume
use the same resolver to return a logical cwd (normally `/workspace`) and never
the physical VM path. A fixed Workbench service applies the same assignment
check to snapshot reads and writes, so Workbench persistence cannot introduce a
second workspace namespace.

Agent persistence has an independent assignment-scoped access policy. It checks
the trusted assignment ID before session/message/generated-file readers,
section readers, attachment lookup, resume, and every session mutation. A
foreign workspace ID returns the canonical session-not-found result before the
backing store is called, even if a restored or stale SQLite volume still
contains matching foreign rows. This policy is separate from cwd confinement:
validating a runner path cannot authorize a daemon database row. Local mode
leaves the access policy unset and preserves its multi-workspace behavior.

Local mode remains unchanged: its current resolver and local workspace catalog
continue to follow the local product contract.

Remote mode rules are stricter:

- client paths are logical assignment paths, not VM host paths
- an absolute client path cannot select the VM filesystem root
- lexical `..`, out-of-root symlink, magic-link, bind-mount, and sub-mount
  escape attempts fail; relative links cannot widen the assignment boundary
- terminal cwd, agent cwd, Git roots, file APIs, and preview roots resolve
  against the same assignment boundary
- workspace IDs are validated as assignment context and cannot be used to
  select another physical root
- only the control plane can configure the physical workspace root

The fixed Agent policy is similarly manifest-driven:

- only configured provider targets are projected; Local SQLite targets do not
  become launch authority. The current AgentTarget contract can project only
  its existing first-iteration provider set; a manifest containing only
  Hermes, Nexight, or OpenClaw fails closed instead of fabricating a Local
  target
- an omitted model resolves to the manifest default, and create, update, and
  resume reject every model outside the exact allowlist
- provider targets and composer options come from the manifest, while provider
  readiness comes only from the assignment runner probe; neither path performs
  host executable, home-directory, network, or install discovery
- browser-use, computer-use, extra skills, and external rollout-source paths
  are rejected before preparer or process side effects and scrubbed from
  restored runtime context. The same feature projection removes top-level and
  nested runtime config keys, capability entries, and config-option records
  from live session reads, activity state persistence/pushes/observers, and
  direct session streams; fixed settings always project browser/computer use
  off when those settings are present
- `imageInput` is removed from fixed composer/runtime capabilities; image,
  provider skill, and provider mention prompt items are rejected before target
  lookup or runner resume. Fixed composition does not construct the Local
  prompt-attachment store, and both attachment-content and physical-path reads
  fail at the access policy before session lookup; the remote renderer also
  omits Local attachment archive/read functions
- the activity projector is bound synchronously during daemon composition,
  before the runtime may emit a background report. Provider-reported selected
  models and live model options are projected through the immutable manifest:
  disallowed selections fall back to the manifest default, option lists are
  rebuilt from the exact allowlist, model catalog source is replaced with the
  manifest source, and image support is explicitly false. Partial lifecycle
  reports that omit settings keep settings omitted so persistence retains the
  prior complete snapshot rather than replacing it with a policy-only patch;
  model/settings-only patches likewise do not synthesize runtime context, so
  stored background-agent, config-option, and other runtime state is preserved
- Local external-conversation scan, import, and register-only discovery are
  rejected before environment lookup, path validation, store access, or
  filesystem walking; an unset Local import store is only defense in depth

The process-level composition seam also omits Local analytics, Issue Manager
and its reconcile queue, App Center, Browser/computer-use services,
user-project integration, managed credentials, and Local external-conversation
import storage. The public executable still selects Local mode by default; only
a trusted same-package enterprise entrypoint can inject the fixed composition.
When both fixed policies are absent, no activity/session projector is installed
and Local settings and runtime-context nil/collection shapes remain unchanged.

The daemon and runner must both enforce confinement. The Agent and terminal
runner adapters now expose immutable assignment/logical-root bindings, and
fixed composition verifies those bindings (plus Git's binding) against the
workspace root before startup. Private `runnerd` must still repeat logical and
physical cwd, mount, environment, identity, and quota checks; validation in
only one layer is insufficient for a privileged execution boundary.

## Storage And Datasets

Use encrypted RWO volumes for:

- the assignment `tuttid` SQLite database
- the code working tree
- runtime state that requires local filesystem semantics

Do not place SQLite or one writable working tree on JuiceFS, and do not share
one SQLite database between daemons. Fixed-assignment terminal runtime rows and
their bounded replay chunks live in this SQLite database; the opaque PTY ID is
daemon-to-runner recovery state, not a client capability or credential.

JuiceFS input datasets are mounted read-only by assignment and immutable
dataset version. Output is written to an assignment-exclusive directory.
Promotion into an official dataset/version is a server-side workflow requiring
owner approval and immutable audit.

The public fixed-file composition can now bind explicit approved read-only
logical roots to separate pinned physical mounts. It validates exact assignment
and root identity, requires Linux `ST_RDONLY`, permits only direct read/list/
search access, and rejects all mutations at service and adapter layers without
weakening the writable root's mount-boundary checks. This is a JuiceFS-ready
filesystem seam, not a deployed CSI mount or policy binding: the private
control plane still selects dataset/version, provisions the mount namespace,
passes trusted bindings, enforces read-only access for terminal/Agent/Docker
processes, and implements output staging and promotion.

After assignment close, retain an encrypted snapshot for 30 days. At expiry,
revoke credentials and destroy code, daemon state, output staging, caches, and
snapshots according to policy.

## New API And Model Access

New API is reached through the VM's LLM proxy. The proxy exchanges assignment
identity for a short-lived credential, holds the real credential in memory,
and applies the assignment model allowlist and quota.

### Assignment Token-Exchange Contract

The private ingress is `POST /internal/v1/assignment-token-exchange`, reachable
only from an assignment VM LLM proxy over mTLS. The verified workload identity,
not request JSON, identifies the assignment and runtime session. The exchange
service derives the Casdoor `sub`, active assignment/session, policy version,
model/protocol allowlist, and remaining quota from the control plane. A caller
therefore cannot select another user, assignment, provider, model, quota, or
runtime by adding fields to the request.

Its strict V1 request contains only `schemaVersion: 1`, `audience: "new-api"`,
an edge-generated correlation ID, and a non-empty unique subset of
`openai-responses` / `anthropic-messages`. The response contains an opaque
`Bearer` credential whose issuer-policy lifetime is 15 seconds to 5 minutes
(60 seconds is the production target), and the server-derived
assignment/session/subject,
policy-version, permitted-model/protocol, exchange, and audit identifiers. The
LLM proxy verifies every echoed scope field against its mTLS identity before it
uses the credential. Because V1 has no caller-trusted issuance timestamp, the
consumer verifies that the token is unexpired and cannot extend past five
minutes from receipt; it does not incorrectly require the full 15-second
minimum to remain after exchange latency. The opaque credential is accepted only by
`https://api.singularity-x.ai:9443`; it is not a desktop, Gateway, GitLab, or
Casdoor credential.

The paired private revocation contract accepts only a correlation ID and one
fixed lifecycle reason (`assignment-closed`, `assignment-paused`,
`identity-revoked`, `offboarding`, or `runtime-stopped`; controlled smoke has
two separate fixed reasons). Its exact response echoes the certified
assignment/runtime and correlation, a non-negative revoked-token count, and an
opaque audit ID. It never accepts caller-supplied assignment, subject, model,
or free-form audit detail.

The executable strict decoder and redaction gate live in
[`tools/enterprise-sandbox/new-api-token-exchange`](../../tools/enterprise-sandbox/new-api-token-exchange/README.md).
`pnpm contract:new-api-assignment-token-exchange` verifies the canonical
example and private Deployment shape without ever printing its credential. The
exchange process is a two-replica `ClusterIP` service in
`enterprise-llm-proxy`, has no `Ingress`, accepts only TLS 1.3 with a verified
client certificate, and permits only the reference `tutti-sandbox-v1`
LLM-proxy or an `assignment-vm` Pod in an assignment-labelled namespace to
reach port 8443. Its client certificate must contain exactly one workload URI:

```text
spiffe://tutti.singularity-x.ai/assignment/<assignment-id>/runtime/<runtime-session-id>/llm-proxy
```

Both path identifiers use the canonical lowercase `[a-z0-9-]` workload form,
start and end alphanumerically, and are at most 63 bytes. The handler requires
a non-empty TLS `VerifiedChains` result in addition to parsing the leaf URI; a
presented but unverified certificate is never assignment authority.

The service uses a dedicated `tutti_sandbox_exchange` PostgreSQL role with no
direct `tokens`, `users`, policy, or audit-table permissions. Two reviewed
`SECURITY DEFINER` functions derive active assignment policy, create a native
New API short-lived token with expiry/model/quota limits, and revoke every
token for the certified assignment/runtime session. The exchange audit table
stores only a SHA-256 token fingerprint, never the returned credential. New
API itself necessarily stores its native opaque token key in `tokens`; only the
function owner can write it, and the exchange response is the sole point where
the raw value is returned to the trusted LLM proxy.
The restricted PostgreSQL URL is a read-only Secret-file projection rather
than a container environment value, so it is absent from Pod env and
`/proc/1/environ`; schema bootstrap replays do not rotate it unless an operator
explicitly requests rotation and restarts both replicas.
Assignment policy versions are monotonic at the database trigger: an exact
payload/version replay is idempotent, a changed payload cannot reuse a version,
and an older version cannot roll back subject, models, protocols, quota, TTL,
group, or active state.
The checked-in controlled service also serializes issuance for one assignment
and caps it at 32 simultaneously unexpired credentials. Its native New API
quota is still only a per-issued-token ceiling; this is not aggregate
assignment request/token/spend accounting. Production still requires the
private control plane's atomic quota reservation and settlement ledger.
New API enforces both the short token's quota and its non-loginable native
issuer user's quota. Bootstrap gives that issuer a finite ceiling and repairs
the original zero-quota bootstrap state only when no issued token has spend
evidence; replay does not refill an issuer that has recorded consumption. The
issuer ceiling is shared plumbing, not assignment authority and not an
aggregate assignment ledger. Exact model/protocol scope, expiry, and the
per-issued-token ceiling still come from the assignment policy.

The Assignment VM runtime bundle now contains an explicit New API forwarding
mode for its localhost LLM proxy. It activates only when the private identity
projection supplies all three workload files (CA, client certificate, and
client key) plus the canonical runtime-session ID; production files must be
Vault-issued, while the controlled development smoke uses a disposable 30-day
test certificate. A partial projection fails bootstrap. For every
Responses or Messages request, the proxy obtains a new in-memory assignment
token over mTLS, verifies the returned
assignment/runtime-session/protocol/model/expiry scope against its fixed
workload identity and the local request, and forwards the stream to
`https://api.singularity-x.ai:9443`. The workload certificate is used only for
the private exchange connection and is never sent to the public New API origin;
the raw token is not placed in the workspace container, child environment,
filesystem, logs, desktop IPC, or response body. Exchange failures expose only
the bounded `caller_not_authenticated`, `policy_denied`, or
`upstream_unavailable` error plus an opaque request ID at the private boundary.
The VM proxy strictly decodes that response but maps it to the Agent-facing
`llm_proxy_failed` plus the same request ID; the private reason, database,
assignment, subject, model, and credential details do not cross the workspace
boundary. Client disconnects destroy the upstream stream.

The rootless Agent process is a separate network namespace, so it must not be
given the VM proxy's `127.0.0.1` URL. The development runtime publishes port
`8085` only on the assignment-scoped Kubernetes Service and resolves that
Service before launching the child. A dedicated bidirectional NetworkPolicy
requires the policy selector, source, and destination to carry the same exact
Assignment VM labels. Gateway ingress remains limited to `4545` and `8082`,
and RootlessKit host-loopback access remains disabled. This preserves the
short-token proxy boundary without exposing the VM's other loopback services
to Agent containers.

This contract is intentionally separate from the public New API OpenAI and
Anthropic endpoints. The direct service still serves normal `/v1/*` traffic at
`https://api.singularity-x.ai:9443`; it does not expose an assignment-exchange
route. The controlled service smoke uses a synthetic assignment policy and a
disposable mTLS client to prove a malformed request receives a bounded
correlated denial, then proves native New API issue, allowed-model access,
disallowed-model denial, explicit revocation, and 15-second expiry against that
direct endpoint without logging a credential. A separate 2026-07-22
development smoke ran the complete assignment LLM path from a software-emulated
Arm64 KubeVirt VM: localhost proxy, private TLS 1.3/mTLS exchange, and direct
New API `:9443`. The current New API installation has `gpt-5.5` in its approved
`vip` routing group and no `claude-sonnet-4-5` channel, so the assignment token
was limited to exactly `gpt-5.5` and that model exercised both OpenAI Responses
and Anthropic Messages protocol adapters. This proves protocol compatibility,
not Claude model or Claude Code CLI availability.

The VM smoke observed seven non-empty deltas for each streaming protocol,
forced one Responses function call and one Messages tool use, aborted the
Responses consumer after its first delta, and received local `403` for a model
outside policy. Its only retained protocol evidence is the five sanitized New
API request IDs
`202607220100174270471688268d9d6HzzCqRMN`,
`202607220100213581444018268d9d6qu32y1on`,
`202607220100309171623098268d9d6rG5KxhNn`,
`202607220100374163341228268d9d6IsUTfrTU`, and
`202607220100441990690878268d9d606csYv2R`, plus those counts/booleans; no
prompt, response, tool arguments, service token, or assignment token was
emitted. The client-abort behavior is proven, but provider-side cancellation
settlement and one-year raw-record lookup are still release gates.

This remains a development contract run, not production VM acceptance. It used
the synthetic Casdoor subject `casdoor-contract-test`, a 30-day test mTLS
identity rather than Vault, software emulation rather than hardware-backed KVM,
and an operator-written policy rather than a private control-plane lifecycle.
Afterward the VM was `Halted/Stopped`, its VMI and exact port-forward were gone,
both RWO claims remained bound, all projected identity data and stale
`last-applied-configuration` copies were absent, every test token was revoked,
the policy was inactive, and the disposable Secret/Job were absent. Production
still requires per-VM Vault identity, authoritative policy lifecycle, aggregate
quota settlement, provider-side cancellation evidence, and retained audit
approval/lookup evidence.

The client, workspace processes, environment variables, files, logs, SQLite,
and crash dumps must not contain a long-lived New API credential. Public
Enterprise packaging additionally verifies that the fixed crash-data policy is
present and structurally invoked before the private product loader in the built
main entry rather than trusting the injected composition to remember it.

New API retains complete prompt/response content for one year under the
enterprise compliance policy. The control plane stores only request IDs and
their assignment, user, repository, dataset, and model correlation. Raw content
is available only to authorized compliance staff and the user's direct manager
after approval; every view is immutably audited.

The proof of concept must contract-test both OpenAI Responses and Anthropic
Messages for streaming, tool calls, cancellation, model allowlists, and lookup
from the control-plane request ID to the retained record.

The public repository now provides `pnpm contract:new-api` for the wire-level
portion of that proof. It accepts a short-lived token only through bounded
non-TTY standard input, fixes the destination to the direct New API origin
`https://api.singularity-x.ai:9443` with no runtime override, sends eight
small synthetic requests across `/v1/responses` and `/v1/messages`, and emits
only sanitized model/request-ID/count/timing evidence. The contract requires text deltas,
streamed fixed-schema tool arguments, a client abort after the first delta, an
exact HTTP 403 for one explicitly denied model, and one bounded
`x-oneapi-request-id`, `x-request-id`, or `request-id` on every response. The
parser bounds total, event, and line size; accepts LF and
CRLF SSE framing; ignores additive unknown event types; and fails closed on
malformed JSON, mismatched named events, error terminals, redirects, or missing
correlation.

This public harness does not exchange credentials, implement the private LLM
proxy, prove provider-side cancellation, query retained raw content, or prove
the one-year compliance and approval policy. The private acceptance lane must
issue and revoke the assignment token, run this harness from the intended
network boundary, then use its sanitized request IDs to verify control-plane
correlation and authorized raw-record lookup without copying raw content into
public evidence.

## GitLab

Users authenticate with company GitLab OAuth, but the workspace Git remote
points to an internal Git Smart HTTP broker. OAuth and broker credentials stay
inside the company environment.

The broker enforces:

- the assignment's exact GitLab project
- the configured target branch
- writes only to `sandbox/<user>/<assignment>` or its configured equivalent
- no direct push to protected branches
- no remote rewrite to another project or protocol
- server-side merge-request create/update behavior

The desktop receives merge-request state and links, not a reusable GitLab
credential.

## Network Egress

All public network access crosses an L7 egress gateway. Package managers use
read-only company caches or mirrors. A permitted hostname is not a blanket
authorization for arbitrary methods, paths, destinations, or request bodies.

The egress design must fail closed for IPv4, IPv6, DNS, DoH, direct IP,
alternate proxy, cloud metadata, and Kubernetes API bypass attempts.

## Audit Correlation

Every externally meaningful action carries correlation metadata across:

```text
desktop -> Gateway -> control plane -> tuttid -> runner/LLM/Git/dataset service
```

The correlation record should include, as applicable:

- request ID
- assignment ID
- OIDC subject
- runtime session ID
- repository and target branch
- dataset and version
- model and New API request ID
- GitLab merge-request ID
- idempotency key

Existing daemon protocol `correlationId` fields remain useful for error
diagnostics but are not a replacement for this end-to-end audit record.
Credential values, prompt content, and protected file content must not be
copied into general application logs.

## Lifecycle And Capacity Targets

- Pause an idle VM after 30 minutes.
- Retain VM memory for up to 8 hours so resume P95 is below 20 seconds.
- After 8 hours, stop the VM while preserving encrypted volumes.
- Keep cold-start P95 below 120 seconds using golden-image snapshots, reserved
  node capacity, and image prewarming.
- Size the first production phase for 20 concurrent assignments plus
  approximately 20 percent spare capacity.
- Fail closed during node, New API, GitLab, JuiceFS, Gateway, or control-plane
  failures, then recover without crossing assignment boundaries.

## Delivery Phases

### Phase 1: Remote Desktop Experience PoC

Use one isolated Linux VM with Docker, KasmVNC/noVNC, and the Linux Tutti
Electron build for one to three internal users. Use synthetic data and a test
GitLab repository.

Validate:

- Chinese input
- AgentGUI interaction
- terminal behavior
- real Docker Compose behavior
- localhost preview
- New API compatibility and latency
- practical remote-desktop responsiveness

This PoC is not a production security boundary. It still runs the current
local-style desktop and daemon inside one VM and does not prove the custom
client, Gateway, runner, nested Docker, credential, or tenant-isolation model.

The public Linux AppImage package-smoke CI lane is only a prerequisite for this
phase: it extracts the unsigned package, verifies bundled runtime files, and
starts the Local desktop under Xvfb. It does not validate KasmVNC, noVNC, VM
isolation, Docker Compose, Chinese input, preview behavior, or remote-desktop
responsiveness, so a passing package smoke must not be recorded as Phase 1 PoC
acceptance.

`tools/vdi-poc` now provides the executable public Phase 1 experience fixture
that consumes that AppImage. On an isolated Linux x86-64 VM,
`pnpm vdi:poc -- preflight` performs the read-only host, local-Docker-socket,
Linux/x86-64 Docker daemon, storage, and AppImage checks and prints a closed
report without filesystem paths or credentials. A passing report is only
startup readiness, not Phase 1 acceptance. Then
`pnpm vdi:poc -- up` prepares a bounded build context, starts a loopback-only
standalone KasmVNC desktop, launches Tutti Local after desktop readiness, and
provides Fcitx 5/CJK fonts plus Kasm's rootless Docker engine. The launcher and
image build both reject an AppImage unless its ELF identity is 64-bit,
little-endian x86-64. The launcher hashes the validated open artifact and
requires the copied build-context artifact to match before Docker can build,
closing source-replacement races. Before copying that artifact or building the
image, the
launcher also requires at least 20 GiB of logical `statfs` availability on both
the workspace and Docker-root filesystems and fails closed unless the selected
Docker context uses a local absolute Unix socket and returns one normalized
absolute root. This preflight does not prove that a thin
or shared physical backing store actually has the same capacity. The
`pnpm vdi:poc -- verify` lane requires Kasm HTTPS health, live Tutti and local
daemon processes, the IME process, rootless Docker security metadata, and a
registry-free real `docker compose up --build` of a non-root read-only BusyBox
HTTP fixture whose published localhost port is reachable. It emits fixed-scope
sanitized evidence and no Kasm password, prompt, response, source, or daemon
log. After those checks, `pnpm vdi:poc -- record` accepts only a closed manual
schema with booleans, result enums, bounded participant count, and New API
request-ID/latency pairs. It rejects unknown/free-form fields, requires a
successful automated summary, and binds the manual evidence to that file's
SHA-256. Both evidence inputs are read through bounded no-follow descriptors
and rejected if their opened-file metadata changes during the read. The
assertions remain reviewer-owned for Chinese input usability, AgentGUI,
terminal interaction, Tutti preview routing, live New API request IDs
and latency, test-GitLab behavior, and interactive responsiveness; the recorder
does not independently observe them.

Kasm's documented rootless-Docker workspace still requires
`privileged: true`. The public Compose file therefore binds port 6901 only to
the VM loopback, mounts no host Docker socket or host directory, and treats the
disposable VM—not the container—as the experiment boundary. The standalone
Kasm password remains visible in container metadata to VM administrators, its
HTTPS certificate is disposable/self-signed, and the version-tagged base is
pinned to the observed Linux/amd64 registry manifest digest but has no public
signature/SBOM verification. Static tests in this repository prove the closed
launcher/config/evidence shape only; Phase 1 acceptance requires a real
isolated-VM run, retained SBOM evidence, a completed sanitized checklist, and
destruction of the VM and volumes.

The public `tools/docker-simulations` stack is also fixture evidence rather
than Phase 1 acceptance. It provides plaintext HTTP/WS protocol experiments for
assignment payloads, S256 PKCE/token binding, Git status, a host-Docker-socket
runner, JuiceFS gateway, and disposable certificate metadata. Its Git fixture
also accepts one empty assignment-scoped MR ensure intent through Gateway,
replaces the user bearer with a separate service fixture token, derives fixed
branch policy plus a revision-bound fingerprint, and exercises in-memory
idempotent apply/replay/conflict behavior. Its bounded Git `http-backend`
endpoint and update hook also exercise a real local clone plus authenticated
fast-forward sandbox push while rejecting protected-main, non-fast-forward,
wrong-token, and foreign-assignment operations. That is not a real or durable
GitLab project/MR/RBAC operation, and the route is not the private desktop wire
contract. The
hardened Remote desktop intentionally refuses those plaintext endpoints. The
stack has no KasmVNC/noVNC VM, trusted TLS/bootstrap, real RBAC, mTLS runner,
rootless nested Docker, or tenant-isolation boundary.

The public Windows Local package smoke similarly builds an unsigned x64 NSIS
artifact on `windows-latest`, validates target-native PE/runtime contents and
provider/version-bound updater metadata, imports the packaged Claude sidecar
source with Node 24, rejects package/evidence path indirection and hostile
Electron arguments, and starts
`win-unpacked` until authenticated Local daemon health plus a renderer process
are present. Runtime state and the listener bearer stay outside the evidence
root and are deleted after verified process-tree cleanup; CI uploads only fixed
sanitized evidence paths. Its evidence scope is
`public-local-windows-package-smoke`. It
does not package the enterprise main or identity, execute NSIS install/update,
validate Authenticode/SmartScreen/DPAPI filesystem hardening, or touch the
Gateway/VM/runner model. It is Windows Local packaging evidence, not Enterprise
Phase 3 or production acceptance.

The public Enterprise packaging seam separately provides
`build:enterprise:win:signed` for native Windows x64. It fails closed without
the pinned Enterprise product-module digest, `WIN_CSC_*` certificate input,
and exact expected signer SHA-1 and subject; writes to the independently
ignored `dist-enterprise-signed` root; reruns the fixed Enterprise layout gate;
and checks the unpacked main executable, `resources/elevate.exe`, and NSIS
installer. Its schema-v1 `enterprise-windows-authenticode` evidence requires
`Valid` / `Authenticode`, the expected signer, Code Signing EKU, a timestamp
certificate with Time Stamping EKU, and successful zero-status signer and
timestamp chain builds for each artifact. Logged success output contains only
the scope, schema, verified flag, artifact count, and canonical roles; it does
not expose certificate metadata or signing credentials. Collection pins the
system Windows PowerShell executable/module root, gives the six online chain
checks a bounded 150-second aggregate budget, and does not inherit signing or
debug variables. One verifier invocation resolves canonical paths and fences
the main, elevation-helper, installer, ASAR, and blockmap bytes with before/after
SHA-256 fingerprints across layout and Authenticode checks. This implements a
native signed-artifact verification boundary, but no public workflow supplies
the private company product or certificate and the lane does not execute NSIS,
exercise install/update/rollback, establish SmartScreen reputation, validate
DPAPI/DACL/reparse-point behavior, or test a deployed Gateway. Those remain
private Phase 3 release and acceptance work.

The public gate does not independently decode the PE CMS signer digest or the
RFC 3161 unsigned attribute; those algorithms are currently bound by the
reviewed electron-builder configuration. It also cannot prove that the NSIS
embedded payload equals the adjacent unpacked directory or that a later
publisher uploads the same bytes. The private release gate must add structured
CMS/Windows SDK evidence, a digest-bound upload manifest, and post-install or
post-extraction verification. Because electron-builder's PFX path passes the
password through process environment/arguments, production signing also needs
an isolated ephemeral signer or a certificate-store/HSM/managed-signing path.

The Windows package parser requires the product executable to be AMD64 PE32+
and also parses the NSIS installer stub and elevation helper. The latter two
may remain electron-builder's upstream i386 PE32 bootstrap binaries (or be
AMD64 PE32+); native Windows x64 describes the build host and product target,
not an unsupported rewrite of those NSIS components.

The supported package commands serialize every Enterprise clean, compile,
package, and verification phase with one repository-local atomic directory
lock. This is required because the variants share the fixed `out-enterprise`
compile root; `dist-enterprise-signed` isolation alone would not prevent a
concurrent unsigned build from replacing inputs before signing.

The separate public Enterprise Remote client-composition fixture builds a
test-only main entry and runs real Electron against the production renderer and
Remote preload. It covers PKCE callback orchestration, verified bootstrap and
updater ordering, Remote runtime startup, sandbox/bridge projection, encrypted
refresh persistence, assignment-session cookie storage, Remote preload→IPC→main
MR ensure/status calls with main-generated idempotency and pre-client rejection
of renderer-selected branch fields, a permitted current-assignment API `401`
that synchronously invalidates the runtime and clears its windows, sessions,
cookies, live event-stream socket, and unused tickets, and subsequent OIDC
logout revocation/credential deletion.
Its evidence scope is
`public-client-composition-fixture`. Schema v7 uses strict public
ticket/receipt envelopes for event reconnect and terminal attach before the
main process admits their WSS URLs. It uses a loopback-only HTTPS/WSS
server, pins its public synthetic test
certificate only in the two ephemeral fixture sessions, observes real Chromium
CORS plus server `Set-Cookie` delivery on the next request, proves real
route/method denial, proves an authoritative `401` destroys both Remote windows
before its response can remain usable, and requires the fixture server to
observe closure of the open production event-stream socket. It consumes one
real WSS ticket and proves replay denial. It
also gives the production renderer event-stream client a protocol-valid `ready`
frame, closes its first subscribed socket, and requires the automatic reconnect
to obtain a distinct one-shot ticket and restore the subscription. It also
obtains an assignment/session/sequence-bound terminal ticket through the
production preload/IPC/main path, exchanges adapter-shaped `input`, `resize`,
and sequenced `output` frames over real WSS, and proves terminal URL replay
denial. A separate actual desktop-adapter regression uses a real loopback
WebSocket to verify attach, UTF-8 input, resize, next-sequence output, and detach
without the fake socket used by focused unit tests. That regression also
composes the production terminal recovery controller, closes its first live
socket, and requires a fresh URL with the latest snapshot `afterSeq` before the
next output sequence is delivered. A separate production desktop event-stream
adapter regression uses a real loopback WebSocket, rejects two consecutive
handshakes, verifies the default approximately 500 ms then 1 s reconnect
backoff and a distinct resolved URL on all three attempts, restores the typed
subscription after the third `ready` frame, and proves that one invalid
post-ready event is diagnosed without suppressing the following valid event.
A focused production typed-REST-client regression separately trusts the public
synthetic fixture certificate in an isolated Node subprocess, receives one
`503` from a real loopback HTTPS server, observes the production minimum
backoff and runtime-config authorization recheck, then decodes the successful
retry without a daemon bearer header; its paired negative case changes the
assignment identity during that recheck and proves no second HTTPS request is
sent. A third case returns a structured `401`/`unauthorized` over the same real
HTTPS transport, composes the production typed client with the Remote runtime
guard, and requires synchronous lease invalidation, issued-ticket cleanup, and
future runtime-call denial without sending the runtime access token as a
daemon bearer header.
It does not cover company DNS/proxy/HTTP2/public trust, production Gateway
event/terminal stream semantics, platform Keychain/DPAPI,
packaging/signing/updating, Gateway/RBAC, VM, runner, Docker, GitLab, JuiceFS,
or New API. Passing public fixtures are client-integration evidence, not Phase
3 or production acceptance.

### Phase 2: Secure Runtime Foundation

Install KubeVirt, JuiceFS CSI, Vault integration, signed/prewarmed images, and
L7 egress. Implement assignment lifecycle, runner, fixed filesystem root, New
API token exchange, GitLab broker, and audit propagation. Continue using VDI
for an internal alpha while isolation and runtime reliability are tested.

### Phase 3: Custom Desktop Client

Complete the private product wiring around the public remote-mode, OIDC,
capability, file/terminal/Agent, watermark, and minimum-version primitives.
Complete deployed REST/WS recovery exercises, private diff/MR and authenticated
localhost preview peers, signed bootstrap, and forced-update adapters. Publish
signed macOS and Windows enterprise installers through an internal update
source. Start with employees, then a small external-intern cohort.

### Phase 4: Production Hardening

Complete red-team testing, disaster recovery, SBOM/CVE policy, immediate
offboarding revocation, capacity tests, and audit exercises. Expand to 20
concurrent assignments only after every security gate passes.

### V2: Collaborative Rooms And Agent Lease

After the single-person V1 gates pass, add the Room aggregates and policy
versioning, transactional room event log/outbox, membership-aware Gateway fanout
and replay, shared preview authorization, revisioned file writes, Agent grants,
short-lived leases, and delegated session audit binding defined above. Roll out
in order: employee read-only observers, shared editors, same-company Agent
delegation, then explicitly approved external collaborators. Each step must
retain the V1 assignment/runner credential boundary and pass cross-Room and
revocation tests before the next step opens.

## Acceptance Gates

Production rollout requires evidence for all of the following.

### Identity And Revocation

- OIDC first login, group changes, logout, and offboarding work as designed.
- Revocation terminates REST, WebSocket, GitLab, and LLM authorization within
  60 seconds.
- A client below the minimum allowed version cannot continue remote work.

### Agent And Model Contracts

- Codex and Claude each pass New API streaming, tool-call, cancellation, and
  model-allowlist tests.
- Every model request can be located from its audit request ID.
- Provider processes, discovery commands, and model discovery run through the
  assignment runner, with no runtime CLI auto-install.

### Execution And Filesystem Isolation

- Agent, terminal, Git, and Docker Compose process tracing shows execution only
  in the workspace container or its rootless child containers.
- No user command runs in the VM service zone.
- Read-only JuiceFS input cannot be modified or remounted writable.
- Cross-assignment, absolute-path, symlink, and mount escapes fail.
- Rootless Docker cannot obtain VM/cluster host authority or expand outer
  quotas.

### GitLab

- Clone, sandbox-branch push, and merge-request creation succeed.
- Remote rewrite, protected-branch push, and other-project access fail.

### Credentials And Egress

- Long-lived New API, GitLab, JuiceFS, Vault, or daemon credentials do not
  appear in `/proc`, environment variables, files, logs, desktop bundles,
  SQLite, or crash dumps.
- IPv4, IPv6, DNS/DoH, proxy, direct-IP, allowed-domain arbitrary POST, cloud
  metadata, and Kubernetes API bypass tests fail.

### Desktop Controls

- macOS and Windows clients do not deliberately persist remote content.
- Download, upload, clipboard, drag export, printing, and local file access are
  blocked in remote mode.
- Dynamic watermarking, production DevTools policy, and forced upgrades are
  verified.

### Reliability And Capacity

- At 20 concurrent assignments, cold-start P95 is below 120 seconds.
- Pause resume P95 is below 20 seconds during the 8-hour warm window.
- Node, New API, GitLab, and JuiceFS failures fail closed and recover without
  tenant crossover or silent data loss.

## Implementation Status Matrix

The matrix separates code that exists in this public repository from concrete
company services and from operational evidence. A passing unit test for a
contract or adapter is not evidence that its private peer is deployed or that a
production security gate has passed.

In the release row, package-sensitive exclusions include the fixed AST-backed
service/daemon credential-channel marker gate described above; they do not
claim arbitrary secret-value or deployed credential-leak evidence.

### Current Live Integration Evidence

The broad matrix language below remains the release baseline for the complete
production control plane and KubeVirt fleet. Three narrower integrations now
have live OrbStack evidence and should not be described as absent:

- Casdoor contains the public `admin/tutti-enterprise-desktop` client with
  only `tutti-enterprise://oidc/callback`, Authorization Code plus refresh
  grants, JWT access tokens, a 15-minute access lifetime, and a 30-day refresh
  lifetime. Its deployed row now holds the random server-only enforcement
  marker; no secret is distributed to the public desktop. A controlled live
  smoke inserted two disposable synthetic authorization-code rows, observed
  `401 invalid_client` for the code without a challenge, accepted the matching
  S256 verifier flow, emitted no credential, and deleted both rows. The
  desktop's Casdoor token/JWKS/logout regressions also pass, but this alone is
  not proof that every Gateway session is bound to Casdoor or that the
  60-second offboarding gate has passed.
- The New API assignment token exchange is a live two-replica private
  `ClusterIP` service in `enterprise-llm-proxy`. Its controlled mTLS smoke has
  verified bounded correlated denial, native token issue, allowed-model access
  at `api.singularity-x.ai:9443`, denied-model handling, revocation, and
  15-second expiry. The smoke removed its disposable client Secret and Job and
  deactivated its synthetic policy afterward. The public New API route remains
  separate: its assignment-exchange path is only an HTML fallback, not the
  private exchange service.
- A separate real assignment-runtime smoke used a software-emulated Arm64
  KubeVirt VM, the synthetic `casdoor-contract-test` subject, and a disposable
  30-day workload certificate. It passed Responses streaming/function-call/
  client-cancel, Messages streaming/tool-use, and exact model denial against
  `api.singularity-x.ai:9443`, while the VM also passed runner, `tuttid`,
  preview, and bounded rootless-Docker process health. It used `gpt-5.5` through
  both wire protocols because the current service has no Claude channel. The
  five sanitized request IDs and event counts are recorded in the New API
  section above. Cleanup halted the VM, retained only its two bound RWO claims,
  removed the VMI/test identity/Job, revoked every issued token, deactivated
  the policy, removed stale apply-annotation copies, and left the exchange at
  two ready replicas.

This is **not** evidence of a production assignment VM, Vault-issued runtime
identity, real-user Casdoor login, hardware-backed isolation, full
Casdoor-to-Gateway RBAC, provider-side cancellation settlement, Claude model or
Claude Code CLI operation, aggregate quota enforcement, or the one-year
request-content/audit approval workflow. Those remain release gates exactly as
stated elsewhere in this document.

| Area                                             | Implemented public primitive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Concrete private dependency or remaining product work                                                                                                                                                                                                                                                                                                                                                                                                                               | Production evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture and trust boundaries                | This document and linked ownership conventions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Keep the private threat model and runbook aligned with deployed components                                                                                                                                                                                                                                                                                                                                                                                                          | Not collected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Desktop runtime and bootstrap contract           | Local/remote discriminated runtime, exact schema-v1 `RemoteBackendConfig`, six typed capabilities, Gateway-only URL validation, required bootstrap-verifier seam, fixed Enterprise product main with synchronous privileged-scheme registration and bounded fixed-error module load, distinct builder identity/protocol/output, isolated `out-enterprise`, separate Remote workspace and sandboxed no-bridge preview preloads/host services/IPC registry, Rollup Local-privilege and `child_process` rejection, pre-private-module crash-reporter denial and temporary dump cleanup, hardened macOS entitlements, and package variants that exclude Local runtime resources and require an injected build-time product module                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Private synchronous product composition factory, signed/authenticated bootstrap source and verifier implementation, internal updater peer, exact certificate-pinned company release pipeline, and deployed platform identity/material                                                                                                                                                                                                                                               | Unit/build plus real fixture-built unsigned macOS arm64 directory and cross-built Windows x64 NSIS layout/fuse/ASAR inspection; no deployable private composition, native Windows run, or trusted signed-platform evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| OIDC and refresh-credential handling             | Authorization Code + S256 PKCE orchestration, callback/state checks, expected-nonce handoff, explicit-trust token/JWKS client with bounded HTTPS exchange/refresh/revocation, asymmetric signature/issuer/audience/azp/subject/time/nonce/`at_hash` validation, finite JWKS cache and unknown-key refresh, context-bound canonical V2 refresh-subject binding with mandatory revocation, startup callback routing, packaged custom-scheme registration gate, coalesced refresh, serialized credential rotation, logout/re-auth epoch race protection, synchronous/replayable logout and terminal-refresh invalidation, real Electron `safeStorage`/external-browser composition with pinned lazy app-owned path, layered payload bounds, POSIX linked/type/owner/mode checks, synced atomic encrypted-file replacement, Linux weak-backend denial, actual-platform smoke, and a main-owned single-flight Sign Out and Quit command that awaits cleanup before exit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Company OIDC registration/endpoints and packaged protocol declaration, private product invocation/configuration of the factory, group/offboarding detection, deployed token-family revocation, rotation, and reuse detection, signed-package Keychain/DPAPI and Windows DACL/reparse-point verification                                                                                                                                                                             | Public generated-key/unit/filesystem coverage and opt-in platform `safeStorage` smoke only; no real IdP logout, group-change, or 60-second revocation evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Minimum version and watermark                    | Pre-window semantic-version gate, injected required-update handler, mandatory Remote stable/`auto` updater startup and continuous runtime readiness guard, synchronous authorization/window/session cleanup on later policy/channel/status drift, renderer/preference update-policy lockout, verified watermark text propagation, persistent overlay, and Electron content protection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Internal signed update source/installer, concrete forced-update handler, authoritative watermark content, signed release pipeline                                                                                                                                                                                                                                                                                                                                                   | No packaged macOS/Windows forced-update or watermark bypass exercise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Remote capabilities and host restrictions        | Main/preload/renderer projection for typed capabilities; Agent, files/file preview, terminal, authenticated preview, and request-time adapters gate fail closed; assignment-hashed in-memory partitions isolate session state and are closed/cleared after local invalidation; Remote windows select a self-contained no-Node-filesystem preload under Electron `sandbox: true`; the preload denies Local host/file/cache/wallpaper/developer/computer/browser/app bridges; invalidation disposes main streams, denies launch, and destroys assignment windows; remote HTML file/reference previews degrade to escaped text; Local-only transfer/shell, clipboard, print, download, navigation, permission, device/display capture, context-menu, spellcheck, and diagnostic paths are restricted; the fixed product entry denies crash-reporter startup before private code loads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Complete audit of every native/crash path; packaged hostile-client and platform exercises; Gateway remains the authorization boundary                                                                                                                                                                                                                                                                                                                                               | Unit/type/build and hidden BrowserWindow smoke coverage only; no packaged macOS/Windows hardening evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Gateway REST and ticketed WebSocket client       | Assignment-bound remote HTTP client and ticket URL validation; renderer REST uses HttpOnly session cookies with no-store/no-redirect/prefix confinement, retries only GET/HEAD network failures and `408/425/429/502/503/504` for at most three attempts, caps exponential/`Retry-After` delay, cancels discarded bodies, honors abort, and rechecks main runtime authorization plus complete config identity before every replay; mutations and Local HTTP are never auto-retried; narrowed short-lived-token preflight on config/main REST/tickets; abortable ticket issuance with fixed rejection errors and a 30-second one-shot main URL registry; preview/MR resolver calls are abortable and replace private rejection details with fixed renderer-safe errors; returned WSS/preview URLs reject main access tokens; monotonic stop/invalidation epoch before and after awaits; terminal tickets require `terminal`; every stream attempt resolves a fresh URL; event-stream disposal detaches listeners, cancels reconnect, and suppresses late socket callbacks; terminal contribution disposal closes sockets and invalidates pending attach/ticket work; a focused subprocess regression exercises the production typed client against trusted synthetic loopback HTTPS through one real `503`, minimum backoff, runtime-config recheck, and decoded success without a daemon bearer header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Gateway OIDC/RBAC, short-lived ticket issuance, replay prevention, authoritative closure of existing sockets, revocation routing, mutation idempotency contracts, and deployed reconnect integration                                                                                                                                                                                                                                                                                | Public unit/race coverage plus one synthetic-certificate loopback HTTPS typed-client retry; no deployed Gateway, cookie session, public-PKI/proxy/HTTP2, or production authorization contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Fixed assignment workspace                       | Validated fixed file service, immutable single-workspace catalog, assignment-bound Workbench snapshots and Agent persistence policy, strict logical-root config, Local-preserving composition, Linux `os.Root` + same-root-FD `openat2`/mount-ID file adapter, no-follow FD-recursive copy/delete, Local/forged-adapter rejection, matching Agent/Git/PTY assignment/root bindings, explicit approved read-only-root routing with per-root pinned descriptors, Linux `ST_RDONLY`, nested-mount denial, service+adapter mutation fences, metadata-free virtual-parent discovery with no-follow collision checks, tree prefetch and virtual-file denial, plus pre-ranking writable-shadow pruning and base-relative cross-root search with a global result limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Trusted bootstrap of the physical roots and mount namespace; dataset ID/version-to-root policy binding and approved-root-count/scan-budget policy; private runner/rootless-Docker physical-path duplication and read-only enforcement; hostile-container/cross-VM integration                                                                                                                                                                                                       | Unit/race coverage including merged ranking/limit, virtual-parent, shadow, collision, deadline/cancellation, hard-root-failure and tree regressions; Linux atomic name-exchange and conditional read-only bind-mount regressions plus local bind-mount/`/proc` fixtures; no deployed JuiceFS, VM, or cross-assignment evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Fixed Agent provider/model/feature policy        | Immutable provider command/environment/model/capability manifest with exactly one default; exact allowlist on create/update/resume; package-owned assignment-bound model catalog that invokes a narrow runner client, validates echoed assignment/provider and model IDs, intersects runner availability with manifest policy, requires the manifest default, suppresses raw runner failures, and caches successful results for 30 seconds; manifest-derived targets/capabilities; required assignment-bound runner readiness probe with bounded safe reason codes; required command resolver; no daemon-host env/HOME/config/CLI-version/model discovery; no runtime install, Local `agent-context`, host attachment reads, Claude host prompt/plugin paths, or host-temp/raw-tool diagnostics; pre-runner denial of unsupported prompt items and Local-only features; live state projection strips forbidden feature state and rebuilds selected model/options from the effective catalog without clobbering absent partial fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Private manifest issuance, concrete mTLS runner model-discovery client and readiness probe from assignment policy, resolver preserving the no-host-discovery contract, future AgentTarget expansion, signed images, and any future remote asset/reference policy                                                                                                                                                                                                                    | Unit/race coverage only; no deployed runner/CLI process trace or private mTLS evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Process and PTY execution boundary               | Protocol-neutral process/PTY start/attach/input/resize/signal/stop/replay contracts; `1..65535` dimensions; context-cancellable concurrent termination; exact opaque process/PTY IDs and full tuple binding; per-process launch-generation idempotency; Agent process-attach scaffold with strict authoritative sequences and private Go identity; fixed-assignment Agent lifecycle journal with reserve-before-start, activate-before-expose, checkpoint/exit-before-delivery CAS, exclusive-workspace validation, stable sanitized persistence failures, optional same-client atomic generation settlement, complete-old-row SQLite CAS, final ownership/empty re-read, and fail-closed quarantine for any ambiguous result; fixed-assignment terminal SQLite store-before-event checkpoints, prune-before-replay recovery, active attach at `lastSeq`, logical timestamps, complete gap reporting, fatal persistence fail-closed, per-session subscriber cap, and ordinary-shutdown detach; byte-exact terminal API/desktop recovery; explicit Local adapters; resolver-required runtime rejects custom adapters and non-runner-backed transports. The non-production Compose smoke also starts, replays, inspects, stops, and removes one digest-pinned child through the host-socket runner fixture and verifies the exited in-memory tombstone does not relaunch it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Private `runnerd` and mTLS client; runner-side identity/path/env/quota checks, PTY/process retention and authorization, idempotent start leases and orphan GC, retained final exits, atomic generation settlement under a monotonic owner fence, tombstone retention across stale-owner retries, provider-protocol and active-turn replay/reconciliation, image policy, correlation diagnostics, Gateway-wide connection quotas, and process tracing                                | Public unit/race/build plus one repeatable local Compose fixture child trace; the fixture runner owns a host-root-equivalent Docker socket, settlement safely abandons an old generation but is not active-turn recovery, process attach is not wired to restart recovery, and there is no private runnerd, VM/rootless-container isolation, or deployed failover evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Git execution                                    | Explicit Local and assignment-bound runner backends for branch list, bounded staged/unstaged workspace diff, patch support, and patch application; trusted-root-only diff requests; bounded non-cacheable patch/path responses; external-diff/textconv denial; logical-root and repository-relative result validation; remote command/stdout/stderr suppression; stable runner errors; no Local fallback. The explicitly non-production broker fixture exposes bounded local Git Smart HTTP for one fixed repository and uses an update hook to exercise authenticated clone plus fast-forward sandbox push while denying main, deletion, non-fast-forward, wrong-token, and foreign-assignment operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Concrete runner Git client plus real GitLab Smart HTTP broker, OAuth exchange, project/branch/MR policy, audit, and broker-owned committed branch/MR diff                                                                                                                                                                                                                                                                                                                           | Public unit/race/API/client, zero-Docker local Smart HTTP coverage, and a repeated complete Compose fixture clone/push/negative-policy/Gateway-MR run; no GitLab, deployed broker, OAuth, real project authorization, or deployed MR evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Localhost preview                                | Typed `preview` capability and preview-origin network allowlisting; main-owned injected resolver client with assignment, port, normalized relative-path, authorization epoch/abort signal, fixed private-failure errors, and returned-prefix/token validation; Remote-only typed IPC/preload launcher; single-instance Workbench port/path panel resolves a fresh main-only URL on open/refresh and opens a separate sandboxed no-bridge WebContents with an ephemeral partition, watermark, prefix-only network policy, export/input denial, and authorization cleanup; remote workspace file preview reads through `tuttid` instead of Local host files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Concrete private authenticated assignment-port resolver/proxy and short-lived preview-ticket issuance/revocation policy; the Local Browser and arbitrary URL opener remain unavailable                                                                                                                                                                                                                                                                                              | Public unit/type/build, built-preload smoke, and real-Electron protocol-fixture window/cleanup plus crash-reporter-denial coverage only; no deployed proxy or real-network end-to-end preview evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Workspace changes and merge-request desktop flow | Typed `git` and `merge-request` policy inputs; Remote-only in-memory Workspace changes panel over the daemon trusted-root bounded diff contract; separate merge-request status/create-or-update panel and renderer service; MR capability requires explicitly injected private status and ensure clients; public main accepts only assignment intent, generates a UUIDv4 idempotency key, owns capability/token/epoch/abort barriers, strictly normalizes results, suppresses private errors, never auto-retries the mutation, and contains no default Gateway route or wire schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Private runner implementation; concrete MR clients and broker/control-plane API; GitLab OAuth exchange; broker-owned committed branch/MR diff and authoritative idempotency persistence; server-side policy-derived MR create/update behavior                                                                                                                                                                                                                                       | Public unit/type/build coverage only; no deployed runner, broker, authoritative idempotency store, or end-to-end MR evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Enterprise API contracts                         | Desktop runtime/bootstrap contracts, protocol-neutral execution contracts, public `@tutti-os/sandbox-assignment-contracts` metadata for `Assignment`, strict V1 lifecycle/WebSocket-ticket/MR/output-promotion/metadata-audit envelopes, plus the V2 `Room`/`RoomMember`/`AgentGrant`/`AgentLease`/replayable `RoomEvent` and workspace-revision projections; fail-closed materialized policy/quotas, `RuntimeSession`, authoritative versus caller/edge/New-API audit identity, exact source-state lifecycle actions, required version preconditions, idempotency receipts/results, capabilities, transition helpers, and strict defensive runtime decoders for every published aggregate; daemon OpenAPI remains scoped to real `tuttid` HTTP routes; the New API harness checks bounded Responses/Messages SSE text/tool streams, client abort, exact denied-model status, and sanitized request IDs with stdin-only credential input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | The private Gateway/control-plane repository must still own deployed REST/WebSocket routes, ticket issuance, MR, output-promotion, audit-query services, authorization, token exchange, persistence, atomic CAS/idempotency storage, provisioning-failure reconciliation, and outbox reconciliation; private evidence must still prove live New API compatibility, provider-side cancellation where supported, credential revocation, retained-record lookup, and audit approvals   | Package-level type/build/test coverage plus adversarial decoder review and zero-network New API wire mocks only; no deployed private contract, live New API run, LLM proxy, credential exchange, retained-record lookup, or compatibility evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Control plane and platform                       | No public production service is claimed; `tools/docker-simulations` contains explicitly non-production plaintext protocol fixtures, including a SQLite-WAL control-plane reference service that owns assignment lifecycle CAS/idempotency, output-promotion approval, and metadata-only audit rows behind an internal service-token/actor boundary. The suite also contains an ephemeral ES256 OIDC server whose tool test verifies S256 PKCE, signatures, `at_hash`, and refresh rotation; an in-memory Gateway whose raw HTTP Upgrade tests verify one-shot random assignment/route ticket scope and whose real Node WebSocket clients send a bounded probe through the Gateway to the unpublished service-authenticated `tuttid-fixture`, consume scoped ready/echo frames for event and terminal routes, and prove replay rejection; a synthetic LLM proxy whose Gateway-issued short HMAC token is canonical, expiring, assignment-bound, model-allowlisted, and produces content-independent Responses/Messages SSE; a host-socket runner fixture that validates one exact token/assignment/launch generation before Docker and uses an in-memory idempotency tombstone plus a pinned/restricted child container; and a disposable local Git broker fixture that fixes token/assignment/sandbox branch before repository initialization, serves one bounded Smart HTTP repository with a restrictive update hook, accepts only an empty internal MR ensure intent, fingerprints the current source revision, and uses bounded in-memory apply/replay/conflict records. The fixture Gateway accepts only the public V1 assignment/idempotency/correlation MR intent, requires body/header idempotency agreement, exchanges the user fixture bearer for a distinct broker token, makes one non-retried policy-derived MR request, and returns the strict `{ projection, receipt }` effect shape with a stable server audit identity, completion time, operation family, source-bound fingerprint, and replayed original projection. It separately exchanges a distinct LLM fixture token. Every published fixture port is loopback-only and the bounded Gateway host-port override propagates into advertised assignment/ticket URLs. Its reusable Compose smoke sends the probe through both assignment WebSocket routes, routes lifecycle/promotion/audit mutations through the internal control-plane service, exercises the proxied ready/echo frames plus LLM protocol streams and model/assignment/token denials, performs a real restricted child-container lifecycle, fixture clone/fast-forward sandbox push, protected-main and non-fast-forward denial, and Gateway MR source-revision/receipt binding while keeping bearer values out of Docker/Git command arguments and response/log canaries | PostgreSQL, Vault, OIDC RBAC, admin console, trusted Gateway/TLS, shared ticket replay/expiry state, production `tuttid` event/terminal semantics, reconnect and active revocation, Kubernetes/KubeVirt lifecycle, JuiceFS CSI, egress, real LLM proxy/New API exchange/quotas/audit retention, real mTLS runner/workspace isolation/durable owner fencing, real GitLab Smart HTTP/OAuth/project and branch/MR enforcement, durable transactional MR idempotency/audit, audit index | Compose dependency graph, module syntax, loopback publication, isolated OIDC, internal SQLite-WAL control-plane mutation/replay and Gateway-restart receipt recovery, raw upgrade-ticket plus proxied probe/ready/echo-frame consumption, synthetic short-token/SSE, pre-Docker rejection plus fake-Docker generation-idempotency, and zero-Docker fixed-scope Smart HTTP/Gateway MR receipt tests all pass. The full arm64 Linux Compose fixture was also built and its smoke passed repeatedly locally, including a collision-safe Gateway host-port override, digest-pinned JuiceFS startup, event/terminal probe and proxied ready/echo-frame consumption and replay rejection, cross-container Gateway token exchange plus Responses/Messages streams and denial checks, restricted runner-child inspection/cleanup, real Smart HTTP clone/push guards, and Gateway MR source-revision/receipt binding; this is unretained non-production fixture evidence. There is no production control plane, deployed Gateway/WSS proxy with TLS/reconnect/replica state, production identity, live New API or credential exchange, GitLab project/push/MR, PostgreSQL/Vault durability, VM/rootless isolation, CSI storage, or production process trace evidence |
| Nested Docker and storage lifecycle              | Approved read-only filesystem-root routing and mutation denial are implemented public seams; Docker, RWO, snapshot, retention, and promotion remain architecture contracts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Rootless Docker VM image, cgroup/seccomp enforcement, signed images, JuiceFS CSI provisioning, dataset/version binding, RWO volumes, snapshots, retention/destruction, output promotion                                                                                                                                                                                                                                                                                             | No deployed isolation, JuiceFS, retention, or recovery evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Public Remote client composition evidence        | Schema-v7 real-Electron test-only composition fixture covering synchronous pre-ready bootstrap, synthetic PKCE callback/exchange, updater readiness, production renderer plus workspace/no-bridge preview Remote preloads, sandbox/bridge policy, encrypted refresh persistence, loopback HTTPS/WSS with a session-pinned public synthetic certificate, Chromium CORS and server `Set-Cookie` round trip, real route/method denial, permitted assignment-API `401` invalidation with workspace/preview destruction, partition-cookie cleanup, server-observed live event-stream closure, and old/new ticket denial, strict public ticket/receipt decoding plus initial WSS ticket handshake/replay denial, the production renderer event-stream client automatically obtaining a distinct one-shot ticket and restoring its subscription after the fixture closes its first subscribed socket, and an assignment/session/sequence-bound terminal ticket through Remote preload→IPC→main with bidirectional adapter-shaped frames plus replay denial, Remote preload→IPC→main MR ensure/status with a validated UUID idempotency key and rejection of renderer-selected branch fields before the private fixture client, subsequent OIDC logout revocation/credential deletion, main-only interactive preview launch, and separate preview partition/no-bridge policy; focused real-loopback regressions separately compose the production terminal adapter/recovery controller with latest-sequence reconnect and exercise the production desktop event-stream wrapper through two consecutive handshake failures, default 500 ms/1 s backoff, three distinct URL resolutions, restored subscription, invalid-frame diagnostics, and valid-event delivery; the runner isolates state, bounds build/run time, regression-tests POSIX process-group cleanup, redacts token canaries, and validates a fixed success-evidence schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Real company bootstrap/OIDC/Gateway/updater/MR peers, company DNS/proxy/HTTP2/public certificate trust, production Gateway event/terminal streams, platform Keychain/DPAPI, packaged deep links, signed macOS/Windows installers, and every private runtime service                                                                                                                                                                                                                 | Passing `public-client-composition-fixture` plus focused loopback client/adapter evidence only; the loopback server/test certificate are not Gateway or production trust evidence, the loopback `401` is not deployed 60-second offboarding evidence, injected MR responses are not GitLab/Gateway evidence, and the bounded Windows `taskkill` path is not exercised by Linux CI, so this is not production or platform-hardening evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Release, VDI, and production hardening           | Remote-only Enterprise package seam for host directory packages, Linux AppImage, macOS universal DMG/ZIP, and Windows x64 NSIS; Linux x64/macOS/Windows post-package verifier checks fixed identity, isolated ASAR paths, workspace and no-bridge preview Remote preloads, sensitive/resource exclusions, fixed crash-data policy, six Electron fuses, exact Linux AppImage/executable ELF identity, platform layout, and a non-empty non-linked Windows elevation helper; signed macOS command requires an entry-module digest and expected TeamIdentifier and uses separate hardened entitlements; independent native Windows x64 signed command requires a pinned module digest, private `WIN_CSC_*` input, exact expected signer SHA-1/subject, and `Valid` Authenticode plus code-signing/timestamp EKUs and clean chains for main/elevation-helper/installer while emitting only redacted role-level success output; the public Phase 1 VDI launcher validates one x86-64 AppImage, builds a loopback-only version- and Linux/amd64-manifest-digest-pinned KasmVNC/Fcitx/rootless-DinD fixture, performs a real registry-free Compose build/run/localhost probe, writes fixed sanitized evidence, and destroys named volumes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Private product module and full dependency-graph provenance, actual protected certificate and signing service, native signed macOS/Windows release workflows and retained evidence, internal updater, installer/update/rollback and SmartScreen exercises, VM provisioning/access/destruction automation, Kasm signature/SBOM verification, completed manual VDI experience evidence, SBOM/CVE, red team, DR, offboarding, and capacity program                                     | Real fixture-built unsigned macOS arm64 directory and POSIX-host Windows x64 NSIS structural evidence plus public unit/config coverage for the native signed Windows and VDI launcher seams; no real isolated-VM Kasm run was executed here, so there is no Chinese-input/AgentGUI/preview/New-API/GitLab/responsiveness acceptance, published/trusted-signed artifact, native installer/runtime, SmartScreen/update, 20-user latency, DR, egress, credential-leak, or red-team evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| KubeVirt assignment VM foundation                | `tools/enterprise-sandbox/kubevirt` pins KubeVirt `v1.8.2` plus both upstream release-asset hashes, requires an explicit context, fails production preflight closed without an operator-attested Ready hardware-virtualization node, and reuses an install without another download only when the operator-reported version exactly matches the pin. Its development-only Arm64 assignment is halted by default, uses a digest-pinned root disk, two distinct RWO claims, bounded CPU/memory, EFI, no graphics or guest Pod interface, a default-deny NetworkPolicy, and no service-account token. A verifier rejects mutable images, networking, host paths, missing bounds, and hook drift. Because OrbStack does not expose `/dev/kvm` and upstream Arm64 validation permits only `host-passthrough`, the explicitly non-production profile enables KubeVirt's release-coupled hook sidecar and structurally transforms only the final libvirt CPU XML to QEMU `max`; production never enables emulation or that hook                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Dedicated Linux VM nodes with `/dev/kvm`; signed assignment image containing `tuttid`, `runnerd`, LLM and preview proxies, and rootless Docker; controlled VM service network; control-plane lifecycle reconciliation; production RWO/CSI classes; removal of the development CPU hook; workload identity, egress, snapshots, retention, and recovery                                                                                                                               | On one M3 Ultra Mac Studio with OrbStack 2.2.1, KubeVirt reported `Deployed`, an actual Arm64 QEMU/libvirt domain reached `running`, both RWO claims bound, the VM returned to `Halted`, the VMI disappeared, and the existing reference Gateway deployments remained available. This is retained development software-emulation evidence only. It is not hardware-backed isolation, assignment-service routing, performance, untrusted-tenant, pause/resume, or production evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

The Docker Gateway fixture now also exercises the single-person V1 output
promotion seam: an assignment user can submit a canonical output digest, only
a distinct manager fixture identity can approve it, retries replay the original
projection and receipt identity, and audit queries return metadata without the
output path or digest. Compose mode now routes this request through an
unpublished SQLite-WAL control-plane reference service and a Gateway restart
test replays the original lifecycle receipt from the persisted database. The
reference service is still disposable single-process evidence; it is not the
private PostgreSQL/Vault control plane, durable approval platform, or JuiceFS
promotion implementation. A separate lifecycle fixture now walks every V1
assignment state transition with exact version CAS, idempotency replay, and
receipt-bound audit identity. It does not provision a VM, perform a real
pause/resume, or provide production reconciliation.
An OrbStack manifest under `tools/docker-simulations/kubernetes` deploys this
single-assignment reference graph behind ClusterIP services and SSH port
forwarding. It applies default-deny NetworkPolicy and uses a dedicated DinD
engine instead of a host Docker socket. This reference graph still does not run
inside an assignment VM: its DinD Pod is privileged and is explicitly not an
assignment isolation boundary or production deployment evidence.
During implementation, this manifest was applied to one arm64 single-node
OrbStack cluster: all 13 Deployments became available, all six RWO claims
bound, every Service remained ClusterIP-only, the complete fixture smoke
passed through SSH-scoped port forwarding, and subsequent control-plane plus
Gateway restarts replayed an MR receipt with the original audit identity. This
is ephemeral reference-deployment evidence, not an assignment-service-in-VM,
production TLS, or untrusted-tenant isolation deployment.

The same cluster now also has a separate pinned KubeVirt `v1.8.2` foundation.
Production preflight rejects this node because OrbStack exposes no `/dev/kvm`.
With an exact non-production acknowledgement, KubeVirt software emulation and a
development-only structured `onDefineDomain` CPU hook allowed the isolated
Arm64 smoke assignment to create one real QEMU/libvirt domain. The domain
reached `running`, both RWO claims bound, the default service account exposed no
token, the VM halted cleanly, and its VMI disappeared. The retained VM contains
only a digest-pinned CirrOS smoke root and has no guest Pod network; it does not
contain or serve `tuttid`, `runnerd`, the LLM proxy, the preview proxy, or
rootless Docker. It therefore validates the VM lifecycle seam, not the complete
assignment runtime or a production isolation/performance gate.
A second development-only VM manifest now boots the reviewed Arm64 assignment
runtime on the same software-emulated cluster. Its `sandbox` account starts a
systemd-user rootless Docker Engine with delegated cgroup-v2 controllers, loads
the reviewed offline Agent/terminal/DinD images, mounts retained state and
workspace RWO volumes, and serves `runnerd`, fixed-workspace `tuttid`, the LLM
proxy, and preview proxy. External health checks passed one bounded rootless
process plus runner/daemon/preview routes, and the live New API evidence above
passed through that VM. The VM was halted and its disposable workload identity
was revoked/removed after the run; the two data claims were intentionally
retained. This is functional development evidence only, not signed-image,
hardware-isolation, performance, or untrusted-user evidence.
A follow-on live Remote-client smoke routed the public `:9443` Gateway to this
VM and completed a real Codex app-server turn through the self-only LLM proxy
Service. The same run also observed rootless Docker server and Compose versions
through the non-root PTY, fixed workspace/file and Git-diff reads, localhost
HTTP/WebSocket preview, renderer session cookies, scoped REST and one-shot WSS
tickets, and unauthenticated/origin rejection. This corrects two development
integration defects found during the run: the Docker socket now uses an
in-namespace group shared with the terminal container, and the Agent no longer
mistakes VM loopback for child-container loopback.
The separate Remote-client overlay on that cluster now routes terminal REST and
one-shot WSS attachments from the public TLS Gateway to the service-authenticated
`runnerd` reference. `runnerd` starts a digest-pinned, non-privileged,
quota-bounded terminal container with the fixed assignment workspace and the
live OIDC/REST/WSS smoke proves shell, Docker Engine, and Compose output through
that route. The same runner exposes bounded process stdin/signal/exit and
Git/provider reference routes. Interactive Agent requests use the immutable
approved Harness command policy; the deployed reference has completed real
Codex and Pi turns. `runnerd` derives and injects a fixed assignment-scoped
provider configuration and passes only a process-scoped LLM broker token to the
child, rather than forwarding client-selected provider URLs or arguments. Pi's
ACP bridge is paired with the pinned Pi CLI, maps Tutti model ids onto the
`tutti-sandbox` provider namespace, and does not reinterpret permission tier
`auto` as a Pi thinking mode. Its per-turn output request is capped at 4096
tokens to fit the finite reference assignment quota. The checked-in overlay now enables the tuttid
fixed composition and uses disposable TLS 1.3/mTLS certificates for those
private calls; the live smoke additionally proves the single-provider policy
and runner-backed Git diff. The overlay now carries the approved Codex runtime
image built from a digest-pinned base. Its LLM proxy uses mTLS assignment-token
exchange and forwards to the direct New API origin. A normal-language smoke
must reject the synthetic `TUTTI_AGENT_RUNTIME_OK` fixture response before the
result counts as live inference evidence. New API's current Responses
compatibility route rejects `max_output_tokens`, so the proxy validates the
bounded client value and omits that optional hint upstream while the short
token remains the server-side quota boundary. The outer DinD Pod remains
privileged, the reference service path is not inside the separate KubeVirt VM,
and there is no rootless inner engine, durable lease/orphan recovery, Vault
identity, or untrusted-tenant isolation evidence.
The fixture also exposes a separate `/ws-ticket-v1` contract-only route that
returns strict WSS ticket/receipt envelopes; the existing plaintext WebSocket
route remains the deliberately non-production experience path and is not
presented as Remote Gateway evidence.

Do not describe Enterprise Sandbox as production-ready until the private
services, platform controls, and acceptance evidence in this document exist.
