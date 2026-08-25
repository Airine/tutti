# Local State Storage

`tutti` local state must follow one root-directory convention.

The repository-owned default names for these paths now live in:

- `config/tutti.defaults.json`

Runtime code should consume generated defaults from that source instead of duplicating literal file names in multiple implementations.

## Default Roots

- production defaults to `~/.tutti`
- local development defaults to `~/.tutti-dev`

This rule applies to local databases, logs, caches, temporary runtime metadata, and other daemon-owned state.

## Environment Rules

- `TUTTI_ENV=development` uses `~/.tutti-dev`
- `TUTTI_ENV=production` uses `~/.tutti`
- `TUTTI_STATE_DIR=/custom/path` overrides both defaults

These environment variables are for development, test, packaging, and diagnostics overrides.
They are not the primary source of product defaults.

Per-file overrides such as `TUTTID_DB_PATH` are still allowed for narrow operational needs, but new local storage code should derive paths from the shared generated defaults and shared state root first.

## Allowed Override Surface

Current supported override surface for local state and closely-related runtime paths:

- `TUTTI_ENV`
- `TUTTI_STATE_DIR`
- `TUTTI_LOG_DIR`
- `TUTTID_DB_PATH`
- `TUTTID_RUN_DIR`
- `TUTTID_PID_PATH`
- `TUTTID_LISTENER_INFO_PATH`
- `TUTTI_AGENT_CONTEXT_CONFIG`

Rules:

- treat these variables as developer and operator escape hatches, not product settings
- prefer `TUTTI_STATE_DIR` over adding new per-file overrides
- do not add a new environment variable when an existing shared root or generated default can express the same rule
- if a new override is truly needed, update this document and the matching transport or logging convention document in the same change

## Standard Layout

Production:

```text
~/.tutti/
  tuttid.db
  bin/
    tutti
    tutti-dev
  logs/
    tuttid.log
    tutti-desktop.log
  run/
    tuttid.listener.json
    tuttid.pid
```

Local development:

```text
~/.tutti-dev/
  tuttid.db
  bin/
    tutti
    tutti-dev
  logs/
    tuttid.log
    tutti-desktop.log
  run/
    tuttid.listener.json
    tuttid.pid
```

`tuttid.listener.json` is runtime endpoint metadata. It contains the loopback
address and per-run bearer auth needed by local clients such as the bundled
CLI, and should be written with restrictive file permissions.

Migrated agent runtime state should derive from the same root:

```text
~/.tutti[-dev]/
  agent/
    sessions/
      <date>-<sequence>/
    runs/
      <agent-session-id>/
        sidecar-manifest.json
        codex-home/
        tutti-agent-home/
    attachments/
      <agent-session-id>/
        <attachment-id>.<ext>
    codex/
      tutti/
        current/
          agent-context.json
  agent-providers/
    external-agent-registry/
      cache/
        registry.json
      packages/
        <agent-id>/
      binaries/
        <agent-id>/
  apps/
    packages/
      <app-id>/
        <version>/
    installations/
      <app-id>/
        <installation-scope>/
          runtime/
          data/
          logs/
    factory/
      jobs/
        <factory-job-id>/
          draft/
          runtime/
          data/
          logs/
  app-toolchains/
```

`agent/sessions` stores daemon-created working directories for agent sessions
that do not receive an explicit cwd. `agent/runs` stores per-session provider
sidecar state that can be recreated or cleaned up when the owning agent session
is deleted. Provider-specific homes, generated skills, and cleanup manifests
live under the matching run directory. Codex sessions use `codex-home` and
receive it through `CODEX_HOME`; Tutti Agent sessions use `tutti-agent-home`
and receive it through `TUTTI_AGENT_HOME`. `agent/attachments` stores persisted
prompt attachments by agent session. Attachment reads must validate the owning
workspace/session pair through daemon state before opening this session-scoped
path, but that ownership check must not resume or reconcile the runtime.

Filesystem paths under `<state-dir>` must not expose `workspaceId` as a
directory segment. Workspace ownership belongs in the SQLite database and
transport/domain contracts; local file paths should use user-meaningful or
session-scoped names. Workspace app installation state uses an opaque
`<installation-scope>` derived from the workspace/app identity so separate
workspace installations stay isolated without exposing workspace IDs in the
filesystem.

Pre-release layouts that exposed workspace IDs as state-directory segments are
intentionally unsupported by runtime fallback or automatic migration. Internal
testers who need to keep data should move it to the current layout before
upgrading.

The exact files may appear gradually as features are implemented, but new daemon-owned local files should follow this layout.

`agent-providers/external-agent-registry` stores the ACP External Agent Registry
cache plus daemon-managed adapter artifacts. npm-based adapters use
`packages/<agent-id>` as their npm prefix so global npm shims cannot affect
Tutti provider startup.

## Current Usage

- `tuttid` SQLite database defaults to `<state-dir>/tuttid.db`
- fixed-assignment daemon editions keep bounded terminal runtime/replay recovery
  rows in that SQLite database; the desktop never mirrors those rows locally,
  and the private opaque runner PTY ID must not enter logs, crash metadata, or
  HTTP/client state. Recovery prunes expired ended rows before loading replay
  chunks, while a terminal persistence failure closes the terminal subsystem
  rather than serving state that diverges from these rows. Fixed-assignment
  startup rejects a database containing terminal rows for another workspace,
  and mutation timestamps use a logical maximum rather than wall-clock order as
  CAS authority
- fixed-assignment daemon editions also keep a minimal Agent runner-process
  lifecycle journal in `workspace_agent_runner_processes`. A `reserved` row is
  committed before runner start, an `active` row binds the exact opaque process
  ID, authoritative cursors are checkpointed before frame delivery, and only a
  persisted explicit exit removes the row. The table stores assignment/session/
  provider/launch/process identity, state, cursor, and timestamps only: command,
  environment, cwd, prompt, output, raw errors, and credentials are forbidden.
  A matching launch retry preserves the first reservation timestamp; start
  errors or malformed results retain the row because they are not authoritative
  not-started proof. Startup rejects foreign-workspace rows. When unresolved
  rows exist, an optional settler on the same package-owned runner client must
  atomically fence and reap each launch generation before the store deletes the
  complete old row with an exact-field CAS. A final ownership/empty-table read
  runs before Agent runtime/API exposure. Missing capability, timeout, ambiguous
  acknowledgement, CAS conflict, or a concurrently changed/new row preserves
  quarantine. Successful settlement permits only a fresh provider generation;
  it never attaches or reconstructs the old provider protocol/active turn. The
  final empty read is not a lifetime database lock: the RWO SQLite volume and
  daemon must have one exclusive owner, and the private supervisor must prevent
  a stale daemon from writing after handoff. The private runner must enforce the
  owner fence and generation tombstone semantics
- desktop-managed local development starts `tuttid` with `TUTTI_ENV=development`
- packaged desktop builds start `tuttid` with `TUTTI_ENV=production`
- path helpers reserve `<state-dir>/logs` and `<state-dir>/run` for daemon log, listener-info, and pid files
- desktop main-process operational logging defaults to `<state-dir>/logs/tutti-desktop.log`
- desktop-to-daemon listener publication defaults to `<state-dir>/run/tuttid.listener.json`
- the bundled CLI discovers the managed daemon by reading `<state-dir>/run/tuttid.listener.json`
- packaged desktop shim install or repair uses `<state-dir>/bin/tutti` as the user-level command path and points it at the packaged CLI binary
- local development scripts install or repair `<state-dir>/bin/tutti-dev` as the development CLI command and default it to `TUTTI_ENV=development`
- workspace app package cache, per-installation runtime/data/log state, and
  app factory job working directories live under `<state-dir>/apps`
- workspace apps receive `<state-dir>/app-toolchains` as the shared cache root
  for reusable app-managed binaries

These paths describe Tutti Local. Enterprise Remote selects a discard-only
desktop logger before authentication/runtime startup, disables renderer
analytics to the assignment business API, and uses an assignment-hashed
Electron session partition without the `persist:` prefix. Remote content must
not be written under the Local state root. Remote preference initialization
therefore skips Local update-channel migration markers and never lets those
markers mutate assignment preferences; private enterprise crash/OS cache
policy is validated in its signed distribution and runbook.

The intentional exception is the enterprise OIDC refresh credential. Electron
main resolves the final `app.getPath("userData")` lazily on first store access,
pins that resolved store for the authentication lifetime, and stores only
platform-encrypted ciphertext at:

```text
<electron-user-data>/
  enterprise-credentials/
    <sha256-credential-key>.credential
```

The directory and file require `0700` and `0600` modes and the current owner
where POSIX metadata applies. Reads reject linked, multiply linked,
non-regular, wrong-owner, wide-mode, changed-identity, empty, or oversized
objects before decryption. The encrypted bytes, canonical Base64 disk form, and
decrypted plaintext have separate limits; the file is read through a bounded
handle rather than unbounded `readFile`. Writes validate every limit, write and
sync a `0600` exclusive temporary handle, atomically rename it, and sync the
directory on POSIX without a post-rename path-based `chmod`. The filename does
not reveal the credential key. V2 derives the logical storage key from a
domain-separated hash of the normalized issuer, client ID, token and revocation
endpoints, and product credential namespace. The ciphertext decrypts to a
reserved-magic, canonical V2 envelope containing
`{ contextHash, refreshCredential, subject, version }`; its decrypted size and
exact schema are checked before any refresh or revocation request. V1, future,
malformed, copied, or otherwise unbound state is deleted locally without being
sent to the current identity provider, then interactive reauthentication is
required. The V2 magic contains an ASCII newline so an older V1 reader also
refuses to interpret the entire structured envelope as an opaque token. The
Electron file persistence treats `enterprise-credentials` as a single-product
OIDC namespace and removes other hashed credential files before loading or
saving the active context, so a configuration change does not leave a locally
restorable old-context ciphertext. The access token,
authorization code, PKCE verifier, nonce, unencrypted refresh credential, and
unencrypted subject binding must never be written there.
Callers cannot override this directory; an enterprise product changes it only
through its normal Electron product/user-data identity before authentication
prepares.

The enterprise token client must expose a matching credential context and a
real revocation endpoint; refresh persistence is refused when token-family
revocation is unavailable. The IdP remains responsible for refresh rotation,
reuse detection, logout/offboarding family revocation, and rejecting a restored
ciphertext snapshot after successful revocation. A V2 rollout must enforce the
minimum client version before accepting credentials so an old client cannot
write V1 state again.

On Linux, enterprise authentication additionally requires Electron to report
`gnome_libsecret`, `kwallet`, `kwallet5`, or `kwallet6`; `basic_text`,
`unknown`, a missing backend API, or unavailable encryption fails before the
browser opens. This protects the synthetic-data VDI PoC from silently using
Electron's hardcoded plaintext-password fallback. It does not promote Linux VDI
to the production macOS/Windows client or replace packaged Keychain/DPAPI and
Windows DACL/reparse-point verification.

## Validation

The repository includes a transport smoke test:

- `pnpm smoke:desktop-transport`

The real Electron platform-encryption smoke is opt-in because it depends on an
available OS Keychain/DPAPI backend:

- `pnpm --filter @tutti-os/desktop test:enterprise-safe-storage-smoke`

Use it after changing local transport, listener setup, or state path derivation.

## Logging

`tuttid` default operational logging writes to:

- `<state-dir>/logs/tuttid.log`

See [Logging](./logging.md) for output mode and level rules.

## Rule Of Thumb

When adding a new local file path:

1. start from the shared state root
2. create a domain-specific subpath under that root
3. avoid writing new daemon-owned files directly under `$HOME`
