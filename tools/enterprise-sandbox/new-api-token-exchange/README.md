# New API Assignment Token Exchange

This directory defines the contract between an assignment VM's trusted LLM
proxy and the **private** New API token-exchange ingress. It is not a desktop
API and must never be exposed through the Sandbox Gateway or public New API
routes.

## Transport and authority

`POST /internal/v1/assignment-token-exchange` requires mutually authenticated
TLS. The verified workload identity is the authority for the assignment VM and
runtime session. The server derives the Casdoor subject, assignment ID, active
runtime session, policy version, provider/model allowlist, and quota from that
identity plus the private control plane. These fields are intentionally absent
from the request body, so an LLM proxy cannot select another assignment, user,
model, or quota.

The request body is exactly:

```json
{
  "schemaVersion": 1,
  "audience": "new-api",
  "correlationId": "edge-generated-correlation-id",
  "requestedProtocols": ["openai-responses", "anthropic-messages"]
}
```

The response is a memory-only Bearer credential plus the server-derived scope:

```json
{
  "schemaVersion": 1,
  "accessToken": "opaque-short-lived-credential",
  "tokenType": "Bearer",
  "expiresAt": "2026-07-21T17:01:00.000Z",
  "assignmentId": "assignment-123",
  "runtimeSessionId": "runtime-456",
  "oidcSubject": "casdoor-subject",
  "audience": "new-api",
  "allowedModels": ["codex-model", "claude-model"],
  "allowedProtocols": ["openai-responses", "anthropic-messages"],
  "policyVersion": 7,
  "exchangeId": "server-generated-exchange-id",
  "auditRecordId": "server-generated-audit-id"
}
```

`accessToken` is opaque to the proxy and must be accepted only by
`https://api.singularity-x.ai:9443`. Issuer policy fixes its original lifetime
to 15 seconds through 5 minutes; the production target is 60 seconds. Because
the V1 response has no caller-trusted `issuedAt`, the consumer validates that
the credential is still unexpired and cannot extend more than five minutes
from receipt. It must not require 15 seconds to remain after database/network
latency. The LLM proxy validates every returned scope field against its mTLS
identity before forwarding the token in memory to the approved
Responses/Messages client. It must not put the token in process arguments,
persistent environment files, SQLite, logs, crash dumps, desktop IPC, or
user-visible output.

The private implementation returns a bounded JSON error with an opaque
`requestId` (also `X-Tutti-Request-ID`) and one of
`caller_not_authenticated`, `policy_denied`, or `upstream_unavailable`. The
database policy function deliberately collapses an inactive assignment,
unapproved protocol/model, and quota/policy rejection to `policy_denied`; it
does not disclose assignment, user, provider, or model existence to an
unauthenticated caller. A request body that fails the private contract is
likewise returned as `policy_denied`.

The VM-facing proxy strictly decodes that two-field error but does not expose
the private reason to Agent or workspace processes. It returns only
`{"error":"llm_proxy_failed","requestId":"req_..."}` and the same opaque
`X-Tutti-Request-ID`, which is enough for an authorized operator to correlate
the failure without revealing assignment or policy existence.

Runtime/session termination uses the same verified workload identity at
`POST /internal/v1/assignment-token-revocations`. Its exact request is:

```json
{
  "schemaVersion": 1,
  "correlationId": "edge-generated-correlation-id",
  "reason": "runtime-stopped"
}
```

`reason` is one of `assignment-closed`, `assignment-paused`,
`identity-revoked`, `offboarding`, `runtime-stopped`, or the two fixed
contract-smoke reasons; it is not free-form audit text. The exact response
echoes the certified `assignmentId` / `runtimeSessionId` and request
`correlationId`, plus non-negative `revokedTokens` and an opaque
`auditRecordId`. The strict decoder rejects extra fields, a changed
correlation ID, and unsafe lifecycle reasons.

## Private deployment

The checked-in service and Kubernetes overlay implement the contract without
changing any public New API route:

- [`service`](./service) serves only TLS 1.3 with verified client
  certificates. The leaf certificate must contain exactly one URI of the form
  `spiffe://tutti.singularity-x.ai/assignment/<assignment-id>/runtime/<runtime-session-id>/llm-proxy`.
- [`kubernetes/manifest.yaml`](./kubernetes/manifest.yaml) creates only a
  two-replica `ClusterIP` Service on port 8443 in `enterprise-llm-proxy`; it
  has no Ingress, public DNS route, Cloudflare dependency, or `:443` listener.
  NetworkPolicy permits the reference `tutti-sandbox-v1` Pods labelled
  `llm-proxy` and a production assignment namespace labelled
  `tutti.singularity-x.ai/assignment` only when the caller Pod is labelled
  `app.kubernetes.io/component=assignment-vm`.
- [`kubernetes/bootstrap.sh`](./kubernetes/bootstrap.sh) provisions the
  restricted `tutti_sandbox_exchange` database role, native New API issuer
  user, assignment-policy/audit tables, and two `SECURITY DEFINER` functions.
  The runtime role has no direct privilege on New API `tokens` or `users`. An
  idempotent schema/bootstrap replay preserves the existing database password;
  deliberate rotation requires
  `TUTTI_ROTATE_EXCHANGE_DATABASE_PASSWORD=1` followed immediately by an
  exchange Deployment restart. The Deployment mounts that URL from a read-only
  Secret file; it is not projected into the container environment or
  `/proc/1/environ`.
- [`kubernetes/assignment-policy.sh`](./kubernetes/assignment-policy.sh) is
  an operator-only transition point. It writes the fixed assignment subject,
  allowed models/protocols, quota, 15--300 second TTL, and policy version; none
  of those values comes from the exchange request. Policy versions are
  monotonic: replaying the exact same payload/version is idempotent, reusing a
  version for different authority is rejected, and rollback is rejected by a
  database trigger rather than only by the shell caller. This checked-in
  deployment accepts only the existing `vip` routing group. That group is an
  internal routing choice, not model authority: every issued token still has
  New API `model_limits_enabled` with the assignment policy's exact model list.

The function creates an ordinary New API token, so expiry, status-based
revocation, finite quota, and `model_limits_enabled` continue to be enforced
by the existing New API process at `https://api.singularity-x.ai:9443`. Native
New API stores that opaque key in its `tokens` table; the exchange audit table
stores only its SHA-256 fingerprint and never the returned credential.
New API checks the native issuer user's quota as well as the short token's
quota. Bootstrap therefore provisions a finite non-loginable issuer ceiling
and repairs the legacy zero-quota state only when no issued token has recorded
consumption; replay never tops up an issuer with spend evidence. Assignment
authority still comes from each token's exact model limit, policy quota, and
expiry rather than from the issuer account.
The checked-in controlled implementation serializes issuance per assignment
and caps it at 32 simultaneously unexpired tokens, but its policy quota is a
per-issued-token ceiling. It is not evidence of aggregate assignment
request/token/spend accounting: the private control plane must add an atomic
reservation/settlement ledger before production, and that remains a release
gate.

The VM-facing consumer is
[`tools/docker-simulations/llm-proxy/new-api-forward.mjs`](../../docker-simulations/llm-proxy/new-api-forward.mjs).
It is disabled unless the assignment runtime supplies the complete CA/client
certificate/client-key triplet plus the projected runtime-session ID. When
enabled, it validates the returned assignment, runtime session, protocol,
requested model, and short expiry before forwarding the stream; it uses mTLS
only for this private exchange and never presents the workload certificate to
`api.singularity-x.ai:9443`.

For the controlled OrbStack contract test only, run in this order on the
Kubernetes host:

```sh
KUBECTL=/usr/local/bin/kubectl ./kubernetes/bootstrap.sh
KUBECTL=/usr/local/bin/kubectl ./kubernetes/assignment-policy.sh \
  assignment-contract-test casdoor-contract-test glm-4.5 \
  openai-responses vip 1000000 15 2
KUBECTL=/usr/local/bin/kubectl ./kubernetes/generate-contract-test-mtls.sh
KUBECTL=/usr/local/bin/kubectl DOCKER=/usr/local/bin/docker ./kubernetes/deploy.sh
KUBECTL=/usr/local/bin/kubectl ./kubernetes/smoke.sh
KUBECTL=/usr/local/bin/kubectl ./kubernetes/cleanup-contract-test.sh
```

The test certificate helper creates a 30-day K8s Secret solely for the
synthetic contract assignment. It is not a production certificate authority.
Production must use Vault to issue per-assignment workload certificates and a
private control plane to upsert/deactivate policies. The smoke test does not
print a credential; it proves a malformed private request receives a bounded
correlated denial, then proves issue, New API allowed-model access, model denial,
revocation, and expiry. It does not yet prove real KubeVirt VM wiring, Anthropic
Messages/OpenAI Responses streaming or tool calls, cancellation, or the
one-year request-content audit workflow. Always run the cleanup command after
the test: it removes the client-certificate Secret and test Job, and deactivates
the synthetic assignment policy while retaining its credential-free audit rows.
Cleanup first revokes any still-active native token and advances the policy
version; only after that transaction commits does it delete the disposable
client identity, so a database failure remains safely retryable.

Run the static decoder/example verification with:

```sh
node tools/enterprise-sandbox/new-api-token-exchange/verify-contract.mjs
```

Or run the combined static contract and private-deployment gate:

```sh
pnpm contract:new-api-assignment-token-exchange
```

The public New API route does not implement this private endpoint; the private
exchange service is the only implementation. Its controlled pod-level smoke
is evidence for the bounded native-token path, not evidence that the complete
KubeVirt production path is ready.
