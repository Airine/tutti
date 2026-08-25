# Assignment VM Runtime Bundle

This directory turns the currently validated Tutti remote services into one
bounded Arm64 guest-runtime bundle. It is the transition from the separate
Kubernetes `tuttid-full`/`runnerd`/DinD functional overlay to an Assignment VM;
it is not the final signed production disk image.

The contract fixes:

- the Arm64 Ubuntu container-disk manifest digest used to boot the development
  VM;
- an exact multi-architecture Go build-image index, selected as Arm64 by the
  build command;
- Node 24.4.1 for Linux Arm64 by archive URL and SHA-256;
- Docker Engine 29.6.2 static and rootless-extra archives by HTTPS URL and
  SHA-256;
- the state/workspace RWO identities and guest disk serials;
- `tuttid`, runner HTTP/mTLS, LLM proxy, preview proxy, and rootless Docker
  ownership/ports/socket.

`Dockerfile` cross-builds static Linux Arm64 `tuttid` binaries and a bounded Go
artifact server, extracts the checksum-bound Node and rootless Docker archives,
copies the reviewed runner/proxy sources, and emits a deterministic gzip bundle
plus `SHA256SUMS`. The final `scratch` artifact server is non-root and contains
no assignment credentials. Runtime secrets are intentionally excluded; the
control plane must deliver short-lived assignment identity separately.

When the identity projection contains all of
`new-api-exchange-ca.pem`, `new-api-exchange-client-cert.pem`, and
`new-api-exchange-client-key.pem`, and
`new-api-exchange-runtime-session-id`, bootstrap installs the key material as
mode `0400` runtime-only files and enables the LLM proxy's exact New API adapter. The
adapter uses the certificate only for the private assignment-token exchange;
it sends the returned in-memory bearer token, never that certificate, to
`https://api.singularity-x.ai:9443` for Responses/Messages streaming. The four
fields are all-or-none: incomplete identity fails bootstrap. The adapter
derives `NEW_API_RUNTIME_SESSION_ID` from that projection and compares the
returned runtime-session scope with its fixed workload identity before using
the credential. The
checked-in development-emulation source omits the certificate triplet and
keeps synthetic LLM output; a production control plane must supply a
per-assignment Vault identity and must not reuse the runner mTLS identity.

Verify without building:

```sh
node tools/enterprise-sandbox/runtime-image/verify-contract.mjs
```

Build on the Arm64 Mac Studio Docker engine:

```sh
./tools/enterprise-sandbox/runtime-image/build.sh
```

The build result is a local development artifact-server image. The VM
provisioner must copy the emitted bundle SHA-256 into the assignment bootstrap
intent and verify the downloaded bytes before extraction. A production image
must instead bake the same reviewed payload into a signed, read-only golden
image and must not depend on this HTTP bootstrap service.

## Controlled live New API smoke

The development VM can run one disposable end-to-end check without publishing
its LLM proxy through Gateway ingress or placing service/New API tokens in
command arguments or files. Port 8085 is declared on the VMI masquerade
interface and the Assignment Service so a rootless Agent container does not
mistake VM loopback for its own loopback. A bidirectional NetworkPolicy permits
that Service port only when both endpoints are the same Assignment VM Pod; the
Gateway policy still exposes only `4545` and `8082`. The authenticated operator
smoke continues to use launcher-Pod `kubectl port-forward` rather than the
Service.
The operator-side helper projects only a matching contract-test certificate,
refuses to overwrite any different identity, and passes patch data to
`kubectl` on stdin. The smoke opens a temporary SSH plus `kubectl port-forward`,
selects only the existing fixture service-token field (not the rest of the
Secret), carries it through stdin, and emits only bounded request IDs and event
counts. It chooses a per-run remote loopback port and removes the exact
assignment-scoped `kubectl port-forward` process on exit, so an interrupted SSH
session cannot reserve the next smoke run's fixed workstation port.

Generate an `assignment-local-demo` / `runtime-local-demo` certificate, enable
both approved protocols and the approved model in the disposable policy,
restart the private exchange, project the identity, then deploy the VM runtime.
On the Kubernetes host, from the repository root (the chosen policy version
must be greater than the retained version from any earlier run):

The current controlled environment has a healthy `gpt-5.5` channel in the
approved `vip` routing group and no `claude-sonnet-4-5` channel. The smoke
therefore exercises that one model through both OpenAI Responses and Anthropic
Messages. The token's exact model limit remains `gpt-5.5`; selecting the routing
group does not authorize the VM to use other models in that group.

```sh
policy_version=$(date +%s)
KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/new-api-token-exchange/kubernetes/assignment-policy.sh \
  assignment-local-demo casdoor-contract-test \
  gpt-5.5 \
  openai-responses,anthropic-messages vip 1000000 60 "$policy_version"

ASSIGNMENT_ID=assignment-local-demo \
RUNTIME_SESSION_ID=runtime-local-demo \
KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/new-api-token-exchange/kubernetes/generate-contract-test-mtls.sh

DOCKER=/usr/local/bin/docker KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/new-api-token-exchange/kubernetes/deploy.sh
KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/runtime-image/kubernetes/project-contract-test-new-api-identity.sh install
DOCKER=/usr/local/bin/docker KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/runtime-image/kubernetes/deploy.sh
```

The runtime deploy restarts the fixed-tag development artifact Deployment,
waits for that server to become ready, then halts and recreates any running VM
before it waits for the claims. This ordering keeps the served bundle aligned
with the Secret-projected SHA-256 and reruns cloud-init after an earlier
integrity failure; applying an unchanged Deployment without this restart can
leave the previous image behind the new digest.

The reviewed runtime bundle and nested-image archive are cached on the 4 GiB
state disk. The bundle is expanded under `/state/runtime-root`, then exposed
through fixed `/opt/tutti` and `/opt/enterprise-sandbox` symlinks. It is not
expanded onto the small ephemeral Ubuntu root disk; doing so exhausts that disk
during Node header extraction before any runtime service can start.

Ubuntu 24.04 restricts unprivileged user namespaces by default. Because this
development runtime installs Docker's static rootless extras rather than the
distribution DEB, bootstrap installs and loads an AppArmor profile that grants
`userns` only to the resolved executable path
`/state/runtime-root/opt/tutti/docker/rootlesskit`; bootstrap also verifies that
the stable `/opt/tutti` entry resolves there. It deliberately does not set
`kernel.apparmor_restrict_unprivileged_userns=0`.

Rootless Docker is installed as an actual `sandbox` systemd **user** service,
not as an unsupported system service carrying `User=sandbox`. Bootstrap enables
linger, starts `user@2000.service`, and delegates only
`cpu cpuset io memory pids` to that user manager. This is what makes Docker's
`--cpus`, `--memory`, and `--pids-limit` enforcement available under cgroup v2.
The daemon writes to the user journal; if startup fails, root-owned bootstrap
copies only its last bounded journal lines to the serial console.
The daemon also creates its Unix socket with group `2000` inside the rootless
user namespace. Terminal containers join that same in-namespace group; using
the guest's `sandbox` group alone would appear as group `0` after the bind mount
and make the socket inaccessible to the non-root terminal user.

The digest-reviewed Alpine and Docker-in-Docker images are saved into the
SHA-256-bound offline archive under explicit `alpine:3.22.1` and
`docker:29-dind` tags. Docker's archive format does not retain a runnable
registry digest reference for digest-only inputs. The development runner may
use only these two exact local tags, and only when
`TUTTI_REFERENCE_LOCAL_IMAGE=1`; its normal/production defaults remain the
digest-pinned registry references. The image-loader unit has a 15-minute start
budget for the 1.1 GiB archive under software emulation and mirrors progress to
the serial console.

After mounting the RWO volumes, bootstrap owns each filesystem root as the VM
`sandbox` account rather than relying on the mountpoint's pre-mount metadata.
Workspace ACLs cover that UID plus the two exact subordinate UIDs produced by
rootless Docker for the reviewed container users (container UID `1000` maps to
`100999`; `65532` maps to `165531`). Default ACLs are applied only to
directories. The unrelated Ubuntu guest UID `1000` is explicitly removed from
the workspace ACL.

The runtime Service, NetworkPolicies, and smoke discovery select the
domain-owned pair `app.kubernetes.io/component=assignment-vm` plus the exact
assignment label. They do not depend on KubeVirt's generated
`vm.kubevirt.io/name`, which follows the guest hostname in this development
profile and can differ from the `VirtualMachine` object name.

On a workstation with this repository, run:

```sh
TUTTI_SANDBOX_SSH_TARGET=user@sandbox-host \
  ./tools/enterprise-sandbox/runtime-image/kubernetes/run-live-new-api-smoke.sh
```

The check requires Responses and Messages streaming and forced function/tool
calls, an upstream `x-oneapi-request-id`, cancellation after the first
Responses delta, and local model-allowlist denial. It never emits
prompt/response/tool-argument text or either token.
Afterward, halt the VM and wait for its VMI to disappear **before** running
`project-contract-test-new-api-identity.sh remove`; then run the exchange
contract cleanup with `ASSIGNMENT_ID=assignment-local-demo`. Removal verifies
that every projected value still equals the disposable client Secret before it
deletes any field, so it cannot silently remove a different Vault identity.
It also removes the exact `kubectl.kubernetes.io/last-applied-configuration`
annotation from each affected Secret; deleting only `data` fields would leave
the previous applied object, including credential material, in metadata.

```sh
/usr/local/bin/kubectl --context orbstack \
  -n tutti-assignment-local-demo-runtime patch \
  virtualmachine assignment-local-demo-runtime --type=merge \
  -p '{"spec":{"runStrategy":"Halted"}}'
/usr/local/bin/kubectl --context orbstack \
  -n tutti-assignment-local-demo-runtime wait \
  --for=delete virtualmachineinstance/assignment-local-demo-runtime \
  --timeout=5m
KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/runtime-image/kubernetes/project-contract-test-new-api-identity.sh remove
ASSIGNMENT_ID=assignment-local-demo KUBECTL=/usr/local/bin/kubectl \
  ./tools/enterprise-sandbox/new-api-token-exchange/kubernetes/cleanup-contract-test.sh
```

This remains development evidence. The production gate requires a
Vault-issued certificate, control-plane-owned policy lifecycle, and the same
smoke from the real assignment provisioning path.
