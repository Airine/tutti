# Workspace Domain

This document defines the current `workspace` domain boundaries inside `services/tuttid`.

## Purpose

The `workspace` domain owns the daemon's workspace catalog.

The current workspace record includes:

- `id`
- `name`
- `lastOpenedAt`

The domain supports catalog CRUD plus "open workspace" semantics through `tuttid` HTTP APIs and persists data in the local SQLite database.

A workspace record is not a persisted binding to one host-local directory.
Workspace file access is resolved at runtime by an injected
`workspacefiles.WorkspaceResolver` when the host supplies one. With no injected
resolver, Tutti Local preserves its current user-home/path-aware behavior and
uses the resolved host absolute root instead of the legacy `/workspace` alias.

Enterprise Sandbox remote hosts compose files through
`NewFixedAssignmentFileService`, supplying a fixed resolver and policy as
independent dependencies. The resolver binds one assignment/workspace ID to one
physical root and a client-safe logical root (default `/workspace`). These are
public daemon seams, not assignment provisioning or tenant isolation by
themselves.

Fixed daemon composition additionally installs the daemon-owned
`FixedAssignmentFilesAdapter`; merely placing `LocalFilesAdapter` behind the
fixed resolver is rejected.

## Current Code Layout

```text
services/tuttid/
  api/workspace/
    files.go
    service.go
    types.go
  biz/workspace/
    model.go
  data/workspace/
    fixed_assignment_files.go
    local_files.go
    store.go
    sqlite_store.go
    migrations.go
  service/workspace/
    fixed_assignment_workspace_resolver.go
    files.go
    service.go
```

## Layer Responsibilities

### `api/workspace`

Owns workspace transport support for the generated daemon HTTP adapter:

- `CatalogService` interface consumed by `api/DaemonAPI`
- mapping from domain models to generated OpenAPI response models
- mapping between generated workspace file DTOs and shared
  `packages/workspace/files` domain values

Request and response DTOs are generated from `services/tuttid/api/openapi/tuttid.v1.yaml`.
Do not reintroduce hand-maintained workspace HTTP DTOs or a parallel workspace HTTP handler.

`api/workspace` should not contain SQL or local file access.

### `biz/workspace`

Owns the smallest shared domain model that both `service/` and `data/` need:

- `Summary`

Keep this layer small and domain-local. Do not move HTTP DTOs here.

### `service/workspace`

Owns use-case orchestration:

- validate required business inputs
- generate workspace IDs for create
- update recent-open metadata when a workspace is opened
- resolve workspace-scoped capabilities without binding the catalog record to a
  stored host path
- keep fixed-assignment resolver and policy dependencies private inside
  `FileService`; the zero-value/literal `FileService{Adapter: ...}` retains the
  Local resolver behavior
- provide `FixedAssignmentWorkspaceResolver` for hosts that must bind exactly
  one assignment ID to one configured physical and logical root
- provide `NewFixedAssignmentFileService` as the validated external composition
  path for a fixed resolver and an independently stored policy
- provide `FixedAssignmentCatalogService` as the immutable one-workspace
  projection used by fixed-assignment composition
- compose the shared `packages/workspace/files` domain service with
  daemon-owned adapters
- accept transport-agnostic inputs
- return domain results for transport mapping
- call the configured store

Exception:

- `WorkbenchSnapshot*` is a shared repository-owned contract synchronized from
  `packages/workbench/snapshot`
- `service/workspace` may consume the shared `packages/workbench/service`
  package, including the synchronized Go snapshot contract it owns, when that
  avoids a parallel hand-maintained mirror type
- this exception does not move HTTP decoding, status-code mapping, or
  route-specific validation ownership out of `api/workspace`

`service/workspace` should not write HTTP responses, shape HTTP DTOs, or perform direct SQL.

### `data/workspace`

Owns concrete persistence for the `workspace` domain.

Current responsibilities:

- define the `CatalogStore` interface
- expose `ErrWorkspaceNotFound`
- open the SQLite store
- run schema migration
- implement CRUD and open semantics against the `workspaces` table
- implement the daemon-owned local workspace file adapter that maps paths under
  the runtime-resolved host root; the current local-host implementation resolves
  that root from the user's home directory instead of a persisted workspace
  field
- implement the separate fixed-assignment adapter that pins one root handle,
  uses Linux kernel-relative confinement and mount-ID checks, and never expands
  into Local host-path behavior

`data/workspace` must not depend on `api/workspace`.

## Workspace Root Resolver Contract

`FileService` composes the shared workspace-file domain through two construction
paths:

- a normal `FileService{Adapter: ...}` has no private injected resolver or
  policy, resolves the Local user's home, and keeps the existing
  `PathAwareWorkspaceResolver` behavior that may expand an absolute Local path
  to its filesystem volume root
- `NewFixedAssignmentFileService(adapter, resolver, policy)` requires all three
  non-nil dependencies and stores resolver and policy independently. Normal
  resolution delegates to the supplied resolver; path-aware resolution
  delegates when it also implements `PathAwareWorkspaceResolver`, otherwise
  `FileService` validates against the injected logical root. The Local
  absolute-path expansion logic is bypassed

The enterprise fixed resolver is configured with
`FixedAssignmentWorkspaceResolverConfig`:

- `AssignmentID`: the only accepted workspace ID
- `PhysicalRoot`: the server-side assignment working-tree root
- `LogicalRoot`: the client-visible root; defaults to `/workspace`
- `ApprovedReadOnlyRoots`: trusted logical/physical bindings for assignment input
  datasets. Each logical root must be a canonical, non-overlapping strict
  descendant of `LogicalRoot`; each existing physical directory is
  canonicalized and duplicate physical roots are rejected

`NewFixedAssignmentWorkspaceResolver` validates this configuration and returns
a `FixedAssignmentWorkspaceResolver` implementing both
`workspacefiles.WorkspaceResolver` and
`workspacefiles.PathAwareWorkspaceResolver`. It also implements the daemon-owned
`FixedAssignmentWorkspacePolicy` capability. Host composition passes the policy
to `NewFixedAssignmentFileService` separately from the resolver. Consequently,
a telemetry or other path-aware resolver decorator does not need to expose the
policy itself and cannot silently disable upload blocking, error sanitization,
or recursive-copy validation. Constructing a fixed service without the
independent policy fails. Before any root reaches a file adapter, `FileService`
asks that policy to bind the requested workspace ID and the complete resolver
result. This validation runs after both base resolution and every path-aware
resolution.

For a fixed assignment resolver:

- an empty or different workspace ID fails
- a resolver that ignores the requested workspace ID still cannot select a
  root, because policy validation independently checks the request
- every resolver result must exactly match either the configured writable root
  or one configured approved read-only root, including workspace ID, logical
  root, and physical root; a decorator cannot redirect a path to an unapproved
  root before adapter dispatch
- relative paths resolve under the configured logical root
- path-aware search rebases a relative `within` through the default logical
  root before normalizing it against a selected approved root; adapters receive
  `/workspace/input/sub`, never `/workspace/input/input/sub`
- absolute client paths are accepted only inside the configured logical root;
  a physical absolute path is server configuration, not valid client input
- a path cannot cause resolution to widen to `/` or another volume
- a filesystem or volume root cannot be configured as the assignment physical
  root
- the configured physical root is canonicalized, and existing symlink ancestors
  are resolved before access; a target resolving outside that root fails
- recursive copy policy first binds the requested source to the exact assignment
  root, but never prewalks descendants through ambient physical names. A
  workspace process could otherwise exchange an inspected directory for an
  absolute symlink while `filepath.WalkDir` descends and make the trusted daemon
  scan outside the assignment. The fixed adapter performs the authoritative
  recursive validation from pinned parent descriptors with `O_NOFOLLOW`; stable
  and raced symbolic links or special files fail without materializing their
  targets. Tutti Local preserves its existing trusted-host copy semantics and is
  rejected by fixed daemon composition
- a missing recursive-copy source maps to the stable
  `workspacefiles.ErrEntryNotFound` classification without exposing its
  physical path
- host-path upload and preflight requests are rejected before reaching the
  local file adapter, so a client cannot import VM service-zone paths
- fixed-assignment service errors preserve allowlisted domain classifications
  but replace unknown adapter/filesystem failures with a generic operation
  error, so client-facing errors do not include the configured physical root
- the physical root is configured by trusted host composition, never by an HTTP
  request or renderer input
- approved read-only roots are also trusted composition, never request data.
  `FileService` checks every create, write, delete, move, rename, copy, upload,
  and upload-preflight path before adapter dispatch and returns
  `workspacefiles.ErrReadOnlyPath` for a protected logical prefix. The concrete
  adapter repeats the same mutation fence, so a resolver decorator or direct
  adapter call cannot turn a dataset root writable. Entry-level mutations also
  protect logical ancestors of an approved root, preventing rename, delete, or
  replacement of the namespace that contains it. Move and rename checks cover
  the derived final target, not only its parent directory, so a writable parent
  cannot be used to create a hidden shadow at an approved logical root. Copy's
  collision-derived name is selected from live directory state, so the concrete
  router authorizes that exact target immediately before the fd-relative copy

Fixed composition now reuses this boundary in three public service seams:

- Agent create, live discovery, and resume resolve only a client-safe logical
  session cwd and never expose the physical root
- `RunnerTerminalExecutionBackend` binds PTY starts and durable attaches to the
  assignment, preserves the exact opaque runner PTY ID, and normalizes cwd
  beneath `/workspace`
- `RunnerGitExecutionBackend` binds branch and patch operations to the same
  assignment/logical root without Local fallback

The concrete runner clients must repeat path and assignment authorization on
the server. The public desktop now keeps authenticated localhost preview intent
assignment-bound and opens the resolved URL only in its main-owned hardened
preview WebContents. The private resolver/proxy must still derive the served
port root from this same assignment root and repeat path authorization.

The resolver's lexical/canonical check remains defense in depth, but fixed
composition no longer sends the resulting physical string to the Local
adapter. `FixedAssignmentFilesAdapter` pins an `os.Root`; on Linux it derives
the `openat2` dirfd from that exact root, uses `RESOLVE_BENEATH`,
`RESOLVE_NO_MAGICLINKS`, and `RESOLVE_NO_XDEV`, and checks the `statx` mount ID
of actual opened handles. Do not independently reopen a validation root and an
operation root: a rename/symlink swap between those opens can make the check and
the file operation target different trees. Copy and delete must also avoid an
`Lstat`-then-open gap for the final entry. They open each final and descendant
name from its pinned parent descriptor with `O_NOFOLLOW` plus Linux
`RESOLVE_NO_SYMLINKS`, then carry the resulting directory descriptors through
recursion. Recursive copy rejects symlinks and special files; raced create or
copy failures prefer a bounded partial target over unsafe path-based cleanup.

Relative symlinks may resolve for read, write, and list only within the same
pinned root and mount. Copy and delete reject final or descendant symlinks at
the actual no-follow open, including a concurrent atomic name exchange;
out-of-root, magic-link, bind-mount, and sub-mount escape attempts fail. Linux
`openat2` support is a fixed-daemon startup requirement. Darwin is retained for
local development coverage, not production isolation, and Windows remote
clients do not host the fixed daemon. KubeVirt mount namespaces and private
runner-side physical-path validation remain separate required boundaries. The
public resolver and runner-facing adapters are fail-closed integration seams,
not tenant-isolation evidence by themselves.

When approved read-only roots are configured, fixed composition installs
`FixedAssignmentFilesRouter`. The router retains the existing writable
`FixedAssignmentFilesAdapter` unchanged and creates a separate adapter, pinned
`os.Root`, kernel-validation descriptor, and mount identity for every approved
root. Read, direct directory listing, directory-tree prefetch, and search scoped
with `within` to that root use the selected read-only adapter. The writable root
continues to reject every unapproved mount via `RESOLVE_NO_XDEV`; an approved
root also rejects any nested mount or symlink escape relative to itself. Never
make an approved dataset work by removing `RESOLVE_NO_XDEV` from the writable
root.

On Linux, fixed composition additionally requires each approved root's actual
mount to report `ST_RDONLY`; startup fails otherwise. This check complements,
but does not replace, the private provisioner's read-only mount namespace and
runner enforcement. Darwin keeps the service and adapter mutation fences so the
composition is testable during local development, but it deliberately does not
claim kernel mount-read-only validation and is not a production fixed-daemon
target.

The router synthesizes approved roots into logical parent listings one path
segment at a time. The synthesized entries are metadata-free directories:
they expose only logical path/name, directory kind, and `HasChildren=true`.
Missing writable ancestors are valid, multiple roots sharing an ancestor are
deduplicated, hidden segments follow `includeHidden`, writable siblings remain
visible, and the normal directories-first/name ordering is retained.
Directory-tree snapshots therefore prefetch the virtual chain and switch to the
approved root's pinned adapter when they reach the actual dataset root.

Collision handling is part of the security contract. Every existing writable
component or same-name child in a virtual chain is opened from an already pinned
descriptor with the no-follow helper and checked against the writable root's
mount identity. A directory may merge with the virtual namespace; a file,
symlink, special entry, or different mount fails closed. Do not replace this
with `Lstat` followed by an ambient path open. Reading a virtual parent as a
file is rejected, and a writable entry at or below the approved root cannot
override the independently pinned dataset adapter.

Workspace-wide search and search scoped to a virtual parent merge the writable
tree with every approved root below that logical scope. The router first checks
each existing virtual-chain collision from pinned descriptors without following
links. It then collects unscored candidates through each root's independently
pinned adapter, rebases read-only candidates to the writable logical root, and
applies one global score/order and one normalized result limit. Queryless search
keeps the existing file-only `Name`, then `Path`, ordering. The returned
`SearchResult.Root` is the writable logical root; a search scoped to an approved
root or one of its descendants remains a single-root operation.

The writable walk applies namespace policy before candidate accounting or
ranking: an ancestor of an approved root is traversed but never emitted, while
the approved root and all of its writable shadow descendants are neither
emitted nor traversed. A high-scoring shadow therefore cannot consume the
candidate cap or result limit. Missing writable virtual parents remain valid;
real parents and exact collisions must be same-mount directories. Files,
symlinks, special entries, and different mounts fail the entire merged search
closed. Hidden/noise segments between the requested scope and an approved root
follow the normal search visibility rules.

Candidate protection remains per physical root, while result `limit` is global.
Sources run in deterministic writable-root-then-logical-root order under one
absolute `SearchInput.Deadline`; deadline exhaustion returns the candidates
already collected as the existing partial-success contract. External context
cancellation and every non-deadline root, mount, or path-policy failure discard
all collected candidates and return a zero result plus the error. Scan cost is
therefore linear in the trusted number of approved roots. Private assignment
policy must bound that root count and provision a deadline appropriate to its
dataset sizes. Prefer separate service-zone physical mounts mapped to the
approved logical roots.

## Fixed Assignment Catalog

`NewFixedAssignmentCatalogService` accepts one assignment ID and display name
from trusted composition. Construction idempotently creates or reconciles that
exact record in the existing catalog store. Its public behavior is deliberately
narrow:

- list and startup return exactly the configured assignment
- get and open accept only that assignment ID
- create, update, and delete are immutable-policy errors
- a foreign ID maps to the canonical not-found sentinel without revealing
  whether another Local or historical record exists
- records outside the assignment are neither enumerated nor mutated

Fixed-assignment `wiring.go` uses this service instead of the Local catalog.
The private control plane still owns assignment lifecycle and provisioning; a
SQLite projection in one daemon is not that control plane.

## Fixed Assignment Workbench Snapshot

`FixedAssignmentWorkbenchService` decorates the normal durable snapshot service
with the same immutable assignment ID. Both `GetSnapshot` and `PutSnapshot`
reject a different workspace before the backing store is called, so a client
cannot use Workbench state APIs to manufacture or read another workspace
namespace. Fixed composition installs this decorator; Local composition keeps
the ordinary `WorkbenchService`.

This protects the public daemon projection only. The Gateway must still bind
the authenticated subject to the assignment, and the private platform must
isolate each daemon database and volume.

## HTTP Surface

OpenAPI is the single source of truth for exact request and response shapes, as described in [API Contracts](./api-contracts.md):

```text
services/tuttid/api/openapi/tuttid.v1.yaml
```

This section records the workspace domain semantics behind the current generated HTTP surface, not a parallel schema.

Current workspace route semantics:

| Route                                    | Domain meaning                                                                                                                                                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/workspaces`                     | Lists the workspace catalog.                                                                                                                                                                                   |
| `POST /v1/workspaces`                    | Creates a workspace record.                                                                                                                                                                                    |
| `GET /v1/workspaces/startup`             | Resolves startup through the composed catalog policy: Local may restore/create its fallback, while fixed assignment returns only its initialized assignment. Desktop does not infer policy from the full list. |
| `GET /v1/workspaces/{workspaceID}`       | Reads one registered workspace by id.                                                                                                                                                                          |
| `POST /v1/workspaces/{workspaceID}/open` | Marks the workspace as recently opened and is used by desktop startup and dashboard launch flows.                                                                                                              |
| `PATCH /v1/workspaces/{workspaceID}`     | Updates mutable workspace catalog fields.                                                                                                                                                                      |
| `DELETE /v1/workspaces/{workspaceID}`    | Removes the workspace from the catalog.                                                                                                                                                                        |

Workspace file route semantics:

| Route                                              | Domain meaning                                                                 |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /v1/workspaces/{workspaceID}/files/directory` | Lists direct children for one logical workspace directory.                     |
| `GET /v1/workspaces/{workspaceID}/files/search`    | Searches workspace files by logical path using shared filename-first scoring.  |
| `PUT /v1/workspaces/{workspaceID}/files/file`      | Creates one empty file under the current runtime-resolved host root.           |
| `PUT /v1/workspaces/{workspaceID}/files/directory` | Creates one directory under the current runtime-resolved host root.            |
| `DELETE /v1/workspaces/{workspaceID}/files/entry`  | Deletes one file or directory; deleting the runtime-resolved root is rejected. |

In the current Local composition, workspace file responses use paths under the
runtime-resolved host root, such as `/Users/example/project/src/main.ts`, rather
than the legacy `/workspace/...` alias. A host using
`FixedAssignmentWorkspaceResolver` exposes its configured logical root, normally
`/workspace`, and does not expose its VM physical root.

Workspace file routes operate on logical paths only. They must not imply that a
workspace catalog record persists a bound host directory. In the default
`tuttid` Local implementation, the logical root is the user's home directory at
runtime. Enterprise remote composition must use the validated fixed service
constructor and support only its assigned workspace ID.

## Workspace File Search Ranking Rules

Workspace file search is a product-facing relevance surface, not just a raw
filesystem scan. When changing `GET /v1/workspaces/{workspaceID}/files/search`
or the shared scoring logic in `packages/workspace/files`, keep these rules:

- backend search owns primary relevance; the daemon should return the right
  candidates in the right order before any renderer-specific presentation work
- renderer search UI may still apply lightweight grouping or stale-result
  suppression, but it must not become the primary place where workspace-file
  relevance is fixed
- filename-first relevance is the default behavior; a query that does not
  express path intent should strongly prefer basename matches over deep-path
  fallback matches
- path-aware relevance should activate when the query expresses path intent,
  especially when it includes `/`; in that mode, score by path-segment order
  and segment-prefix quality rather than treating the entire path as one loose
  string
- direct visible-label matches should outrank hidden-term or fallback-only
  matches; do not let a candidate rank highly just because the query can be
  stretched across an unrelated deep path
- prefix and tight-span matches should receive a strong bonus; contiguous or
  near-contiguous matches near the start of a basename or path segment should
  beat scattered subsequence matches
- deeper paths, hidden paths, and known noise directories should carry a clear
  penalty unless the query explicitly targets them
- daemon-owned workspace file browse and search endpoints should own hidden-item
  filtering behind one shared `includeHidden` switch; default behavior should
  exclude dot-prefixed files and directories, and renderer packages should not
  re-implement that filtering in parallel
- direct file-manager reveal or navigation requests whose target directory path
  already contains a dot-prefixed segment may set `includeHidden` for that
  request only; do not persist this as a global "show hidden files" mode
- search behavior should preserve enough metadata for the caller to explain the
  result, such as whether the primary hit came from basename or path matching
  and, when practical, the matched character positions for highlighting

Current inspiration:

- small candidate sets should follow Codex-style local fuzzy ranking: prefer
  visible-name hits first, then fallback terms, while rewarding prefix and
  tight-span matches
- file-path search should follow a dedicated path-search model rather than
  forcing one generic loose-string matcher to handle both basename and
  hierarchical path intent

Review questions for workspace-file search changes:

1. Does the change improve backend relevance directly, or is it trying to hide a
   backend ranking problem in renderer-only code?
2. For queries without `/`, do obvious basename matches still beat deep-path
   incidental matches?
3. For queries with `/`, does the scorer respect segment boundaries and segment
   order instead of rewarding arbitrary scattered path subsequences?
4. Can the UI still explain why the top result won, either from score shape,
   match target, or highlight metadata?

## Error Semantics

Current rules:

- empty `name` returns `400`
- empty `workspaceID` returns `400`
- missing workspace returns `404`
- missing workspace file entries return `404`
- invalid workspace file paths, read-only path mutations, root deletion, path
  escape attempts, and invalid entry kinds return `400`; read-only mutations
  retain `workspacefiles.ErrReadOnlyPath` inside the domain while using the
  existing `invalid_path` protocol reason
- unexpected store failures return `502`

Workspace API handlers should classify domain and adapter failures through
`services/tuttid/apierrors` before writing HTTP responses. For this domain:

- stable client behavior should depend on protocol `code` plus optional `reason`
- interpolation context should flow through structured `params` when needed
- `developerMessage` is diagnostic support and must not become renderer-owned UI copy
- domain-specific sentinel errors still originate from `data/workspace` and
  shared workspace-file packages, but transport mapping belongs at the API seam

The not-found sentinel for this domain is `data/workspace.ErrWorkspaceNotFound`.
The shared workspace file domain owns file-specific sentinels such as
`workspacefiles.ErrEntryNotFound`, `workspacefiles.ErrPathEscapesRoot`,
`workspacefiles.ErrReadOnlyPath`, and `workspacefiles.ErrRootDeleteForbidden`.

## Local Storage

The `workspace` domain currently persists to the daemon-local SQLite database:

- default path: `<state-dir>/tuttid.db`
- state root rules are defined in [Local State Storage](./local-state-storage.md)

Current schema in `data/workspace/migrations.go`:

```sql
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at_unix_ms INTEGER NOT NULL,
  updated_at_unix_ms INTEGER NOT NULL,
  last_opened_at_unix_ms INTEGER
);
```

`migrations_terminals.go` additionally owns
`workspace_terminal_runtimes` and `workspace_terminal_output_chunks` for the
fixed-assignment durable terminal path. These tables are not a Local desktop
content cache. They contain bounded safe session metadata, one opaque runner
PTY ID, a compare-and-swap `last_seq`, terminal outcome fields, and bounded
output chunks. They must never contain initial input, environment, physical
workspace paths, runner endpoints, mTLS material, credentials, or raw runner
errors.

Terminal durability is service-orchestrated and data-persisted:

- Local terminal construction remains in-memory and terminates active PTYs when
  the daemon closes
- fixed-assignment construction requires both a durable runner backend and a
  `TerminalRuntimeStore`; it restores synchronously before the API is exposed
- durable output and gap ends require runner-owned global sequences in
  `1..9007199254740991`; output/gap checkpoints commit before service broadcast,
  daemon-local synthetic cursors are forbidden in this mode, and attach cursors
  remain in `0..9007199254740991`
- daemon close detaches active runner streams without changing their active
  rows; explicit terminal termination persists the ended state before its exit
  event
- terminal end state also commits before its public event. If persistence
  cannot commit a safe terminal state, the manager closes every terminal
  stream, terminates active peers, rejects subsequent terminal work with
  service-unavailable until restart, and never publishes the uncommitted state
- recovery validates metadata and active capacity, prunes excess ended rows,
  and only then loads replay output for the retained set. Before listing the
  assignment, the SQLite adapter rejects any terminal row owned by another
  workspace so a reused/mis-mounted volume cannot hide foreign state behind a
  filtered query
- live subscriber overflow closes that subscriber so it must reconnect and
  replay; terminal events are never silently discarded. Each live session is
  capped at eight subscribers, and terminal event delivery closes all remaining
  live channels when the session ends
- mutation timestamps are logical non-decreasing metadata, not CAS authority;
  sequence/state ownership survives VM pause or wall-clock rollback
- ended retention deletes both runtime and output rows, while active sessions
  are never evicted to satisfy the ended-session limit

Current query behavior:

- list order is `last_opened_at_unix_ms DESC, updated_at_unix_ms DESC, id ASC`
- create sets both `created_at_unix_ms` and `updated_at_unix_ms`
- update refreshes `updated_at_unix_ms`
- open refreshes both `updated_at_unix_ms` and `last_opened_at_unix_ms`

## Review Rules

When reviewing `workspace` changes, ask:

1. Does the new type belong to `api/workspace`, `biz/workspace`, `service/workspace`, or `data/workspace`?
2. Is a transport DTO being pushed into global `types/` instead of staying under `api/workspace`?
3. Is `data/workspace` depending on `api/workspace` by accident?
4. Is a persistence concern leaking into `service/` or `api/`?
5. Is the new field or behavior reflected in the HTTP contract, recent-open semantics, and SQLite schema where needed?
6. Does host composition preserve the Local nil-resolver default while remote
   composition uses `NewFixedAssignmentFileService` with both a fixed resolver
   and an independently supplied policy?
7. Can any absolute path, alternate workspace ID, symlink, or mount widen the
   configured assignment root?
8. Does fixed composition validate both base and path-aware resolver results
   against the independently stored policy before adapter dispatch?
9. Does every approved read-only root retain its own pinned descriptor and mount
   identity, keep the writable root's `NO_XDEV`, and reject mutations in both
   service and adapter layers?
10. Does durable terminal recovery preserve the exact PTY ID privately, validate
    assignment/session/cwd/state/output before attach, and avoid projecting it
    into HTTP, logs, or client state?
11. Can any terminal event become visible before its durable sequence
    checkpoint, or can daemon shutdown accidentally terminate runner-owned
    active PTYs?
12. Does every durable output frame have a positive authoritative runner
    sequence, and does backpressure force replay instead of dropping events?
13. Does a persistence fault close the complete terminal subsystem without
    broadcasting an uncommitted state, and does the private runner reconcile
    rows whose termination could not be persisted?
