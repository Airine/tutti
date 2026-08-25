# @tutti-os/sandbox-assignment-contracts

Public TypeScript contracts for enterprise sandbox assignment metadata.

This package defines the portable shape for assignment lifecycle state,
assignment policy, runtime session metadata, and audit correlation records. It
does not implement the private enterprise control plane, gateway, runner,
GitLab broker, LLM proxy, Vault integration, Kubernetes, KubeVirt, or JuiceFS
adapters.

## Boundary

- Safe to share with desktop clients and internal tooling that need to reason
  about assignment state or policy.
- Not a source of long-lived credentials or private daemon capabilities.
- Host-specific transport, authorization, token exchange, and persistence stay
  in the owning private service or desktop adapter.
- The exported TypeScript interfaces do not validate untrusted JSON by
  themselves. Use the matching `decode*` function at every transport boundary;
  decoders reject unknown fields recursively and return defensive copies.
- Boundary strings must be well-formed Unicode, reject unpaired UTF-16
  surrogates plus C0/C1 and line-separator control characters, and are limited
  to 4,096 UTF-8 bytes and 2,048 Unicode code points. Contract arrays are plain,
  dense arrays limited to 256 entries.

## Lifecycle

Assignments use the durable state machine:

```text
draft -> provisioning -> ready -> running -> paused -> running
ready -> paused
ready/running/paused -> closed -> retained -> deleted
closed -> deleted
```

All lifecycle mutations that cross a service boundary should carry an
idempotency key, the caller's `expectedVersion`, and an
`AuditCorrelationInput`. Callers provide only untrusted correlation and caller
request trace hints. The authenticated edge derives `edgeRequestId`; the LLM
proxy derives `newApiRequestId`; and the authoritative service generates
`auditRecordId` and derives actor, assignment, runtime, and event time before
recording `AuditCorrelation`. A caller-supplied `correlationId` is never an
audit-record identity. The authoritative service must compare
`expectedVersion` atomically; `expectedState` alone is insufficient because a
lifecycle can leave and return to the same state.

The public contract treats `auditRecordId` as a bounded, non-empty opaque
identifier. UUID, ULID, database-key, and allocation semantics belong to the
private authoritative service; clients must not infer a format.

The action helper is source-state aware: `start` is valid only from `ready`,
while `resume` is valid only from `paused`, even though both target `running`.
Successful commands return an `AssignmentLifecycleReceipt`. A repeated key
with the same server-generated request fingerprint replays the original result;
the same key with another fingerprint is a conflict and must not mutate state.
Idempotency keys are scoped by authenticated principal, assignment, and
operation family. A fingerprint covers normalized authorized effect inputs,
including the expected assignment version, but excludes attempt-local trace
fields such as caller and edge request IDs. The receipt serializes that
fingerprint as lowercase `sha256:` plus 64 hexadecimal characters. After
authentication and normalization, a matching durable idempotency record must be
replayed before checking the assignment's current version; otherwise a
successful command's retry would incorrectly fail its now-stale version
precondition. A replay returns the original assignment snapshot and receipt,
not an implicit refresh of current assignment state. The receipt's
`auditRecordId` references the server-generated immutable audit record.

Strict decoders additionally prove that a request's optional `expectedState`
allows its action, that a receipt's action and source/target states agree with
the lifecycle table, and that an applied or replayed receipt advances the
stored version exactly once. A decoded lifecycle result must contain the same
assignment ID, target state, and resulting version as its receipt. If the
assignment snapshot includes `lastMutationAudit`, its audit-record and
idempotency identifiers must also match the receipt rather than an older
mutation.

## Materialized Policy

`AssignmentPolicy` is an effective, fail-closed policy rather than a create
request with unresolved defaults. CPU, memory, disk, PID, LLM request/token/cost,
idle-pause, warm-resume-retention, and post-close retention limits are all
required and positive. The workspace image is pinned by a lowercase SHA-256
digest. Model and capability allowlists are non-empty and contain no duplicate
entries; capability values must be known. The private policy authority still
verifies model names against its signed provider/model manifest.

GitLab project, target branch, and sandbox branch are fixed policy. A
merge-request ID is mutable broker state and therefore belongs in status or
audit metadata, not `AssignmentGitLabPolicy`.

Dataset `outputPath` is a canonical absolute path in the assignment's logical
workspace namespace, for example `/workspace/outputs/assignment-1`. It is not a
VM path, JuiceFS mount path, host path, or authorization mechanism. The private
service must still prove that it resolves beneath the assignment's pinned
logical and physical roots.

`RuntimeSession.generation`, timestamps, terminal-state metadata, and nested
assignment IDs are validated by the public decoder. A `failed` session carries
a `failureCode`; closed and failed sessions carry `stoppedAt`; and session
timestamps cannot move backwards.

`assignmentClientCapabilities` and `AssignmentClientCapability` are the
portable source of truth for the client-visible assignment capability names
(`agent`, `files`, `git`, `merge-request`, `preview`, `terminal`). Desktop
clients consume this projection when defining `RemoteBackendConfig.capabilities`,
so private control planes do not need a lossy rename or a parallel enum.
`assignmentCapabilities` is derived from that tuple and adds only `docker`,
which is assignment policy metadata for the runner/workspace container and is
not a desktop bridge permission by itself.

## V1 Control-Plane Boundary Contracts

The package publishes strict, transport-neutral request and projection
contracts for the single-person V1 control plane:

- one-shot assignment event/terminal WebSocket tickets, including policy
  version, replay cursor, idempotency outcome, and a maximum 60-second lifetime
- GitLab merge-request ensure intent and status; the request cannot select a
  project, source/target branch, title, URL, or GitLab identity
- output-promotion request, owner decision, and lifecycle projection, bound to
  a canonical `/workspace/outputs/...` descendant, content digest, assignment
  version, and idempotency key
- metadata-only assignment audit queries/pages with closed categories and
  outcomes; prompt, response, credential, and protected-file content are not
  fields in this contract

Every caller correlation remains an untrusted hint. The authenticated edge and
authoritative services derive actor, assignment authority, audit record,
policy, GitLab, dataset target, and occurrence metadata. The private service
must persist idempotency before returning side effects, atomically compare
versions, make WebSocket tickets one-shot, and authorize audit/promotion access;
the public decoder is not an authorization implementation.

Mutating responses use `AssignmentEffectReceipt` and a typed result envelope.
The receipt binds the assignment, operation family, idempotency key, normalized
request SHA-256 fingerprint, applied/replayed outcome, audit record, and
completion time. Result decoders reject a ticket, MR projection, or promotion
whose assignment, operation, outcome, or audit identity contradicts its
receipt. As with lifecycle receipts, the authoritative service must replay the
original stored result for a matching key/fingerprint and reject the same key
with another fingerprint.

## V2 Collaborative Room Contracts

The package also publishes the transport-neutral V2 collaboration projection:
`Room`, `RoomMember`, `AgentGrant`, `AgentLease`, replayable `RoomEvent`
records, and explicit replay cursor/page/gap envelopes. Room state transitions,
member roles and permissions, Agent actions, lease transitions, and known event
kinds/gap reasons are closed enums. `decodeRoom*`
functions reject unknown fields, privilege-escalating permission projections,
duplicate actions, unsafe event payload keys, nested payload objects, sparse
arrays, and unsafe numeric values; every decoder returns a defensive copy.
Member, Grant, Lease, event, replay, and mutation projections carry the policy
version they were authorized against. Replay pages must explicitly and
contiguously account for every sequence after their input cursor, either as an
event or a typed gap; a missing sequence is never interpreted as inactivity.
Lease validation also proves that the lessor owns the Grant and that Grant and
Lease policy versions match.

These contracts do not implement Room persistence, Gateway fanout, membership
authorization, lease issuance, or Agent execution. The authoritative private
service must reauthorize every operation against the current Room policy
version, append durable events transactionally, and keep provider credentials
behind the runner boundary. V1 single-assignment Sandbox clients may ignore
these V2 projections until collaborative rollout is enabled.

Workspace collaboration is represented by `RoomWorkspaceRevision`,
`RoomWorkspaceMutation`, and `RoomWorkspaceConflict`. Mutations use a canonical
logical `/workspace/...` descendant path, an idempotency key, and an optimistic
`baseRevision` plus observed Room policy version; writes
carry only a bounded `sha256:` content digest, while rename and delete have
explicit operation-specific fields. Raw file bytes, VM paths, host paths, and
credentials are intentionally outside this public contract. The private
service must apply mutations with an atomic compare-and-swap, enforce the
current member permission and Room policy version, and emit a durable
`workspace.revision` event. A revision contains at least one unique changed
path. Concurrent writers receive a conflict projection whose actual revision
is newer than the expected revision and must refresh before retrying; V1
single-person workspaces can use the same revision envelope without enabling
Room membership.
