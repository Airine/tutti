# Integrating the Docker Simulations with Tutti Desktop

These simulations let you exercise Enterprise Remote seams locally without real
company infrastructure. They are **not** a substitute for private staging.

## Start the stack

```bash
cd tools/docker-simulations
docker compose up -d
./scripts/smoke.mjs
```

All published fixture ports are loopback-only. If port 8080 is already owned,
set the same bounded `TUTTI_SIM_GATEWAY_PORT` value for Compose and the smoke
command, for example `18080`. The Gateway advertises that host port in its
assignment and WebSocket-ticket URLs. The smoke explicitly bypasses shell HTTP
proxy settings for its loopback curl probes.

Run the smoke from a host with `git` and `curl`. Its Git lane clones the fixed
Smart HTTP repository, commits and pushes to the assignment sandbox branch,
checks main and a forced non-fast-forward update remain rejected, and verifies
Gateway's synthetic MR ensure result names the accepted source revision. The
fixture bearer header lives only in a mode-`0600` temporary Git config and the
temporary checkout/config are removed even when a check fails. That config
disables Git HTTP proxying for the loopback fixture only.

The runner lane pulls its exact child-image digest on first use, starts it only
through the fixture `runnerd`, replays the launch, inspects the Docker daemon's
effective non-root/network/read-only/capability/resource settings, stops the
child, verifies `--rm` removal, and checks the exited generation tombstone does
not launch a replacement. A label-scoped final cleanup removes the child even
after a failed assertion.

## Desktop boundary

Do not point the hardened Remote desktop directly at this stack. It serves
plaintext HTTP/WS, accepts fixture bearer values, and has no authenticated
bootstrap verifier. Its Gateway consumes an in-memory assignment/route ticket,
exchanges a separate fixture credential with an unpublished `tuttid-fixture`,
validates the upstream handshake, and proxies one bounded probe plus scoped
ready/echo frames. This is a real bidirectional WebSocket transport experiment,
but it has no production `tuttid` event semantics, TLS/mTLS, reconnect, shared
ticket state, or active revocation. An unavailable internal peer returns a
fixed 502 and consumes the ticket rather than allowing a retry. The
desktop correctly requires HTTPS/WSS assignment endpoints and a private
Enterprise product composition.

Use the stack for service-contract experiments and its smoke script only. A
private staging integration must add trusted HTTPS/WSS, real OIDC validation,
RBAC, shared replay/expiry state across Gateway replicas, active socket
revocation, and the synchronous product module described in
`docs/conventions/desktop-release.md`. `TUTTI_ENTERPRISE_PRODUCT_MODULE` is a
build input for the isolated Enterprise package, not a runtime or `pnpm
dev:desktop` override.

## Windows Authenticode simulation

The certificate fixture exposes a self-signed PFX and matching metadata:

```bash
curl -fsS http://localhost:8084/signing-metadata
curl -fsS http://localhost:8084/signing.pfx \
  --output /absolute/protected/test-signing.pfx
```

Use those values for:

```bash
export WIN_CSC_LINK="/absolute/protected/test-signing.pfx"
export WIN_CSC_KEY_PASSWORD="sim-password"
export TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1="<signerSha1 from metadata>"
export TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT="<signerSubject from metadata>"
```

`WIN_CSC_LINK` must be an absolute canonical local `.pfx`/`.p12` file; the
signed packaging seam intentionally rejects certificate URLs. Because this
certificate is self-signed, Windows will not trust it as Authenticode-valid
unless the disposable CA is explicitly trusted on an isolated test machine.
The public Authenticode verifier otherwise fails closed, as intended.

## Limitations

All Dockerfile bases and Compose-owned third-party images carry immutable
multi-platform OCI index digests. This prevents fixture drift but does not
verify signatures, attestations, SBOMs, or CVE policy; production image
admission remains private platform work.

- `runnerd` uses the host Docker socket, which is host-root-equivalent, not
  KubeVirt VMs or rootless Docker. Its exact fixture token/assignment,
  launch-generation idempotency, pinned child image, and child-container
  restrictions are protocol experiments only. The Compose smoke executes and
  inspects one such child. The Kubernetes Remote-client overlay additionally
  exercises an mTLS process/Git/provider path, a fixed Codex runtime image,
  short-lived LLM token exchange, process attach, and exact-generation
  settlement; these are still functional reference contracts, not VM-level
  isolation, durable lease, or crash-reconciliation evidence.
- The interactive Agent policy accepts only the exact `codex app-server`
  request. Runnerd derives the child provider configuration server-side and
  injects a fixed `tutti_sandbox` provider with the assignment-scoped proxy
  URL; it does not forward client `OPENAI_BASE_URL` or arbitrary app-server
  arguments. The pinned Codex 0.144.5 contract is covered by a real
  app-server smoke against the synthetic Responses SSE proxy, including the
  short assignment token, `client_metadata`, 64 KiB field bounds, and bounded
  nested values.
- `gateway` keeps tickets in one process and proxies only a fixed synthetic
  probe/ready/echo exchange to one internal service-token-authenticated
  `tuttid-fixture`. It cannot prove production event/terminal semantics,
  reconnect, replica failover, logout/offboarding closure, mTLS, or 60-second
  revocation.
- The fixture Gateway also exposes `POST /api/v1/assignments/{id}/preview-url`
  and a short-lived `/preview/{id}/port/{port}/` proxy. It binds the ticket to
  one assignment and port, carries it through an HttpOnly same-prefix cookie,
  and revokes it on desktop-session deletion. Gateway forwards only to
  runnerd's assignment/port dispatch route; runnerd supplies the fixed target
  host and rejects foreign scope or missing internal authorization. The
  Compose/Kubernetes target is a synthetic web server, while production binds
  that host to the workspace container and enforces VM/egress policy.
- `GET /api/v1/desktop/bootstrap` accepts only an authenticated main-process
  bearer, resolves the single assignment bound to its OIDC `sub`, and returns
  the exact schema-v1 desktop config. It takes no assignment selector. The
  functional product module pins the public HTTPS Gateway prefix and rejects
  API, ticket, or preview endpoint substitution before creating the Remote
  runtime.
- `GET /api/v1/assignments/{id}/merge-request/status` returns the latest
  policy-derived projection (or an explicit `unavailable` status), while the
  existing `POST .../merge-request/ensure` accepts only the assignment and
  correlation/idempotency envelope. Renderer-selected project, branch, and
  title fields never cross the client boundary.
- `control-plane` persists the single-person lifecycle, output-promotion, and
  metadata-audit fixtures in a WAL-backed SQLite volume and replays a matching
  idempotency receipt after a Gateway restart. It is still one-process,
  single-node reference code: it has no PostgreSQL HA, Vault, OIDC RBAC,
  migration/backup policy, outbox, or Kubernetes/KubeVirt reconciler.
- `llm-proxy` verifies a short HMAC fixture token and emits constant synthetic
  Responses/Messages SSE without contacting New API. Its request validator has
  a bounded protocol allowlist for provider instructions, reasoning/system,
  and tool metadata, but it has no Vault exchange, upstream credential,
  quota/spend enforcement, provider cancellation, tool execution, audit
  retention, or prompt/response compliance store.
  The full Compose smoke now exchanges the token through Gateway, exercises
  both allowlisted protocol streams, rejects a denied model, foreign assignment,
  and tampered token, and checks prompt/token canaries do not enter responses or
  Compose logs. This remains synthetic cross-container evidence, not live New
  API compatibility or retention evidence.
- `juicefs` runs as a gateway, not a kernel mount.
  Its init and gateway services share one digest-pinned multi-platform
  `juicedata/mount:ce-v1.2.1` client image; that provenance guard does not turn
  the HTTP gateway fixture into CSI or read-only dataset-mount evidence. The
  exec-form commands fail closed, take backend credentials from environment
  rather than process arguments, and bound the disposable gateway cache.
- `oidc` issues software keys, not HSM-backed keys.
- `gitlab-broker` creates a disposable local repository, not GitLab. It exposes
  Git's local `http-backend` for one fixed repository and uses a server-side
  update hook to allow only authenticated fast-forward pushes to the fixed
  sandbox branch. Tests perform real clone/push and deny main,
  non-fast-forward, wrong-token, and foreign-assignment operations, but this is
  not GitLab protected-branch/RBAC evidence. The Compose smoke repeats that Git
  path through the published fixture port and checks Gateway MR revision
  binding, but it still does not contact GitLab. It simulates MR create/update
  in memory from the current branch revision. Its idempotency map disappears on
  restart and has no database transaction, replica coordination, OAuth, real
  project authorization, real MR, audit, or webhooks.
  The image explicitly installs Alpine's split `git-daemon` package for
  `git-http-backend`; keep that package when changing the broker base image.
  Gateway's fixture route validates an empty intent, uses a separate checked-in
  broker token, makes one non-retried call, and strictly projects the bounded
  response; it is not the private desktop wire contract.
- `hsm` generates its key with OpenSSL on disk; its SoftHSM token is only a
  placeholder, not a signing boundary or production CA.
- No real App Center, App Runner, or GitLab merge-request webhooks.
