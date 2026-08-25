# Agent Daemon

`packages/agent/daemon` provides the reusable daemon-side agent runtime kit. Host
daemons use it to run agent sessions and emit agent activity while keeping their
own HTTP API, persistence, workspace/runtime lifecycle, and product integration.

## Minimal Host Wiring

```go
runtime, err := agentdaemon.NewRuntime(agentdaemon.Config{
    Reporter:         activityReporter,
    ProcessTransport: agentdaemon.NewLocalProcessTransport(),
    HostMetadata: agentdaemon.HostMetadata{
        ClientInfo: agentdaemon.ClientInfo{
            Name:    "my-desktop",
            Title:   "My Desktop",
            Version: "1.0.0",
        },
        WorkspaceEnvName:         "MY_WORKSPACE_ID",
        OpenClawSessionKeyPrefix: "agent:main:my-desktop-",
    },
})
if err != nil {
    return err
}

controller := runtime.Controller()
```

Hosts that need to prepare a provider launch immediately before process spawn
can set `ProviderLaunchPreparer`. The hook receives the provider, session,
command, environment, cwd, and direct-start mode; it returns the command,
environment, cwd, and optional cleanup function to use for `ProcessTransport`
startup.

Prepare errors fail session start before spawning a process. When prepare
succeeds, cleanup runs after the provider process is closed, including process
start or initialize failure, live-session close, idle release, and live process
replacement. Cleanup failures are logged and do not replace the original close
or start error.

## Package Ownership

This package owns:

- agent session controller mechanics
- built-in provider adapters and ACP protocol handling
- process transport abstractions
- runtime-to-activity report emission

The host daemon owns:

- HTTP, IPC, or CLI APIs
- durable persistence and event publishing
- provider availability and install status
- workspace attachment, runtime VM lifecycle, and product auth

## Runner-Backed Process Transport

Hosts that execute agents behind a trusted assignment runner can use
`NewRunnerProcessTransport` instead of `NewLocalProcessTransport`.

```go
processTransport, err := agentdaemon.NewRunnerProcessTransportWithConfig(
    runnerClient,
    agentdaemon.RunnerProcessTransportConfig{
        AssignmentID: assignmentID,
        LogicalRoot:  "/workspace",
    },
)
if err != nil {
    return err
}
runtime, err := agentdaemon.NewRuntime(agentdaemon.Config{
    Reporter:         activityReporter,
    ProcessTransport: processTransport,
    HostMetadata:     hostMetadata,
})
```

The runner adapter is intentionally narrow:

- `RunnerProcessClient` implements canonical process start and attach;
  `StartProcess` returns a `ProcessStartResult` with the exact opaque process
  ID and first stream, while `AttachProcess` authorizes the assignment,
  launch-generation, and process-ID tuple plus an optional replay cursor
- construction binds one trusted assignment ID; `ProcessSpec.RoomID` must
  match it exactly after normalization or startup fails before the runner
  client is called
- Agent session ID and provider are required before startup so every Agent
  process has bounded audit ownership. They remain non-authoritative hints;
  private runner policy must independently validate the approved manifest and
  command
- construction also binds one non-root, canonical logical workspace root;
  every Agent process cwd must be a canonical absolute logical path beneath
  that root. Empty/relative paths, foreign absolute paths, UNC/drive paths,
  NUL, backslashes, `..`, dot segments, and duplicate separators fail before
  the runner client is called. The two-argument constructor remains a
  compatibility shorthand for the `/workspace` logical root.
- `RunnerProcessBinding` exposes the immutable assignment/root pair only for
  trusted composition validation; fixed `tuttid` compares it with the resolver,
  Git, and PTY bindings before building any module
- `RunnerProcessStream` carries stdin, output/lifecycle frames, input close,
  terminate, kill, and connection close
- each process incarnation has a canonical launch ID separate from the
  long-lived Agent session ID. A caller may supply a pre-reserved `LaunchID`;
  otherwise the transport creates one from cryptographic randomness and fails
  before the runner call when generation fails. The launch ID becomes both the
  execution `RuntimeSessionID` and idempotency key; the Agent session ID is only
  a non-authoritative audit attribute
- successful runner connections expose launch ID and exact process ID only
  through the trusted Go `DurableProcessConnection` interface. Neither value
  belongs in Agent runtime context, activity events, logs, or HTTP responses
- `StartProcess` receives the original startup context plus a separate process
  lifetime context; the former carries the caller's cancellation and deadline,
  while the latter carries values without inheriting that deadline
- caller cancellation is forwarded into the lifetime context until a
  successful return atomically hands lifetime ownership to the connection, so
  a cancellation-winning late stream is reaped rather than orphaned
- closing the connection cancels the handed-off lifetime context after the same
  close-input, terminate, and kill escalation used locally
- a background receive pump observes lifecycle frames even while an adapter is
  idle, queues at most 8 MiB and 1024 frames for `ProcessConnection.Recv`, and
  broadcasts terminal stream state to all waiting receivers
- runner frames require positive, JavaScript-safe, strictly increasing global
  sequences. Attach starts validation at `AfterSeq`; missing, unsafe,
  duplicate, or regressed sequences fail closed rather than inventing a local
  replay cursor
- when a lifecycle registry is bound, `Start` persists a `reserved` launch
  before invoking the runner and changes it to `active` only after binding the
  exact opaque process ID. The connection is not returned and its receive pump
  is not started until that activation commits
- a runner start error, missing stream, or invalid returned process ID is not
  authoritative not-started proof: the lifetime is canceled and any returned
  stream is closed, but the `reserved` row remains for reconciliation. A retry
  with the same assignment/session/provider/launch identity preserves the first
  reservation timestamp
- every authoritative non-exit sequence is checkpointed before the frame is
  queued for the provider adapter. An explicit exit frame deletes the matching
  active row with an expected-cursor CAS before it is queued, then the pump
  cancels the lifetime context and records normal completion even if the
  consumer does not close the connection promptly
- exceeding either receive-queue budget fails the connection closed; already
  queued frames remain readable, then `Recv` and `Close` expose
  `ErrRunnerProcessOutputLimit`. A started connection is reaped by its lifetime;
  an attached connection first sends a bounded termination request because no
  provider-protocol recovery consumer exists yet
- a stream receive failure cancels the connection lifetime and is reported as a
  lost lifecycle acknowledgement. Start lifetime cancellation reaps the
  process, while attach lifetime cancellation releases only the attachment;
  only an explicit exit frame proves that the runner process completed
- the adapter copies commands, environment, stdin, output bytes, and exit
  values across the boundary; a runner cannot retain or mutate caller-owned
  stdin storage
- it does not resolve commands, merge the daemon environment, silently fall
  back to a local process, or implement authentication

An enterprise host is expected to implement `RunnerProcessClient` over its
private internal mTLS runner protocol and to repeat validation of assignment
identity, logical and physical working directory, environment, image policy,
process quotas, and streamed output limits server-side. The public transport's
logical-path check is defense in depth, not a replacement for fd-relative
runner validation. Cancellation of a started-process lifetime must reap the
remote process; cancellation of an attachment lifetime only releases that
attachment unless an explicit terminate/kill policy path runs.

Process send, input-close, signal, terminate, and kill calls receive bounded
contexts. Implementations must honor cancellation directly; starting an
uninterruptible control call in a goroutine and merely timing out the waiter
leaks that goroutine and can retain the stream forever. Attachment `Close` must
also promptly unblock `Recv` and return.

The attach surface is currently a **scaffold**, not daemon restart recovery.
Fixed-assignment `tuttid` binds a durable lifecycle registry that journals the
assignment, Agent session, provider, launch generation, exact opaque process
ID, state, authoritative sequence cursor, and timestamps. It deliberately
excludes command, environment, cwd, prompt, output, raw runner errors, and
credentials. A runner start error or malformed result does not prove that no
remote process was created, so the reservation remains; retrying the same
launch identity is idempotent and keeps its first timestamp. Startup validates
that the registry belongs exclusively to the fixed workspace and quarantines
the daemon before Agent runtime/API exposure when any `reserved` or `active`
row remains unresolved. Lifecycle DTOs serialize to empty JSON and implement
fixed redacted `String`/`GoString` output so accidental generic formatting does
not expose launch or process IDs.

Quarantine remains the fail-closed result for any row that cannot be
authoritatively settled. Fixed `tuttid` does not attach an unresolved process
or restore provider JSON-RPC pending calls, approvals, parser state, or
active-turn reducer state. A stream error or EOF is not exit proof and therefore
does not delete the row; only a persisted explicit exit frame or successful
generation settlement followed by exact durable CAS may do so. Ordinary runtime
shutdown still terminates runner provider processes through the existing
lifetime contract. Provider-specific protocol replay/reconciliation and
exclusive attachment fencing would still be required before Attach could be
wired as active-turn recovery without risking duplicate turns or split
ownership.

The public runtime owns both the narrow settlement primitive and the startup
reconciliation coordinator. `SettleRunnerProcess` accepts only the concrete
package-owned runner transport and uses the same underlying client as
Start/Attach. `ReconcileRunnerProcesses` consumes a recovery-only registry
projection, applies a 30-second parent deadline and five-second per-generation
deadline, settles generations serially in launch-ID order, deletes only the
exact durable snapshot, and performs a final ownership/content re-read. The
`tuttid` composition root only adapts its SQLite conflict sentinel and maps the
coordinator's sanitized result into startup errors.

If the runner client implements `executionbackend.ProcessSettler`, a replacement
daemon can ask runnerd to atomically fence one launch generation, reap any
process, and prevent delayed or retried starts for that generation from becoming
live after the settlement point. Reserved records omit a process ID; active
records preserve the exact opaque ID. A matching `Sealed=true` response is
required. This still does not attach or resume old provider protocol state:
after exact durable-record CAS deletion, normal Agent resume starts a fresh
process generation. Capability absence, timeout, ambiguous response,
persistence conflict, or a non-empty final re-read keeps startup quarantined.
The private runner must implement settlement under a monotonic owner fence and
retain a generation tombstone long enough to reject stale-owner starts; the
public Go type cannot prove an injected client tells the truth.

`RunnerProcessTransport` itself covers agent provider processes only. The
repository now also defines the protocol-neutral
`packages/execution/backend` process/PTY contracts, adapts its PTY starter into
the `tuttid` terminal service, and provides a separate assignment-bound Git
use-case backend in `services/tuttid`. Those public adapters still need private
runner clients and `runnerd`; do not infer from their presence that terminal,
Git, provider, or model execution is deployed or isolated. The Git client seam
uses operation-specific result envelopes that must echo the exact canonical
assignment ID and cwd; `tuttid` rejects a mismatched echo before inspecting the
branch, diff, patch-support, or patch-application payload. Patch application is
also rejected before the client call when its valid-UTF-8 payload exceeds 2 MiB,
contains a NUL byte, or selects an unknown target; an omitted target is
normalized to `unstaged` before crossing the runner seam. Client-selected Git
working directories are limited to 4096 bytes of valid UTF-8 without NUL or
control characters before assignment-root normalization and runner dispatch.

For Enterprise Sandbox remote edition, host composition must route agent
process startup and any provider/model discovery that invokes a CLI through the
runner. Runtime Agent CLI auto-install must also be disabled there; approved CLI
versions belong in the signed workspace image. Tutti Local continues to use
`NewLocalProcessTransport` and its existing provider setup behavior.

Runner-backed app-server adapters preserve the fixed resolver's exact logical
CWD for both provider process startup and provider thread startup/resume. The
legacy `/workspace/<room-id>` to `/workspace` projection remains a Local-only
compatibility behavior and must not rewrite an assignment subdirectory whose
name happens to equal the assignment ID.

Fixed-assignment `tuttid` composition goes further: it uses an immutable
provider manifest, so targets, commands, composer metadata, and model policy do
not invoke daemon-host discovery. Effective model options are confirmed through
a separate required assignment-bound runner discovery client and intersected
with the manifest allowlist; oversized or ambiguous results fail closed, extra runner models are ignored, a missing
manifest default fails closed, and raw runner failures are not surfaced. A
successful intersection is cached for 30 seconds to avoid repeatedly invoking
the provider CLI during one composer/session flow. Runtime readiness comes from
another required assignment-runner probe; an absent, failed, or inconsistent
probe stays unknown/unavailable rather than treating manifest membership as
health. Its result must echo the exact assignment and canonical provider before
any readiness fact is accepted. The runtime is configured with
`ProviderCommandModeResolverRequired`, making the injected
`ProviderCommandResolver` authoritative for every built-in provider adapter.
Missing, empty, denied, or NUL-containing command/environment results fail
before process start, and unknown non-default command modes fail closed.
Required mode also prevents host environment from selecting Claude's Local SDK
sidecar path. The zero/default mode preserves all existing Local command
selection behavior.

The `agentdaemon.NewRuntime` facade applies a second fail-closed check in
required mode: custom `Config.Adapters` are rejected and `ProcessTransport`
must implement `RunnerBackedProcessTransport`. The marker is a trusted
scope-binding contract that external transports cannot forge; it is not proof
of mTLS identity, VM isolation, or runner-side policy.

For the built-in required-mode adapters, provider runtime metadata uses only
the explicit session/resolver environment. It does not merge the daemon host
environment, scan `HOME`, read Claude/Codex provider config, or execute a host
CLI to discover the Codex client version; the version comes from trusted
`HostMetadata`. Claude is forced onto ACP and rejects
`TUTTI_CLAUDE_SYSTEM_PROMPT_FILE` and `TUTTI_CLAUDE_PLUGIN_DIR` before any host
read/stat. Required mode also disables the Codex host-temp startup/turn trace
and the raw `TUTTI_ACP_TOOL_DEBUG` diagnostic. These Local diagnostics remain
available in the default mode. The injected command resolver is itself a
trusted dependency and must not reintroduce host discovery.

See [Enterprise Sandbox](../../../docs/architecture/enterprise-sandbox.md) for
the VM/container/rootless-Docker boundary and the public/private implementation
status matrix.

## Runtime Shutdown Barrier

`Runtime.Close` is a one-way controller shutdown boundary, not only a snapshot
of sessions that happen to be registered at that instant. The controller first
publishes its closing state, then waits for any `Start`, `Resume`, or lazy
provider resume that already crossed the startup gate. Only after those calls
have either registered their provider process or failed does shutdown scan and
close live sessions. New provider startups fail with `ErrControllerClosing`.
This ordering applies to Local and runner-backed transports and prevents a
runner process returned late by startup from escaping the shutdown scan.

Shutdown also seals the controller activity-report queue. The worker drains
queued reports and flushes its streaming coalescer before returning. A caller
deadline bounds waiting for a reporter that is itself stuck; after the queue is
sealed, late provider callbacks cannot enqueue or send on the closed channel.

## Live Session Recycling

Agent sessions are durable controller records. For providers that support live
session release, the runtime reaper may close an idle provider process without
closing the Tutti agent session. The provider session id remains attached to the
session, and the next `Exec` resumes the provider live session before starting a
new turn.

User-initiated `Close` is still destructive for the controller session: it
completes the session, publishes completion activity, and removes the in-memory
record. Idle live-session release must not emit completion activity, clear the
provider session id, remove runtime directories, or interrupt active turns and
pending interactive requests.

Claude Code SDK sessions keep the SDK `session_id` in `ProviderSessionID` and
mirror the opaque SDK resume cursor in `runtimeContext.resumeCursor`. The sidecar
owns SDK stream ordering, turn cancellation, orphan result draining, and cursor
updates; the Go adapter forwards requests, persists session state patches, and
restores the last cursor on resume.

## Cloud Projection Extension Points

External daemons (for example tsh desktopd) can project local agent activity to
a remote controlplane without forking any `activity/` code.

**Scope ID semantics (RFC hard constraint):** the scope identifier in these
shared contracts is opaque — on the tutti side it is the **workspace ID**, for
external daemons such as tsh it is the **control-plane room ID**. workspace ≡
room, one-to-one, with no implicit translation anywhere: `roomID` in the store
interfaces is exactly the `WorkspaceID` on report inputs and is sent on the
wire as `roomId`. External daemons must pass the control-plane room ID directly
and must not introduce a second mapping in between.

- **`SyncStateStore`** — inject persistence for per-session sync states
  (pending counts, failure counters, last error) via
  `agentsessionstore.WithSyncStateStore`. `FileAgentSyncStateStore` is a
  ready-made file-backed implementation.
- **`SessionActivityReporterAdapter`** — wraps any `SessionActivityReporter`
  (such as `agentsessionstore.Client` configured with the controlplane
  `BaseURL`) into an `ActivityReporter`. It converts `ReportActivityInput`
  into per-session state and message reports and tracks/persists sync state
  through a `SyncStateStore`.
- **Syncer backoff and cursor persistence** — `WithSyncBackoff`
  (`DefaultSyncBackoffConfig`: 10s initial, 5min cap, 2.0 multiplier) enables
  per-session exponential backoff for failed message syncs, and
  `WithMessageCursorStore` persists message sync cursors so pulls resume after
  a restart. Both are opt-in; without them behavior is unchanged.

```go
client := agentsessionstore.NewClient(agentsessionstore.Config{
    BaseURL: "https://controlplane.example.com",
    Token:   token,
})
fileStore := agentsessionstore.NewFileAgentSyncStateStore(stateDir)
reporter := agentsessionstore.NewSessionActivityReporterAdapter(
    client,
    agentsessionstore.WithReporterSyncStateStore(fileStore),
)
store := agentsessionstore.New(
    client,
    agentsessionstore.WithSyncStateStore(fileStore),
    agentsessionstore.WithMessageCursorStore(fileStore),
    agentsessionstore.WithSyncBackoff(agentsessionstore.DefaultSyncBackoffConfig()),
)
```

## Legacy Defaults

The legacy runtime constructors still default to `TUTTI_WORKSPACE_ID`,
`tsh-desktop` ACP client metadata, and `agent:main:tsh-` OpenClaw session keys
for compatibility. New host integrations must use `agentdaemon.NewRuntime` with
explicit `HostMetadata`; the root facade does not apply legacy host identity
defaults. `ProcessTransport` is also required when using the built-in provider
adapters; hosts that pass custom `Adapters` own that transport setup themselves.

State directory defaults still follow the historical `TUTTI_STATE_DIR` /
`.tutti` behavior. State-dir injection is intentionally left for a later
host-boundary pass.
