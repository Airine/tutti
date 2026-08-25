# Enterprise Sandbox KubeVirt Foundation

This directory is the first executable KubeVirt foundation for the formal
single-person Enterprise Sandbox V1. It is separate from
`tools/docker-simulations`: the operator installation and `VirtualMachine`
lifecycle are real Kubernetes/KubeVirt operations.

It is not a complete production deployment. The checked-in assignment is an
Arm64 development smoke VM with an ephemeral digest-pinned CirrOS root disk,
two RWO data claims, no guest Pod network, and no service-account token. It does
not yet contain `tuttid`, `runnerd`, rootless Docker, JuiceFS CSI, Vault identity,
or the production workspace image.

## Version and platform gates

KubeVirt `v1.8.2` is pinned with SHA-256 for the upstream operator and CR release
assets. KubeVirt 1.8 is built for Kubernetes 1.35 and supports the previous two
minor releases, so the preflight admits only Kubernetes 1.33–1.35. The upstream
project supports both amd64 and Arm64. A repeated install skips the GitHub
download only when the operator-reported installed version exactly matches the
pin; first install and version changes still verify both release assets.

Production mode fails closed unless at least one Ready and schedulable node is
explicitly labeled by the platform operator after host-level validation:

```sh
kubectl label node <dedicated-vm-node> \
  tutti.singularity-x.ai/vm-node=enabled \
  tutti.singularity-x.ai/hardware-virtualization=verified
```

The label is an operator attestation, not a detector. Before applying it, run
`virt-host-validate qemu` on the actual Linux node and require accessible
`/dev/kvm`. The production installer never turns on KubeVirt software
emulation.

The Mac Studio OrbStack node does not expose `/dev/kvm`. It may exercise only
the explicit development profile. On Arm64, KubeVirt admits only the
`host-passthrough` CPU model, while libvirt cannot use that model with pure
QEMU emulation. The development manifest therefore enables KubeVirt's legacy
`Sidecar` gate and uses an `onDefineDomain` hook to transform only the final CPU
XML to QEMU's `max` model. The hook parses XML structurally and is not present
in the production profile:

```sh
export TUTTI_KUBEVIRT_DEVELOPMENT_EMULATION=I_UNDERSTAND_THIS_IS_NOT_PRODUCTION
./tools/enterprise-sandbox/kubevirt/install.sh \
  --context orbstack \
  --profile development-emulation

./tools/enterprise-sandbox/kubevirt/smoke.sh --context orbstack --retain
```

`--retain` leaves the VM halted and keeps its RWO claims. Omit it for an
ephemeral proof that deletes only the dedicated development namespace after the
VM halts.

For a hardware-backed cluster, install with the default production profile:

```sh
./tools/enterprise-sandbox/kubevirt/install.sh --context <production-context>
```

Do not call the OrbStack emulation run VM-isolation performance, cold-start,
warm-resume, or untrusted-tenant evidence. The next V1 layer must replace the
smoke image with the signed assignment image and route the existing Gateway to
the VM service zone.

## References

- [KubeVirt installation](https://kubevirt.io/user-guide/cluster_admin/installation/)
- [KubeVirt 1.8 release support](https://kubevirt.io/user-guide/release_notes/)
- [KubeVirt on Arm64](https://kubevirt.io/user-guide/cluster_admin/virtual_machines_on_Arm64/)
- [KubeVirt hook sidecars](https://kubevirt.io/user-guide/user_workloads/hook-sidecar/)
- [Upstream Arm64 software-emulation limitation](https://github.com/kubevirt/kubevirt/issues/11917)
