# OrbStack Kubernetes reference deployment

This directory deploys the single-assignment Tutti Sandbox V1 simulation to an
OrbStack Kubernetes cluster. It is an internal reference environment, not the
production KubeVirt boundary described in
`docs/architecture/enterprise-sandbox.md`.

## Security posture

- Every service is a `ClusterIP`; there is no Ingress, LoadBalancer, or NodePort.
- Access is through authenticated SSH plus `kubectl port-forward` only.
- Pods do not receive Kubernetes service-account tokens.
- NetworkPolicy denies traffic by default, permits only same-namespace traffic
  and DNS, and lets only the Docker engine reach OrbStack's fixed internal
  proxy address on TCP 8305 for pulling the digest-pinned runner image.
- Stateful fixture data uses encrypted-at-rest behavior only if the host and its
  OrbStack storage are encrypted. Kubernetes Secrets are not Vault.
- The runner talks to a dedicated DinD engine and never mounts the OrbStack host
  Docker socket.

The Docker engine Pod is privileged because this OrbStack cluster has no
KubeVirt and the fixture must exercise real `docker run`. A privileged Pod is
not a production sandbox boundary. Do not expose this deployment to untrusted
users or treat it as evidence for KubeVirt isolation.

## Deploy

On the OrbStack host, with Kubernetes context `orbstack`:

```sh
./tools/docker-simulations/kubernetes/deploy.sh
TUTTI_SANDBOX_RESET_FIXTURE_STATE=1 \
  ./tools/docker-simulations/kubernetes/smoke.sh
node ./tools/docker-simulations/kubernetes/verify-gateway-restart.mjs
```

`deploy.sh` builds the nine repository-owned images locally, creates the
runtime Secret only when absent, applies the manifests, and waits for every
Deployment. Before building, it refuses an unexpected context or node
architecture, an unready/cordoned node, active resource pressure, or a
`NoSchedule`/`NoExecute` taint. Resolve the node capacity or state; do not add a
toleration to bypass a kubelet pressure signal for this reference workload.

If the OrbStack registry proxy is unavailable, the reference-only deployment
can use a host-preloaded Alpine fixture without weakening the default digest
pin. Pull/tag the exact fixture on the host, then opt in explicitly:

```sh
TUTTI_SANDBOX_OFFLINE_EXECUTION_IMAGE=alpine:3.22.1 \
  ./tools/docker-simulations/kubernetes/deploy.sh
TUTTI_SANDBOX_OFFLINE_EXECUTION_IMAGE=alpine:3.22.1 \
TUTTI_SANDBOX_RESET_FIXTURE_STATE=1 \
  ./tools/docker-simulations/kubernetes/smoke.sh
```

This sets a narrow `TUTTI_REFERENCE_LOCAL_IMAGE=1` runner flag and is only for
the disposable OrbStack fixture; production deployments must omit it and pull
the digest-pinned image through the approved registry path.

The lifecycle fixture ends in `deleted`, so a complete smoke is intentionally
stateful. The explicit reset flag stops only the reference control-plane Pod,
moves its SQLite/WAL files into a timestamped backup directory on the same PVC,
restarts it from the fixed seeds, and then runs the smoke. Without that flag,
`smoke.sh` never resets persistent state.

The restart verifier creates one new idempotent MR effect, restarts the control
plane and Gateway Deployments, and proves the replay still comes from the PVC
with the original audit identity and source revision. It reads the fixture
bearer from the Kubernetes Secret without printing it.

For interactive access, keep the services private and forward them locally:

```sh
kubectl -n tutti-sandbox-v1 port-forward service/gateway 8080:8080
kubectl -n tutti-sandbox-v1 port-forward service/oidc 8081:8081
```

From a different computer, first create SSH tunnels to those loopback listeners.
The fixture bootstrap URLs are `http://127.0.0.1:8080` and
`http://127.0.0.1:8081`; plaintext is acceptable only inside the SSH tunnel.

Alternatively, tunnel directly to the current ClusterIP addresses:

```sh
gateway_ip=$(ssh <host> 'kubectl -n tutti-sandbox-v1 get svc gateway -o jsonpath={.spec.clusterIP}')
oidc_ip=$(ssh <host> 'kubectl -n tutti-sandbox-v1 get svc oidc -o jsonpath={.spec.clusterIP}')
ssh -NT -L 8080:"$gateway_ip":8080 -L 8081:"$oidc_ip":8081 <host>
```

The hardened Enterprise Remote desktop intentionally rejects these plaintext
fixture origins even when they are carried inside SSH. This deployment proves
the reference service graph and APIs; it is not a trusted desktop bootstrap or
production TLS endpoint.

## Functional local-frontend overlay

The optional `remote-client/` overlay exercises the intended product shape
without VNC:

```text
local Tutti Enterprise Electron
  -> HTTPS/WSS Sandbox Gateway
     -> real assignment-scoped tuttid (workspace/files/events)
     -> runnerd -> restricted terminal container -> reference Docker engine
```

On the OrbStack host, after the base reference deployment is healthy:

```sh
./tools/docker-simulations/kubernetes/remote-client/deploy.sh
curl -fsS https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway/health
curl -fsS \
  https://sandbox.singularity-x.ai:9443/tutti-sandbox/oidc/.well-known/openid-configuration
```

The DNS-only record `sandbox.singularity-x.ai` must resolve to the same direct
host address as the API/GitLab services. The traffic path remains the host's
`9443 -> apiwebsecure` bridge; no proxy or tunnel is used.

If this checkout is on a separate client Mac, render locally and send only
the manifest over SSH (the target host needs no repository checkout):

```sh
remote_host=aaron@100.125.246.22
remote_kubectl=/usr/local/bin/kubectl

kubectl kustomize --load-restrictor LoadRestrictionsNone \
  tools/docker-simulations/kubernetes/remote-client \
  | ssh "$remote_host" "$remote_kubectl apply -f -"
ssh "$remote_host" "$remote_kubectl -n tutti-sandbox-v1 wait --for=condition=Ready certificate/sandbox-singularity-x-ai-tls --timeout=5m"
ssh "$remote_host" "$remote_kubectl -n tutti-sandbox-v1 rollout restart deployment/gateway deployment/oidc"
```

The overlay obtains a dedicated `sandbox.singularity-x.ai` certificate through
the cluster's ACME DNS issuer; the API certificate Secret is not modified or
reused.

The overlay performs the same node schedulability/architecture preflight as the
base deployment, then builds `gateway`, `oidc`, `runnerd`, `preview-fixture`, and
`tuttid-full`, renders the
complete manifest through `remote-client/verify-manifest.mjs` before applying it,
provisions a separate
session-cookie secret, obtains a dedicated Sandbox TLS Secret on the direct
`apiwebsecure` entrypoint, configures Traefik path-prefix stripping, and waits
for all five Deployments. The injected
desktop product module is
`tools/docker-simulations/remote-client/enterpriseProductModule.ts`; its build
uses the existing Tutti renderer, Remote preload, AgentGUI, terminal, and file
clients. After PKCE login it resolves the assignment through authenticated
Gateway bootstrap instead of embedding an assignment API URL. OIDC access
tokens stay in the Electron main process, while the
renderer receives only an HttpOnly assignment session cookie and one-shot WSS
tickets.

Gateway preview resolution is also enabled: it issues a short-lived
assignment/port ticket and routes the request through runnerd behind the same
HTTPS prefix. Runnerd owns the server-configured target host and includes the
requested port in the dispatch, preventing Gateway from becoming a generic
network proxy. The overlay uses `preview-fixture` as that target so the
reference remains deterministic; production uses runnerd's
`PREVIEW_TARGET_MODE=assignment-containers` with the assignment's unique
workspace-container network identity.

To experience that same frontend locally after deployment, run from the
repository checkout on the client Mac:

```sh
pnpm dev:enterprise-remote
```

The launcher performs the live OIDC/REST/file/git/Agent/PTY/WSS/Docker and
localhost-preview HTTP/WSS smoke before opening the local Enterprise Electron
window. It does not use VNC; VNC remains only in the separate Phase 1
pixel-stream PoC. `--skip-build --skip-backend-smoke` can be used for a repeat
launch after the checks have already passed.

The General-settings environment-report consent is wired separately from
renderer analytics. When enabled, the Remote client posts the explicit
`agent-environment` contract to the assignment Gateway; the Gateway forwards
it to the private control plane and returns an audit receipt. It does not use
the daemon `/v1/track` endpoint. The report is bounded and omits account email,
prompts, responses, tokens, and raw logs.

This overlay is deliberately annotated
`functional-remote-client-only-not-runner-isolated`. The real daemon currently
runs in a Kubernetes Pod. Terminal create/list/get/close-guard/resize/snapshot,
delete, and WSS attach are routed through `runnerd`; the runner allocates a
digest-pinned, quota-bounded terminal container with the assignment workspace
mount and the smoke proves PTY, Docker Engine, and Compose access through that
path. Agent and Git commands are forced through the checked-in runner reference
transport, and the Agent process policy re-derives its provider configuration;
this is not a production isolation boundary. The Docker engine is the
privileged reference DinD Pod rather than rootless inner Docker, the IdP is
synthetic, and the preview target in this overlay is a fixed fixture rather
than a real workspace user-process. MR/Agent-provider production peers
are not part of this overlay. Do not expose it to untrusted
interns or call it a completed Enterprise Sandbox V1. Production still
requires the KubeVirt VM, mTLS runner ownership and durable leases, rootless
inner Docker, private control plane, Vault, company OIDC, New API proxy, GitLab
broker, signed updater, and the acceptance suite documented in
`docs/architecture/enterprise-sandbox.md`.
