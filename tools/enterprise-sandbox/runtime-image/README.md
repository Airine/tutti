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
