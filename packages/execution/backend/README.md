# Execution Backend

`packages/execution/backend` defines the protocol-neutral Go contract used by
trusted Tutti hosts to launch assignment- or workspace-scoped processes and
PTYs.

The package owns only:

- execution scope plus an opaque purpose field whose concrete values stay in
  owning Agent, terminal, Git, or probe adapters
- structured process and PTY start/attach requests
- an optional process-generation settlement contract for crash reconciliation
- exact opaque process identifiers returned with the first process attachment;
  identifiers are bounded recovery state, not client capabilities
- portable PTY dimensions in the inclusive range `1..65535`; adapters reject
  invalid starts and resizes before invoking a transport or local OS API
- opaque durable PTY identifiers whose exact UTF-8 value is bounded and
  transported without parsing or canonicalization
- stdin, resize, signal, stop, output, replay, and exit stream contracts
- startup-versus-lifetime context ownership
- a runner-boundary error envelope whose public text contains only a bounded
  operation classifier while `errors.Is`/`errors.As` can still inspect the
  private transport cause inside the trusted service

It does not own local OS execution, runner gRPC, assignment authorization,
Git business rules, provider installation, or desktop behavior. Those remain
in their domain owners. A runner implementation must authorize every scope,
validate logical working directories and environment policy, enforce output
and resource limits, and fail closed without falling back to local execution.
Runner adapters must wrap transport errors before returning them to business
services; raw remote error strings are not part of this package's public
contract and must not enter persisted state or HTTP developer messages.

`PTYStream.Terminate(ctx)` is an in-flight cancellable control request. It must
be idempotent and safe concurrently with the stream's single `Recv` reader,
another termination request, and `Close`; `Close` is also idempotent and
concurrency safe. A transport must not wait for receive-loop finalization while
holding termination progress hostage.

`ProcessStream.Send(ctx)`, `CloseInput(ctx)`, `Signal(ctx)`, `Terminate(ctx)`,
and `Kill(ctx)` have the same in-flight cancellation requirement. A transport
must not emulate a timeout by leaving an uninterruptible control call in a
background goroutine: the stream implementation must honor the supplied
context and return when it is canceled. `Close` has no context because it is
the local attachment release primitive; it must promptly unblock `Recv` and be
idempotent and concurrency safe.

`ProcessAttachRequest` binds every process attachment to the complete scope,
runtime-session, and exact opaque process identifier tuple. `ProcessID` is
non-empty valid UTF-8, at most 256 encoded bytes, and contains no control
characters; whitespace is preserved exactly. `AfterSeq` uses the same
inclusive `0..9007199254740991` cursor range as PTY replay. A process ID must
remain inside trusted daemon persistence and runner transport state and must
not be projected through an Agent session or client API.

`PTYAttachRequest` binds every attachment to the complete scope, runtime
session, and PTY identifier tuple. `AfterSeq` is optional, but when present it
must be in the inclusive JavaScript-safe integer range `0..9007199254740991`
and means replay strictly after that sequence. An opaque
PTY identifier is non-empty, valid UTF-8, at most 256 encoded bytes, and cannot
contain control characters. It is not an authorization token: hosts must
authorize the complete tuple and must never derive or accept assignment
ownership from the opaque ID.

Durable attach additionally requires each output frame and gap end to carry a
positive, globally monotonic sequence in `1..9007199254740991` assigned by the
runner. A host must not synthesize durable cursors for unsequenced output
because a replacement host could not use those cursors to request authoritative
replay. The exported `MaxSequence`, `ValidSequence`, and `ValidSequenceCursor`
contract keeps runner, service, persistence, and JSON transports on the same
precision-safe boundary.

The same sequence rule applies to an attachable process byte stream: every
runner frame, including the terminal exit frame, carries a positive globally
monotonic sequence. A consumer must reject missing, unsafe, duplicate, or
regressed values instead of synthesizing a daemon-local cursor.

For PTY starts, `ScopeID` plus `RuntimeSessionID` is the stable execution
identity. Retry-capable runner transports must make that tuple idempotent; the
terminal adapter also copies `RuntimeSessionID` into `Metadata.IdempotencyKey`.
The runner must lease or garbage-collect starts that never receive a committed
host record, because client-side cleanup cannot cover a host crash between
remote creation and persistence.

For process starts, `ProcessStartResult` returns the exact opaque `ProcessID`
with its first `ProcessStream`. A retryable host must use a distinct persisted
runtime-session/idempotency generation for each process incarnation; a
long-lived Agent session ID is not sufficient because one conversation can
replace its provider process many times. Once the runner invocation begins, an
error or malformed result is not authoritative proof that no remote process was
created; the start acknowledgement may have been lost. Durable callers cancel
the lifetime but retain the pre-start reservation unless a separate typed
contract supplies authoritative not-started proof. Retries with the same
generation are idempotent and retain the first reservation timestamp.
Persisting that generation and the returned process ID, restoring provider
protocol state, and deciding whether an active turn is recoverable remain
host-service responsibilities.

`ProcessSettler` is intentionally optional and is not part of the aggregate
`Backend`. It exists for replacement hosts that find a durable `reserved` or
`active` process-generation record during startup. A successful settlement is
stronger than lookup or termination acknowledgement: the runner must
atomically fence the runtime-session generation, reap any owned process, and
guarantee that an earlier, delayed, or retried start for that same generation
cannot create a process after settlement succeeds. Reserved records omit the
expected process ID; active records carry the exact opaque ID. The result
echoes the complete identity and reports `Sealed=true`. A point-in-time
"not found", accepted signal, EOF, attach failure, or expired-looking lease is
not authoritative settlement evidence. Implementations must honor the supplied
context directly; hosts must not fake a timeout by abandoning a blocked settle
call in a goroutine that can outlive startup quarantine.
