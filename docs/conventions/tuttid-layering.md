# Tuttid Layering

This document defines the internal layering rules for `services/tuttid`.

## Purpose

`tuttid` is the primary business core for the open-source Local product. It
also owns public fixed-assignment policy and execution-adapter seams reused by
Enterprise Sandbox; the private control plane and platform remain outside this
repository.

Its directory structure should follow a clear layered desktop-daemon model,
while remaining scaled to the current size of `tuttid`.

## Current Layout

```text
services/tuttid/
  main.go
  wiring.go
  wiring_composition.go
  app/
  api/
  biz/
  data/
  integration/
  server/
  service/
  types/
```

## Layer Responsibilities

### `main.go`

Owns process bootstrap only:

- logger setup
- signal handling
- startup error handling
- calling into `app`

`main.go` should not contain domain logic or route wiring details.

### `wiring.go`

Owns composition root responsibilities:

- open local backends
- run migrations
- construct services and handlers
- register route dependencies
- close long-lived resources on shutdown

`wiring.go` is allowed to know concrete implementations.
Other layers should depend on interfaces or narrow collaborators whenever possible.

### Runtime-Specific Composition

The composition root has two deliberate modes:

- Local composition installs the existing Local workspace catalog/files,
  terminal and Git backends, Local process transport, provider status/model
  discovery, provider targets, setup/preparation, user-project, and managed
  credential behavior.
- fixed-assignment composition requires a trusted assignment ID/name, fixed
  physical/logical workspace root, explicit terminal and Git backends, and an
  immutable provider runtime manifest. It installs the one-workspace catalog,
  assignment-bound Workbench snapshot service, fixed file resolver/policy,
  logical Agent cwd resolver, fixed provider model/target projections, a
  required assignment-runner readiness probe, required provider-command mode,
  and fixed Agent feature policy. The target projection is derived only from
  the manifest and fails if none of its providers fit the current
  first-iteration AgentTarget contract; it never reads user/custom SQLite
  targets. Manifest presence is not runtime readiness: missing, failed, or
  inconsistent runner probe results remain unknown/unavailable. Local runtime
  preparation, provider discovery/install, the Local `agent-context` CLI
  provider, external conversation imports, App Center, Browser/computer-use,
  analytics, Issue Manager and its reconcile queue, Local user projects, and
  Local managed credentials are not composed. Fixed-mode Agent interaction
  stays on the assignment-scoped HTTP services; it must not reuse CLI handlers
  that read daemon-host paths or emit physical attachment paths. Fixed policy
  removes image input and rejects image/skill/mention prompt items before any
  provider or runner side effect; Local prompt behavior remains unchanged.

Fixed composition must pass an assignment-bound runner Agent process transport
alongside the already required runner-backed Git and PTY backends. The Agent
transport constructor binds the trusted assignment and rejects every empty or
mismatched session scope before calling its backend. Its configured logical
root is also authoritative: the adapter rejects missing, non-canonical,
relative, foreign absolute, drive/UNC, NUL, backslash, dot-segment, and parent
traversal cwd values before the runner RPC. The private runner must repeat both
logical and physical path validation server-side. The agent daemon facade
independently rejects custom adapters and transports that were not created by
that scope-bound runner constructor whenever resolver-required mode is
selected. These checks prevent accidental Local fallback or caller-selected
runner scope; private runner authentication, authorization, and isolation
remain the real security boundary.

The runner terminal constructor follows the same root-binding rule. Its
`LogicalRoot` defaults to `/workspace` only for compatibility, may be set to a
different canonical non-root logical path by trusted fixed composition, and is
used to validate both requested cwd and the cwd returned by the runner. Parent
segments are rejected even when normalization would keep them beneath the
root. The fixed workspace resolver likewise rejects `/`, relative, traversal,
backslash, NUL, and non-canonical logical-root configuration so process, PTY,
Git, and file policies cannot disagree about a root-shaped namespace.

Fixed file composition is equally explicit. It must use the daemon-owned
`FixedAssignmentFilesAdapter`, not `LocalFilesAdapter` and not a third-party
adapter that merely implements the marker method. The adapter pins one root
handle; its Linux `openat2` validation descriptor is derived from that same
handle, so validation and operation cannot bind different trees. Its recursive
copy/delete paths carry pinned directory FDs and use final-component
`O_NOFOLLOW`; do not replace that with `Lstat` followed by an `os.Root` open,
because the latter intentionally follows a raced in-root relative symlink.
Fixed composition also compares the immutable assignment/logical-root bindings
reported by the Agent process, Git, and terminal runner adapters against the
resolver result before any module is built. A mismatch is a configuration
error, not a request-time fallback.

These choices belong in `wiring.go`; their validation and business behavior
belong in the owning `service/*` packages. Do not spread runtime-mode branches
through HTTP handlers or persistence adapters. Fixed composition is not a
standalone enterprise deployment: the public constructor still requires
private runner/Git clients, trusted bootstrap data, and platform enforcement.

`wiring_composition.go` owns the mode-specific value and constructor. The
normal process entrypoint continues to call `localDaemonComposition()`.
`newTuttiWiringWithComposition` and `buildTuttiServerWithComposition` are the
same-package process-level injection seams for a private edition; they do not
expose an HTTP, CLI, or environment override that lets an untrusted caller
select fixed mode.

### `app/`

Owns process lifecycle around the HTTP server:

- listen
- shutdown
- signal-aware termination

`app/` should not grow domain-specific behavior.

### `server/`

Owns HTTP server assembly:

- mux creation
- route registration entrypoint
- HTTP middleware such as CORS
- address selection helpers

`server/` should not contain domain request handling logic.

### `api/`

Owns transport-facing HTTP behavior:

- request decoding
- response encoding
- HTTP status selection
- path and method dispatch
- generated API-specific DTOs

Domain transport support should live under its domain package, for example:

- `api/workspace/types.go`

The `api/` layer may depend on:

- `service/`
- domain-local DTOs
- shared helpers from `types/`

The `api/` layer must not depend on concrete persistence details except for narrow sentinel error mapping where needed.

### `service/`

Owns use-case orchestration:

- business workflow sequencing
- validation that belongs to domain behavior
- translating between domain models and API DTOs
- calling persistence and other configured collaborators

`service/` should not perform direct SQL or HTTP response writing.

Execution belongs behind narrow service-owned contracts:

- `service/workspace` owns terminal use cases and selects an explicit Local or
  assignment-bound `TerminalExecutionBackend`
- `service/agent` owns Git branch/patch use cases and selects an explicit Local
  or assignment-bound `GitExecutionBackend`
- the Agent daemon package owns provider session mechanics and consumes the
  protocol-neutral process starter through its process transport

Shared process/PTY wire-neutral contracts live in
`packages/execution/backend`. Concrete mTLS/gRPC runner clients do not belong
in `service/`, and service code must never silently fall back to Local
execution when a fixed backend is absent or fails.

### `biz/`

Owns small, transport-agnostic domain models and domain rules that need to be shared across layers.

Use `biz/` when:

- both `service/` and `data/` need the same domain object
- the type should not live in `api/`
- the type is still domain-local rather than global

Example:

- `biz/workspace/model.go`

Do not turn `biz/` into a giant dumping ground. Keep it domain-scoped and intentionally small.

### `data/`

Owns concrete persistence adapters:

- SQLite access
- migrations
- local file-backed repositories when they belong to persistence

`data/` should depend on:

- `biz/`
- minimal shared helpers from `types/`

`data/` must not depend on `api/`.

Within a domain adapter directory, prefer splitting by responsibility:

- `store.go` for interfaces and sentinel errors
- backend implementation files such as `sqlite_store.go`
- `migrations.go` for schema setup

### `integration/`

Owns process-level and cross-layer black-box tests:

- starting a real `tuttid` process
- exercising real HTTP endpoints
- verifying durable state behavior through the public daemon surface
- covering startup, recovery, and other flows that cross `api/`, `service/`, and `data/`

Use `integration/` when a test is no longer about one layer in isolation.
Keep unit and near-layer tests next to the code they exercise; use `integration/` only for daemon-wide behavior.

### `types/`

Owns cross-domain support code only:

- HTTP helpers
- state path helpers
- truly shared primitives

Do not place domain-local request or response DTOs in `types/`.

## Complexity Guidance

Directory and layering rules exist to clarify ownership, not to maximize file count.

When logic is still small, focused, and easy to understand, prefer the narrowest structure that keeps responsibility clear.
Do not split code into multiple files or layers unless the split creates a clearer boundary.

Prefer keeping code together when:

- it still serves one responsibility
- there is only one implementation
- the control flow is easy to follow in one place
- testing and future changes are not being made harder by the current shape

Prefer splitting code when:

- one unit is carrying more than one responsibility
- transport, domain, and persistence concerns are starting to mix
- a separate interface is needed for multiple implementations
- the current file is becoming harder to understand than the boundary you would introduce
- readers need to jump across several thin files to understand one simple flow

Clear boundaries matter more than symmetric directory shapes.

Do not create a full domain slice until that domain has enough real behavior to justify it.

Examples:

- a simple health endpoint does not need a full `runtime` domain
- a small helper does not need its own package
- a domain does not need `api/`, `biz/`, `service/`, and `data/` on day one if only one slice is real

### Rule Of Thumb

When adding new logic, ask:

1. Is this a new responsibility, or just more code for the same responsibility?
2. If I keep this in the current file, does it become confusing?
3. If I split this out, does the new boundary make the code easier to understand, test, or replace?

If the answer to `2` and `3` is "not really", keep it together for now.

## Dependency Direction

Preferred dependency flow:

```text
main
  -> wiring
    -> app
    -> server
    -> api
      -> service
        -> biz
        -> data
          -> biz
    -> types
```

Practical rules:

- `api` can depend on `service`
- `service` can depend on `biz` and `data`
- `data` can depend on `biz`
- `data` must not depend on `api`
- `biz` must not depend on `api`, `service`, or `data`

## Test Placement

Prefer placing tests according to the responsibility they validate:

- keep unit and near-layer tests beside the owning package with `*_test.go`
- keep process-level and cross-layer daemon tests under `integration/`
- use `testdata/` only for fixtures and sample data, not for test logic

Examples:

- `api/daemon_test.go` for generated daemon adapter behavior
- `data/workspace/sqlite_store_test.go` for persistence behavior
- `integration/blackbox_test.go` for real-process daemon regression coverage

## When To Add A New Domain

Create a full domain slice only when a domain has enough real behavior to justify its own boundary.

When a new domain such as `runtime` or `agent` is introduced, follow the same structure:

```text
api/runtime/
biz/runtime/
data/runtime/
service/runtime/
```

Create only the slices that are justified by actual use. Do not pre-create deep empty trees.

## Review Rules

When reviewing `tuttid` changes, ask:

1. Does this code belong to a transport layer, business layer, or persistence layer?
2. Is a domain-local DTO being pushed into global `types/`?
3. Is `data/` accidentally depending on `api/`?
4. Is `wiring.go` staying as composition root instead of becoming a second service layer?
5. Are empty directories being introduced before they have real ownership?
