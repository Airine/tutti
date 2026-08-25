# Scripts

This directory is reserved for repository scripts such as:

- build helpers
- packaging helpers
- code generation entrypoints
- validation tasks

Current examples include:

- `dev-gui.sh` for checking local prerequisites, preparing workspace
  dependencies, downloading and building the development `tuttid` binary, and
  launching the desktop GUI with `TUTTID_BIN`
- `setup-dev.mjs` for checking local developer prerequisites such as pinned lint tooling
- `setup-dev.mjs --install=golangci-lint` for installing the pinned Go lint tool
- `generate-defaults.mjs` for generating shared Go and desktop TypeScript defaults from `config/tutti.defaults.json`
- `generate-openapi.mjs` for generating Go and TypeScript API contract artifacts from `services/tuttid/api/openapi/tuttid.v1.yaml`
- `smoke-desktop-transport.mjs` for daemon transport smoke validation
- `smoke-linux-desktop-package.mjs` for extracting one built Linux AppImage,
  validating its ELF binaries and vendored runtime entries, then starting the
  real packaged Local desktop under Xvfb with isolated temporary state; the
  probe requires authenticated `tuttid` health and an Electron renderer
  process before it passes
- `smoke-windows-desktop-package.mjs` for validating an unsigned x64 NSIS/
  win-unpacked Local package on Windows, including target-native PE resources,
  updater metadata, hostile-switch rejection, authenticated daemon health, and
  a renderer process; it is not an Enterprise or signed-release check
- `run-desktop-enterprise-remote-client-smoke.mjs` for building an isolated,
  unpackaged enterprise main entry and exercising the public OIDC/bootstrap/
  Remote-runtime/renderer/logout composition in real Electron, including
  Remote host-permission/display-capture and context-menu/file-input denials;
  it writes a fixed-schema success summary plus canary-sanitized logs/failure
  evidence below `.tmp`
- `new-api-contract.mjs` for exercising an HTTPS New API origin with synthetic
  OpenAI Responses and Anthropic Messages requests. It checks text streaming,
  streamed tool arguments, client cancellation after the first delta, exact
  model-policy denial, and request-ID correlation without printing response
  content or credentials
- `new-api-assignment-token-exchange.test.mjs` for strict decoding of the
  private VM LLM-proxy to New API short-lived credential contract; the
  executable canonical-example/redaction plus private-mTLS-Deployment gate is
  `pnpm contract:new-api-assignment-token-exchange`. The corresponding
  restricted-role service, policy bootstrap, controlled mTLS smoke, and
  production-Vault limitations are documented in
  [`tools/enterprise-sandbox/new-api-token-exchange`](../enterprise-sandbox/new-api-token-exchange/README.md)
- `enterprise-casdoor-desktop-client.test.mjs` for executing the Casdoor
  registration procedure against a fake context-pinned `kubectl`, capturing
  its SQL, and proving the Desktop application remains an exact public PKCE
  client with no client secret
- `enterprise-runtime-new-api-smoke.test.mjs` for the credential-safe live
  Assignment VM forwarding harness. The operator runner opens only a temporary
  `virtctl` port-forward, selects only the fixture service-token field and
  carries it through stdin, then emits sanitized Responses/Messages streaming,
  forced tool-call, cancellation, model-denial, and direct New API request-ID
  evidence
- `gateway-user-auth.test.mjs` for the Casdoor RS256 access-token/JWKS profile
  accepted by the Sandbox Gateway reference authenticator
- `run-vdi-poc.mjs` for injecting one validated Linux AppImage into the
  loopback-only `tools/vdi-poc` KasmVNC experience fixture on an isolated Linux
  x86-64 VM, then collecting fixed-scope process, rootless-Docker, real Compose
  build/run, and localhost-port evidence
- `push-checked.mjs` for fetching the current branch, stopping before
  `check:full` when the remote branch already has new commits, then pushing
  with an explicit `--force-with-lease` against the fetched remote head
- `check-i18n.mjs` for desktop locale parity, placeholder parity, i18n key references, and hardcoded user-visible copy candidates
- `check-electron-runtime-boundaries.mjs` for Electron `main`/`preload` runtime import graph checks that catch React/TSX leaks and externalized workspace packages that resolve to raw source files
- `check-ui-boundaries.mjs` for shared UI boundary enforcement across imports, CSS, SVG usage, and desktop Tailwind `@source` coverage for workspace packages that declare `tutti.tailwindSourceRoot`
- `build-tutti-app-release.mjs` for packaging an external Tutti app into a zip plus `release.json` and `latest.json`
- `build-tutti-app-catalog.mjs` for merging app `release.json` files into the App Center remote catalog
- `build-tutti-app-runtime-catalog.mjs` for merging managed app runtime artifact metadata into the runtime download catalog
- `capture-electron-trace.mjs` for recording desktop Electron performance
  traces through CDP stream mode without opening the DevTools Performance export
  UI
- `lark-log-tool.mjs` for fetching Feishu/Lark message file attachments or Base bug-record attachments with `lark-cli`, extracting Tutti log bundles, summarizing repeated log failures around an anchor time, and optionally watching appended warn/error lines in real time

  ```bash
  pnpm lark:logs -- fetch --url '<feishu-applink>' --issue 'interactive request is no longer live' --analyze
  pnpm lark:logs -- fetch --base-url '<feishu-base-url>' --record-url '<feishu-record-url>' --issue 'cannot submit reply' --analyze
  pnpm lark:logs -- fetch --record-url '<feishu-record-url>' --base-token '<base-token>' --table-id '<table-id-or-name>' --issue 'cannot submit reply' --analyze
  pnpm lark:logs -- fetch --record-url '<feishu-record-url>' --issue 'cannot submit reply' --analyze
  pnpm lark:logs -- analyze /path/to/tutti-logs.zip --anchor '2026-06-05 20:17' --issue 'event stream mismatch'
  ```

  The short `--record-url` form reads defaults from the first existing config:
  - `./.tutti-logger-fetcher.json`
  - `~/.config/tutti-logger-fetcher/config.json`
  - `~/.codex/skills/tutti-logger-fetcher/config.json`

  Example:

  ```json
  {
    "bugRecord": {
      "baseToken": "app_xxx",
      "tableId": "tbl_xxx",
      "viewId": "vew_xxx",
      "attachmentField": "日志",
      "recordTimeField": "反馈时间"
    }
  }
  ```

Core product behavior should graduate into Go services or first-class tools rather than remain in shell scripts indefinitely.

Run the Linux package probe after `build:linux` on a Linux host with a display
or through Xvfb:

```bash
pnpm --filter @tutti-os/desktop build:linux
xvfb-run --auto-servernum pnpm smoke:desktop-linux-package
```

The Local `build:linux` command rejects non-Linux hosts before generating
builtin apps, Go binaries, vendored runtimes, or package output. Do not
cross-build it from macOS: that would otherwise combine a Linux Electron shell
with host-format Local daemon/CLI binaries. Use the checked-in native Linux CI
lane or a Linux build host.

The generated checksum and sanitized smoke evidence are written under
`apps/desktop/dist` and `.tmp/linux-desktop-package-smoke`. This is an unsigned
package/startup check, not release-signing, update, VDI, KasmVNC, VM, nested
Docker, or tenant-isolation evidence.

The separate Phase 1 experience fixture consumes that AppImage on an isolated
Linux x86-64 VM:

```bash
pnpm vdi:poc -- up
pnpm vdi:poc -- verify
pnpm vdi:poc -- record
pnpm vdi:poc -- down
```

See [`tools/vdi-poc/README.md`](../vdi-poc/README.md) before running it. The
launcher accepts only a direct executable ELF64 little-endian x86-64 AppImage below
`apps/desktop/dist`, fixes Kasm to loopback, keeps its generated password out of
Docker command arguments and evidence, and destroys the named profile/Docker
volume on `down`. Its Kasm rootless-DinD container is intentionally
`privileged`; only the disposable VM is the PoC boundary. Static tool tests and
Compose configuration checks are not proof that the large Kasm image built or
ran on a real VM. Reserve at least 20 GiB of real free backing storage for the
workspace, Kasm/Docker layers, volumes, and nested Docker; a larger thin VM disk
limit does not replace host and guest `df` checks. The optional `record` command accepts only the checked-in
closed manual schema copied to `.tmp/vdi-poc/manual-acceptance.json`, binds its
verdicts to the successful automated summary hash, and rejects free-form notes;
it does not independently attest the reviewer assertions or VM destruction.
Early argument and host validation failures retain their fixed diagnostic code;
the launcher initializes all ESM dependencies before invoking its CLI entrypoint
so a temporal-dead-zone `ReferenceError` cannot collapse them into the generic
`vdi_poc_failed` fallback.

Run the Windows Local package probe on Windows after `build:win`:

```powershell
pnpm --filter @tutti-os/desktop build:win
pnpm smoke:desktop-windows-package
```

The native Windows lane writes the installer checksum and sanitized evidence
under `apps/desktop/dist` and `.tmp/windows-desktop-package-smoke`. Runtime
HOME/AppData/state (including the daemon listener credential) stays in a
separate OS temporary tree, is deleted after verified process-tree cleanup, and
is never part of the CI artifact glob. The package check also binds
`app-update.yml` to the exact Tutti Local GitHub provider/cache configuration,
rejects additional endpoint or credential fields, and binds `latest.yml`
version, size, and hashes to the single installer. It also parses the gzip
blockmap, checks locked runtime manifest and dependency-graph metadata, rejects
symbolic-link/reparse indirection for package/evidence roots, disables
analytics, selects an ephemeral loopback daemon port, runs bounded Tutti
CLI/Claude/Browser MCP probes plus a packaged Claude sidecar TypeScript import,
and stabilizes exact authenticated health plus renderer evidence for one
second. It starts `win-unpacked`, not the NSIS installer, and is explicitly
unsigned Local x64 evidence—not
Enterprise, Authenticode/SmartScreen, signed-update, Windows ARM64, DPAPI/DACL,
VM, runner, or tenant-isolation evidence.

Run the live New API compatibility probe only with a short-lived,
assignment-scoped token supplied by a trusted issuer command on standard input:

```bash
issue-short-lived-assignment-token | pnpm contract:new-api -- \
  --openai-model '<allowed-responses-model>' \
  --anthropic-model '<allowed-messages-model>' \
  --denied-model '<model-that-assignment-policy-must-deny>'
```

The destination is fixed in code to the direct New API origin
`https://api.singularity-x.ai:9443`; it cannot be redirected by a CLI or
environment override. The token cannot be passed as an argument,
environment override, or file option; the reader accepts one bounded printable
line from non-TTY standard input. Both protocol requests use the short-lived
bearer credential, and Anthropic requests also send
`anthropic-version: 2023-06-01`. The probe
makes eight small synthetic requests, disables redirects, applies a fixed
30-second request timeout and bounded SSE parser, requires one safe
`x-oneapi-request-id`, `x-request-id`, or `request-id` per response, and
requires the denied model to return exactly HTTP 403. Successful JSON evidence contains model IDs, request
IDs, delta counts, durations, and pass/fail facts only; it contains no prompt,
response, error body, or credential.

This command proves the observed wire contract at one New API origin. Its
cancellation check proves that this client aborts and stops consuming a stream
after a delta; it does not prove upstream provider cancellation. It also does
not issue/revoke credentials, implement the VM LLM proxy, verify one-year raw
content retention, authorize audit views, or look up a retained record through
the private control plane. Preserve the sanitized request IDs as inputs to
those separate private acceptance checks. Never use a long-lived provider or
service credential with this public harness.

The exchange decoder is a separate, zero-network contract gate:

```bash
pnpm contract:new-api-assignment-token-exchange
```

It validates only the private mTLS-bound assignment exchange schema and proves
that canonical evidence redacts the returned credential. It neither contacts
nor proves that the deployed New API currently exposes the private exchange
route. See
[`tools/enterprise-sandbox/new-api-token-exchange/README.md`](../enterprise-sandbox/new-api-token-exchange/README.md)
for the required production boundary.

Build the separate Remote-only Enterprise package seam with a private product
composition module:

```bash
TUTTI_ENTERPRISE_PRODUCT_MODULE=/absolute/path/to/company-product.ts \
  pnpm --filter @tutti-os/desktop build:enterprise:unpack
```

Platform variants are `build:enterprise:linux`,
`build:enterprise:mac:unsigned`, `build:enterprise:mac:signed`, and
`build:enterprise:win`. They write to `apps/desktop/dist-enterprise`, use the
distinct `Tutti Enterprise` identity and `tutti-enterprise` protocol, and omit
Local daemon/CLI/sidecar resources. The product module is bundled code and must
not contain credentials. `out-enterprise` and `dist-enterprise` are isolated,
ignored generated roots because they can contain the private module; do not
commit them. The Enterprise build uses that same isolated root for packaged
window loading, containment, and asset lookup. macOS and Windows variants
automatically run the structural ASAR, identity, fuse, resource, code-object
architecture/signature/entitlement, ATS/integrity, and PE/blockmap package
verifier. The ASAR gate also parses candidate references in main, preload, and
renderer JavaScript and rejects fixed New API/provider, GitLab, JuiceFS, Vault,
local-daemon, and daemon-capability credential-channel markers plus private-key
PEM headers; renderer HTML must not contain inline script content. This is a
bounded static channel check, not arbitrary secret-value, dependency provenance,
or deployed credential-leak evidence. It can also be invoked directly:

```bash
node apps/desktop/scripts/verify-enterprise-package-layout.mjs \
  --platform win32 \
  --dist apps/desktop/dist-enterprise \
  --arch x64 \
  --expected-version 1.2.3
```

The signed-mac variant additionally requires a pinned
`TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256` and
`TUTTI_ENTERPRISE_MAC_TEAM_ID`. The ordinary Windows variant remains
POSIX-host cross-build layout evidence only. A separate native Windows x64 seam
is available as `build:enterprise:win:signed`; it requires the pinned product
module digest, private `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` input, and exact
`TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1` / signer-subject pins. It writes to the
independent ignored `dist-enterprise-signed` root and fails unless the main
executable, elevation helper, and installer pass the fixed layout and
Authenticode evidence gates. It is still not a public production release
workflow or SmartScreen, updater, installer-execution, DPAPI/DACL, or real
OIDC/Gateway runtime proof; those checks and protected certificate custody
remain private release responsibilities. The checked-in fixture module is
intentionally non-runnable and proves packaging mechanics only; it is not
Enterprise service or release evidence.

Run the enterprise Remote public client-composition fixture on a host with a
display, or through Xvfb on Linux:

```bash
pnpm --filter @tutti-os/desktop test:enterprise-remote-client-smoke

# Linux/CI equivalent
xvfb-run --auto-servernum --server-args="-screen 0 1440x900x24 -nolisten tcp" \
  pnpm --filter @tutti-os/desktop test:enterprise-remote-client-smoke
```

The runner uses a test-only isolated main entry, isolated HOME/state paths,
bounded build and Electron timeouts, fixed check names, and token canary
redaction. POSIX process-group cleanup has a grandchild regression test; the
bounded Windows `taskkill` path remains unverified by the Linux CI lane.
Evidence is written to
`.tmp/enterprise-remote-client-smoke/evidence`. The fixture proves composition
of public client primitives only, including a Remote preload→IPC→main
merge-request mutation with a main-generated idempotency key and rejection of
renderer-selected branch fields before the injected fixture client. It also
opens the interactive main-owned preview WebContents and checks the ticket URL
stays out of renderer results, the assignment page has no Tutti bridge, its
partition is separate and ephemeral, and logout destroys and clears it. It also
uses real Electron to prove Remote display capture is denied, crash-reporter
startup is denied, and the isolated temporary crash directory is removed;
spellcheck is pinned by the window-preference unit contract. It does not
intentionally crash the process or inspect native minidumps. The schema-v4
fixture binds a real HTTPS/WSS server to loopback, pins its public synthetic
certificate in only the two ephemeral test sessions, proves Chromium CORS and
server `Set-Cookie` delivery on a later request, rejects disallowed real route
and method probes, completes an initial ticketed WSS handshake, proves URL
replay is denied, then gives the production renderer event-stream client a
valid `ready` frame, closes its first subscribed connection, and requires the
automatic reconnect to obtain a distinct ticket and restore the subscription.
It also resolves an assignment/session/sequence-bound terminal ticket through
the production preload/IPC/main path, exchanges adapter-shaped `input`,
`resize`, and `output` frames over real WSS, and proves replay denial. It does
not exercise company DNS, proxies, HTTP/2, public certificate trust,
repeated-failure backoff timing, production event or terminal-adapter semantics,
or a runner. It is not a Gateway/control-plane, packaged Keychain/DPAPI, signed
installer/update, VM, Docker, GitLab, JuiceFS, or New API acceptance test.

Example desktop trace capture:

```bash
TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT=9223 \
TUTTI_ELECTRON_JS_FLAGS=--max-old-space-size=8192 \
VITE_TUTTI_WHY_DID_YOU_RENDER=0 \
make dev-gui

pnpm trace:desktop -- --duration 15
```
