# Tutti Enterprise Sandbox Docker Simulations

This directory contains lightweight Docker-based protocol simulations for a
subset of the private infrastructure expected by Tutti Enterprise Sandbox.
They are **not production-grade** replacements. They provide disposable HTTP
fixtures for contract experiments without company credentials; the hardened
Remote desktop deliberately refuses their plaintext HTTP/WS endpoints.

## Scope

| Simulation         | Replaces                                                         | Public seam it exercises                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway/`         | Company Gateway / assignment control plane                       | Subject-bound desktop bootstrap, fixed assignment lifecycle/CAS, one-shot WS ticket/frame, strict V1 ticket envelope, MR forwarding/status, output promotion/metadata audit |
| `oidc/`            | Company OIDC provider                                            | Authorization Code + S256 PKCE and token-shape experiments                                                                                                                  |
| `juicefs/`         | JuiceFS + object storage                                         | Fixed-assignment file system, dataset mounting                                                                                                                              |
| `runnerd/`         | runnerd + per-assignment workspace/child Docker (reference only) | Fixed-scope process/terminal REST+WS plus bounded Git and provider reference routes in pinned child containers                                                              |
| `preview-fixture/` | Assignment localhost preview target (fixture only)               | Short-lived Gateway preview ticket, runner-owned assignment/port dispatch, scoped cookie continuation, and logout revocation                                                |
| `tuttid-fixture/`  | Assignment-local `tuttid` stream peer                            | Internal service-authenticated event/terminal WS frames                                                                                                                     |
| `tuttid-full/`     | Functional Remote-client assignment daemon                       | Real public `tuttid` REST/events/terminal surface for the Kubernetes Remote-client overlay                                                                                  |
| `control-plane/`   | Private V1 control plane                                         | SQLite-WAL assignment lifecycle, idempotency receipts, output promotion, and metadata-only audit                                                                            |
| `llm-proxy/`       | Assignment LLM proxy / token exchange                            | Short-token, model-policy, and synthetic SSE experiments                                                                                                                    |
| `gitlab-broker/`   | Internal GitLab broker                                           | Fixed Smart HTTP push and synthetic MR ensure                                                                                                                               |
| `hsm/`             | Certificate fixture service                                      | Local certificate metadata and download experiments                                                                                                                         |

## Quick start

```bash
cd tools/docker-simulations
# Requires Docker Compose v2+
docker compose up -d

# Run the full smoke suite
node scripts/smoke.mjs

# Stop everything
docker compose down -v
```

Every published service binds only to host loopback. If another local process
already owns Gateway port 8080, use one bounded override consistently for
startup and smoke instead of stopping that process:

```bash
TUTTI_SIM_GATEWAY_PORT=18080 docker compose up -d --build --wait
TUTTI_SIM_GATEWAY_PORT=18080 node scripts/smoke.mjs
TUTTI_SIM_GATEWAY_PORT=18080 docker compose down -v
```

The smoke invokes curl with proxy bypass for these loopback fixtures. The
override changes only Gateway's published host port and the URLs/tickets it
returns; the container still listens on 8080.

The smoke host also needs `git` and `curl`. In addition to service health and
OIDC checks, it performs an authenticated real Git clone, advances only the
fixed sandbox branch, proves protected-main and non-fast-forward pushes fail,
and asks Gateway to ensure an MR whose source revision is the accepted commit.
It writes the fixture bearer header to a mode-`0600` temporary Git config rather
than placing the token in Git command arguments, disables proxies only for that
loopback Git client, then removes the clone and config in a `finally` cleanup.

The same smoke starts a real digest-pinned runner child through `runnerd`,
replays the launch generation, inspects its Docker configuration for the fixed
non-root/network/read-only/capability/resource restrictions, stops it, verifies
`--rm` cleanup, and proves another start returns the exited tombstone. The
script also has a final label-scoped forced cleanup path. This remains a
host-socket fixture, not VM or rootless-Docker isolation evidence.
It also sends one fixed probe through each assignment/route-bound event and
terminal WebSocket, receives scoped ready and echo frames from the internal,
unpublished `tuttid-fixture`, and proves that neither short-lived ticket can
open a second connection. This exercises real bidirectional TCP/WebSocket
proxying, but not production `tuttid` event semantics or reconnect.
The smoke additionally creates one assignment output-promotion request, proves
the assignment user cannot approve it, approves it with a separate manager
fixture token, replays the decision, and queries a metadata-only audit page.
It also walks a separate lifecycle fixture through every V1 state transition,
proves a stale version is rejected, and replays the first mutation.
In the Compose graph, lifecycle, promotion, and audit requests cross the
Gateway's internal service-token boundary into the unpublished SQLite-WAL
`control-plane` service. A focused test restarts the Gateway and proves the
original lifecycle receipt replays from the same database.

The plaintext `/ws-ticket` route remains the real experience-fixture route and
is intentionally rejected by the hardened Remote client. The separate
`/ws-ticket-v1` route exercises only the public WSS ticket/receipt contract with
a synthetic `wss://` projection; it is not a usable TLS WebSocket endpoint.

The `kubernetes/remote-client/` overlay is different from the default Compose
fixture: it puts a real `tuttid` behind TLS Gateway REST and one-shot WSS
tickets, exposes the synthetic OIDC provider through the same TLS host, and can
be used by the local Enterprise Electron product module in
`remote-client/enterpriseProductModule.ts`. That path renders Tutti's existing
frontend on the user's computer; it does **not** stream an Electron window
through VNC. Terminal REST and one-shot WebSocket traffic is routed separately
through `runnerd`, which starts a digest-pinned, quota-bounded workspace
container against the reference Docker engine. The current overlay also
enables the fixed-assignment tuttid composition: Git and process/provider
requests are sent to runnerd over its private TLS 1.3/mTLS listener, while
terminal traffic remains on the Gateway's internal HTTP runner route. The
reference runner independently rejects interactive process requests unless
they match the fixed `codex app-server` Agent policy. It accepts only the exact
non-secret Tutti routing environment contract and re-derives the values passed
to the child instead of forwarding client-selected environment. The overlay
supplies the approved Codex runtime image (built from a digest-pinned base) and
a server-side short-lived LLM token exchange; provider traffic therefore
remains behind runnerd and the assignment LLM proxy rather than in the
desktop. The synthetic proxy accepts the bounded Responses/Messages
contracts, including normal instructions, reasoning, system, tool metadata,
Codex `client_metadata`, and the prompt-size/nested-value bounds exercised by
the pinned Codex 0.144.5 app-server, but does not contact New API. Runnerd
rejects client-selected provider configuration and injects a fixed
`tutti_sandbox` provider (`base_url`, `env_key`, and `wire_api`) into the
app-server command; only the server-issued short token is passed as
`OPENAI_API_KEY`. The engine
is still privileged DinD, so this is functional integration evidence only, not
the required KubeVirt plus workspace-runner security boundary.
Deployment renders the Kustomize output through
`kubernetes/remote-client/verify-manifest.mjs` and refuses unsafe fallback
configuration (fixture upstreams, non-HTTPS public/issuer URLs, hostPath,
service-account tokens, a non-root/read-write `tuttid-full` container, or a
Gateway that does not bind terminal traffic to `runnerd`).

## Experience the local Tutti frontend

After the OrbStack `remote-client/` overlay is healthy, run this from the
repository checkout on macOS (the local Keychain is used for the synthetic OIDC
refresh credential):

```sh
pnpm install --frozen-lockfile
pnpm dev:enterprise-remote
```

The command first runs the live HTTPS/WSS smoke, builds the Remote-only
Enterprise Electron composition, and opens the existing Tutti workspace UI in a
local window. The window uses the remote assignment for startup, files,
runner-backed terminal, event stream, and Docker/Compose; no local `tuttid`,
Agent CLI, or VNC desktop is started. Close the window to stop the command. For
a quick repeat after a successful build, use:

```sh
node tools/docker-simulations/remote-client/run-local-client.mjs \
  --skip-build --skip-backend-smoke
```

The local Compose simulation exposes `agent`, `files`, `git`, `merge-request`,
`preview`, and `terminal` capabilities. Its Gateway bootstrap resolves the
single assignment from the authenticated OIDC subject; the desktop does not
select an assignment ID. Its preview resolver issues a short-lived
assignment/port ticket and sends the request to runnerd. Runnerd validates the
same assignment/port scope and dispatches only to its server-configured target
host (`preview-fixture` in this fixture), so the requested port is part of the
upstream address rather than an ignored UI hint. Runnerd also contains an
`assignment-containers` mode for a production-shaped single workspace
container: it resolves that container's private Docker IP at request time and
fails closed when the assignment has no unique target. Tickets are carried by a
scoped HttpOnly cookie and revoked when the desktop session is deleted. This is
a working protocol/UX fixture for the local frontend; production still binds
the target host to the assignment workspace container and adds the VM/egress
boundary.

To repeat the pinned Codex app-server contract independently of Electron, set
`TUTTI_CODEX_BINARY` to the 0.144.5 binary in the approved Agent runtime and
run the smoke while the fixture LLM proxy is healthy:

```sh
TUTTI_CODEX_BINARY=/path/to/codex \
LLM_PROXY_URL=http://127.0.0.1:8085 \
LLM_TOKEN_EXCHANGE_TOKEN=fixture-llm-exchange-token \
node tools/docker-simulations/scripts/codex-app-server-contract-smoke.mjs
```

The default model is `gpt-5.5`, matching the remote runner policy. The Compose
fixture allowlist defaults to `codex-sim`, so use `CODEX_MODEL=codex-sim` when
running this smoke against the local Compose proxy:

```sh
CODEX_MODEL=codex-sim \
TUTTI_CODEX_BINARY=/path/to/codex \
LLM_PROXY_URL=http://127.0.0.1:8085 \
LLM_TOKEN_EXCHANGE_TOKEN=fixture-llm-exchange-token \
node tools/docker-simulations/scripts/codex-app-server-contract-smoke.mjs
```

It exchanges a short assignment token, starts `codex app-server` with the
same fixed provider settings runnerd injects, and reports only a bounded
success projection; it never prints the token or prompt.

This launcher includes an unpackaged-only synthetic OIDC callback so a local
checkout can be experienced without registering a custom URL scheme. A signed
Enterprise package must use the normal external-browser `tutti-enterprise://`
callback and company OIDC registration instead. The functional overlay remains
an internal PoC: it is not a production security boundary. Remote content
protection defaults to enabled, but this screen-shared functional product sets
the product-owned `remoteContentProtection` composition option to `false` so
internal evaluators can capture its windows. A signed production product should
omit that override or set it to `true`.

## Network layout

| Service             | Host port | Purpose                                                                                         |
| ------------------- | --------- | ----------------------------------------------------------------------------------------------- |
| gateway             | 8080      | Reverse proxy + assignment router                                                               |
| oidc                | 8081      | Authorization code / refresh token endpoint                                                     |
| minio (S3)          | 9000/9001 | Object storage for JuiceFS                                                                      |
| juicefs             | 9002      | JuiceFS mount gateway (HTTP)                                                                    |
| runnerd             | 8082      | Internal Gateway terminal REST/WS API; private overlay mTLS process/Git/provider API is on 8443 |
| gitlab-broker       | 8083      | Git repository broker                                                                           |
| certificate fixture | 8084      | Disposable self-signed certificate metadata                                                     |
| LLM proxy           | 8085      | Synthetic Responses/Messages streaming                                                          |
| tuttid fixture      | internal  | Event/terminal WebSocket peer; not published                                                    |
| control-plane       | internal  | Durable SQLite-WAL V1 state; not published                                                      |

## Security notes

- All secrets are hard-coded fixtures. Never use them outside local simulation.
- Every published endpoint is plaintext HTTP or WS. The stack does not provide
  TLS, a trusted bootstrap, or a direct connection path for the hardened Remote
  desktop. Compose binds them to `127.0.0.1`; do not weaken those mappings to
  wildcard interfaces.
- The certificate fixture initializes SoftHSM only as a placeholder; OpenSSL
  creates the disposable key and certificate on the container filesystem.
- The JuiceFS fixtures use the separated Community Edition `juicedata/mount`
  image at the v1.2.1 multi-platform OCI index digest; both init and gateway
  therefore resolve from the same immutable client image rather than a moving
  tag. Their Compose commands use an explicit `juicefs` entrypoint, keep object
  store credentials out of process arguments, fail on format errors, configure
  the gateway's own fixture credentials, and cap its local cache/buffer.
- Every checked-in simulation base and external service image is fixed to a
  multi-platform OCI index digest: Node, Alpine, Redis, MinIO, and JuiceFS.
  Version tags remain beside the digests for readability but cannot change the
  resolved bytes. This is a reproducibility guard, not signature/SBOM policy.
- The runner simulation mounts the host Docker socket. That socket is
  host-root-equivalent even though the container itself is not privileged. Run
  it only on a disposable local Docker host; it is not an isolation or
  rootless-Docker example. Its child fixture is tag/index-digest-pinned,
  networkless, read-only, non-root, capability-free, and resource-bounded, but
  those flags do not reduce the authority of the socket held by `runnerd`. The
  smoke verifies the child flags from the Docker daemon and checks no labeled
  child remains; it cannot prove containment from a compromised runner.
- `kubernetes/` provides a separate OrbStack deployment of the same reference
  graph. It publishes no Service outside the cluster, disables service-account
  token mounts, applies default-deny NetworkPolicy, persists fixture state, and
  uses SSH plus `kubectl port-forward` for access. Unlike Compose, its runner
  uses a dedicated DinD engine instead of the host socket. That engine is still
  a privileged Pod because OrbStack has no KubeVirt, so this deployment remains
  an internal PoC and must not accept untrusted users. See
  `kubernetes/README.md` for deployment and verification commands.
- Bearer tokens are fixture values. The Gateway, internal `tuttid` peer, and Git broker require exact
  checked-in fixture tokens. Gateway tickets are random, expire after 30
  seconds, bind one assignment and route, and are consumed before Gateway
  contacts the internal peer. Gateway exchanges its separate internal fixture
  credential without returning it to the client, validates the upstream
  handshake, and proxies a bounded probe plus scoped ready/echo frames in both
  directions. The internal peer accepts no arbitrary application payload, and
  neither service implements production `tuttid` semantics, mTLS, reconnect,
  shared ticket state, or active revocation. If the internal peer is unavailable,
  the Gateway returns a fixed 502 and keeps the consumed ticket unreusable.
  The internal `control-plane` accepts only its separate service token plus a
  bounded actor subject, stores assignments/effects/promotions/audit rows in a
  WAL-backed SQLite volume, and performs lifecycle/promotion mutations inside
  `BEGIN IMMEDIATE` transactions. It is a durable single-process reference
  boundary, not PostgreSQL, Vault, OIDC RBAC, or a replicated control plane.
  The Git broker also fixes one assignment, target branch, and
  `sandbox/<user>/<assignment>` branch before repository initialization. Its
  bounded Git Smart HTTP endpoint serves one fixed repository, accepts only
  authenticated fast-forward pushes to that sandbox branch, and rejects main,
  deletion, non-fast-forward, foreign-assignment, and wrong-token operations.
  The Compose smoke exercises those operations through the published broker
  port and then verifies Gateway's MR response binds the pushed revision.
  Its Alpine fixture installs the split `git-daemon` package because that
  package owns `git-http-backend`; installing only `git` passes local host tests
  but cannot serve Smart HTTP from the built image.
  It is still a local bare Git repository rather than GitLab. Its
  empty-body internal MR ensure derives a request fingerprint from those fixed
  values and the current sandbox-branch revision, keeps bounded in-memory
  idempotency records, replays a matching key, and rejects reuse after the
  revision changes. The Gateway-facing request instead uses the public V1
  assignment/idempotency/correlation intent and requires the body idempotency
  key to match the header. Gateway forwards only an empty policy-derived intent
  with a separate fixture service token and returns the public
  `{ projection, receipt }` shape, including a server-generated audit identity,
  HTTPS MR projection, operation family, completion time, and source-bound
  request fingerprint. Replays retain the original projection, audit identity,
  and completion time while changing only the receipt outcome. This state is
  still in-memory, single-process, non-durable, and non-distributed and proves
  only protocol/negative-test shapes. The runner likewise requires one exact
  fixture token and assignment before Docker, accepts only a launch ID, and
  retains in-memory generation tombstones for idempotent retries. Gateway LLM
  exchange tokens are HMAC-authenticated, assignment-bound, and short-lived;
  the proxy enforces one synthetic model per protocol and never echoes request
  content. The HMAC secret is still a checked-in fixture, not Vault, mTLS, or a
  production token format. In the Remote-client overlay, Gateway validates the
  simulation's ES256 access-token signature, issuer, audience, subject,
  lifetime, and assignment-bound renderer session cookie. This proves the
  standards-based exchange, not company IdP RBAC, group-change propagation,
  offboarding, or distributed revocation. No simulation validates production
  GitLab OAuth, RBAC, distributed replay/runner state, or service-side
  assignment ownership.
