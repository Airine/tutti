# Tutti VDI Experience PoC

This directory packages the current Linux Tutti Local AppImage into a
standalone KasmVNC desktop for the Phase 1 experience experiment. It is for one
isolated Linux x86-64 VM, one to three internal users, synthetic data, and a
test GitLab repository only.

The image is based on the versioned Kasm
`kasmweb/ubuntu-noble-dind-rootless:1.17.0` desktop, pinned to its Linux/amd64
manifest digest
`sha256:7ae60c2e39f1b1970329cd9798a6ca3fe2cdcc3bfcff3cad5f0883618d8c0229`.
It adds Fcitx 5 and CJK fonts, extracts the prebuilt Tutti AppImage, and launches
it after the Kasm desktop is ready. Kasm's rootless Docker engine is available
to the desktop user. The automated verifier builds and runs a registry-free
`FROM scratch` BusyBox HTTP image through real `docker compose`, then reaches
its loopback-published port.

## Run on the isolated VM

Provision real storage headroom before copying the repository or installing
dependencies. Keep at least 20 GiB free on the physical storage backing both
the workspace and Docker root; a thin VM disk limit is not proof that those
bytes are available on the host. The Linux dependency tree, AppImage build,
pinned Kasm image/layers, profile volume, and nested rootless-Docker data all
consume that capacity. Check both the virtualization host and the VM with
`df -h`, and check Docker's root with
`docker info --format '{{.DockerRootDir}}'`. Do not start the PoC on a nearly
full personal workstation or free space by deleting unrelated data.

Before `up` copies the AppImage or starts a build, the launcher asks Docker for
the selected context endpoint and refuses TCP, SSH, named-pipe, or relative
socket targets; the privileged fixture must use a local absolute Unix socket
inside the disposable VM. It also requires that daemon to report Linux x86-64,
then asks for Docker's normalized root directory and requires `statfs` to
report at least 20 GiB
available on both that directory and the workspace filesystem. It fails closed
with `vdi_storage_check_failed` when either filesystem cannot be measured and
with `vdi_storage_insufficient` when either logical value is below the floor.
This is only an early logical-capacity guard: the VM operator must still verify
that thin-provisioned or shared physical backing really has the documented
headroom.

```bash
pnpm install --frozen-lockfile
pnpm --filter @tutti-os/desktop build:linux

pnpm vdi:poc -- preflight
pnpm vdi:poc -- up
pnpm vdi:poc -- verify

# After completing the manual checks, copy and edit the closed JSON template.
cp tools/vdi-poc/manual-acceptance.template.json .tmp/vdi-poc/manual-acceptance.json
pnpm vdi:poc -- record

# Destroy the container and all PoC profile/Docker volumes.
pnpm vdi:poc -- down
```

`preflight` is read-only. It validates the Linux/x64 host, Linux/x64 daemon on a
local Unix Docker socket, workspace and Docker-root capacity, and the selected
AppImage before printing a closed JSON report. The report includes the AppImage
name, size, and SHA-256 but intentionally excludes filesystem paths,
Docker-root details, and credentials. A successful preflight is not runtime or
manual acceptance evidence; `verify` and `record` remain required after `up`.

`up` accepts `--port <1024..65535>` and `--appimage <path>`, but the AppImage
must be one regular executable ELF64 little-endian x86-64 file directly under
`apps/desktop/dist`. The launcher hashes the validated open source file and
requires the copy placed in its bounded Docker build context to have the exact
same SHA-256 before any image build starts; replacement during validation or
copy fails closed.
The launcher runs only on Linux x86-64, creates an ephemeral Kasm password in
memory, passes it to Compose without placing it in command arguments or
evidence, and prints it once to the invoking terminal. Treat terminal output
and `docker inspect` as sensitive until `down` completes.

The Kasm port is bound to `127.0.0.1` on the VM. Reach it through an SSH tunnel,
not by publishing it on the VM network:

```bash
ssh -N -L 6901:127.0.0.1:6901 <isolated-vm>
```

Then open `https://127.0.0.1:6901`, accept only the disposable Kasm
self-signed certificate for this experiment, and sign in as `kasm_user` with
the printed ephemeral password. Complete
[`acceptance-checklist.md`](./acceptance-checklist.md) without protected
content. `verify` writes sanitized machine evidence to
`.tmp/vdi-poc/evidence/summary.json`.

`record` reads only the fixed `.tmp/vdi-poc/manual-acceptance.json` path. Copy
the checked-in template there, replace `completedAt`, and set each result to
exactly `pass`, `fail`, or `not-run`. A passing OpenAI or Anthropic check also
requires its request ID and integer latency in milliseconds; a non-passing
check requires both fields to remain `null`. The decoder rejects unknown keys,
free-form notes, control characters, more than three participants, symbolic
links, files changed during its bounded descriptor read, a timestamp before the
automated run, and a manual result that is not bound to a successful
`summary.json`. It writes `.tmp/vdi-poc/evidence/acceptance.json`, including the
automated summary SHA-256. Its overall status is `passed` only when all
preconditions are true and every manual check passes.

Copy the two sanitized evidence JSON files to the approved experiment record,
then run `down` and destroy the surrounding VM. `down` removes the PoC
container, named volumes, build context, and runtime state while preserving the
local evidence files; neither `down` nor `acceptance.json` proves that an
external VM was destroyed.

## Security boundary

This is deliberately **not** the production Enterprise Sandbox:

- Kasm rootless Docker-in-Docker still requires `privileged: true`; the
  isolated VM, not this container, is the experiment boundary.
- The Kasm password is an environment-backed standalone-session credential and
  is visible to VM administrators through container metadata.
- Kasm uses its standalone self-signed HTTPS endpoint; there is no company
  OIDC, Gateway, trusted bootstrap, mTLS runner, L7 egress, KubeVirt, JuiceFS,
  Vault, GitLab broker, or New API token exchange.
- Tutti runs in Local mode with its local daemon. The verifier proves process
  presence, rootless Docker/Compose, and a loopback port only; it does not prove
  AgentGUI correctness, Chinese IME usability, Tutti preview routing, New API,
  GitLab, latency targets, tenant isolation, or production credential safety.
- Manual acceptance is a reviewer assertion over a closed schema. The recorder
  prevents arbitrary content from entering its evidence but cannot observe the
  reviewer's screen, verify request-ID retention, or attest the assertions.
- The base image is pinned to the observed Linux/amd64 manifest digest, but the
  public fixture does not verify a publisher signature or SBOM. Refresh the
  tag/digest pair only from registry manifest metadata and update the
  Dockerfile, launcher state decoder, tests, and this document together. A
  private run must still retain its SBOM evidence and destroy the VM and
  volumes after the experiment.

Never mount the VM/host Docker socket, a host home directory, production code,
production datasets, or long-lived credentials into this stack.
