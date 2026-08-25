import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { verifyKubeVirtDevelopmentManifest } from "../enterprise-sandbox/kubevirt/verify-manifest.mjs";

const workspaceRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);
const kubeVirtRoot = join(
  workspaceRoot,
  "tools",
  "enterprise-sandbox",
  "kubevirt"
);

test("Enterprise KubeVirt development assignment has a closed VM boundary", async () => {
  const evidence = await verifyKubeVirtDevelopmentManifest();
  assert.deepEqual(evidence, {
    assignmentId: "assignment-local-demo",
    claims: 2,
    containerDisk:
      "quay.io/kubevirt/cirros-container-disk-demo@sha256:ebdb8d8b9b480f6ee7664ed3fdde8428767664f507d98f94090edeff04d7ebf2",
    cpuCompatibilityHook: true,
    emulation: true,
    status: "ok"
  });
});

test("Enterprise KubeVirt verifier rejects network and mutable-image regressions", async () => {
  const manifest = await import("node:fs/promises").then(({ readFile }) =>
    readFile(join(kubeVirtRoot, "assignment-development-smoke.yaml"), "utf8")
  );
  const versions = await import("node:fs/promises").then(({ readFile }) =>
    readFile(join(kubeVirtRoot, "versions.env"), "utf8")
  );
  await assert.rejects(
    verifyKubeVirtDevelopmentManifest({
      manifestText: manifest.replace(
        "autoattachPodInterface: false",
        "autoattachPodInterface: true"
      ),
      versionsText: versions
    }),
    /no pod network/iu
  );
  await assert.rejects(
    verifyKubeVirtDevelopmentManifest({
      manifestText: manifest.replace(/@sha256:[a-f0-9]{64}/u, ":latest"),
      versionsText: versions
    }),
    /digest pin|forbidden host or mutable-image/iu
  );
});

test("Enterprise KubeVirt smoke resolves injected tools and the live domain identity", async () => {
  const smoke = await import("node:fs/promises").then(({ readFile }) =>
    readFile(join(kubeVirtRoot, "smoke.sh"), "utf8")
  );
  assert.match(smoke, /node_bin=\$\{NODE:-node\}/u);
  assert.match(smoke, /virsh list --state-running --name/u);
  assert.match(smoke, /virsh domstate "\$domain_names"/u);
  assert.doesNotMatch(smoke, /virsh domstate 1/u);
  assert.match(
    smoke,
    /kubevirt\.io=virt-launcher,vm\.kubevirt\.io\/name=\$virtual_machine/u
  );
  assert.match(smoke, /serviceaccount default/u);
  assert.match(smoke, /BASH_SUBSHELL/u);
});

test("Enterprise KubeVirt Arm64 emulation hook performs a structured CPU-only transform", async () => {
  const { parseAllDocuments } = await import("yaml");
  const manifest = await import("node:fs/promises").then(({ readFile }) =>
    readFile(join(kubeVirtRoot, "assignment-development-smoke.yaml"), "utf8")
  );
  const cpuHook = parseAllDocuments(manifest)
    .map((document) => document.toJSON())
    .find(
      (document) =>
        document.kind === "ConfigMap" &&
        document.metadata?.name === "arm64-emulation-cpu-hook"
    );
  const fixture = await mkdtemp(join(tmpdir(), "tutti-kubevirt-cpu-hook-"));
  try {
    const hookPath = join(fixture, "onDefineDomain.py");
    await writeFile(hookPath, cpuHook.data["onDefineDomain.py"], "utf8");
    const result = spawnSync(
      "python3",
      [
        hookPath,
        "--vmi",
        "{}",
        "--domain",
        '<domain><name>assignment</name><cpu mode="host-passthrough"><model>host</model><topology sockets="1" cores="2" threads="1" /></cpu></domain>'
      ],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /<cpu mode="custom" match="exact">/u);
    assert.match(result.stdout, /<model fallback="forbid">max<\/model>/u);
    assert.match(result.stdout, /<topology sockets="1" cores="2" threads="1"/u);
    assert.match(result.stdout, /<name>assignment<\/name>/u);
    assert.doesNotMatch(result.stdout, /host-passthrough/u);
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

test("Enterprise KubeVirt production preflight rejects unattested hardware", async () => {
  const fixture = await createKubectlFixture({ attested: false });
  try {
    const result = runPreflight(fixture, "production");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /verified VM and hardware-virtualization/iu);
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

test("Enterprise KubeVirt emulation needs acknowledgement and reports bounded evidence", async () => {
  const fixture = await createKubectlFixture({ attested: false });
  try {
    const denied = runPreflight(fixture, "development-emulation");
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /exact non-production acknowledgement/iu);

    const accepted = runPreflight(fixture, "development-emulation", {
      TUTTI_KUBEVIRT_DEVELOPMENT_EMULATION:
        "I_UNDERSTAND_THIS_IS_NOT_PRODUCTION"
    });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), {
      context: "fixture-context",
      emulation: true,
      kubeVirtVersion: "v1.8.2",
      kubernetesVersion: "v1.34.8+fixture",
      nodes: {
        architectures: ["arm64"],
        productionNodes: 0,
        readyNodes: 1,
        supportedNodes: 1
      },
      profile: "development-emulation",
      status: "ok"
    });
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

test("Enterprise KubeVirt production preflight accepts an attested supported node", async () => {
  const fixture = await createKubectlFixture({ attested: true });
  try {
    const result = runPreflight(fixture, "production");
    assert.equal(result.status, 0, result.stderr);
    const evidence = JSON.parse(result.stdout);
    assert.equal(evidence.emulation, false);
    assert.equal(evidence.nodes.productionNodes, 1);
    assert.equal(evidence.profile, "production");
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

test("Enterprise KubeVirt reuses only an exactly pinned installed release", async () => {
  const fixture = await createInstalledKubeVirtFixture();
  try {
    const result = spawnSync(
      join(kubeVirtRoot, "install.sh"),
      ["--context", "fixture-context", "--profile", "development-emulation"],
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          CURL: join(fixture, "curl"),
          KUBECTL: join(fixture, "kubectl"),
          TUTTI_KUBEVIRT_DEVELOPMENT_EMULATION:
            "I_UNDERSTAND_THIS_IS_NOT_PRODUCTION"
        }
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const outputLines = result.stdout.trim().split("\n");
    assert.equal(outputLines.length, 2);
    assert.deepEqual(JSON.parse(outputLines[1]), {
      context: "fixture-context",
      cpuCompatibilityHook: true,
      emulation: true,
      kubeVirtVersion: "v1.8.2",
      profile: "development-emulation",
      releaseReused: true,
      status: "installed"
    });
  } finally {
    await rm(fixture, { force: true, recursive: true });
  }
});

function runPreflight(fixture, profile, environment = {}) {
  return spawnSync(
    join(kubeVirtRoot, "preflight.sh"),
    ["--context", "fixture-context", "--profile", profile],
    {
      cwd: workspaceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        ...environment,
        KUBECTL: join(fixture, "kubectl")
      }
    }
  );
}

async function createKubectlFixture({ attested }) {
  const directory = await mkdtemp(join(tmpdir(), "tutti-kubevirt-kubectl-"));
  const labels = attested
    ? ',"tutti.singularity-x.ai/vm-node":"enabled","tutti.singularity-x.ai/hardware-virtualization":"verified"'
    : "";
  const source = `#!/bin/sh
set -eu
case "$*" in
  "config get-contexts fixture-context -o name") printf '%s\\n' fixture-context ;;
  "--context fixture-context version -o json") printf '%s\\n' '{"serverVersion":{"gitVersion":"v1.34.8+fixture"}}' ;;
  "--context fixture-context get nodes -o json") printf '%s\\n' '{"items":[{"metadata":{"labels":{"kubernetes.io/arch":"arm64"${labels}}},"spec":{"unschedulable":false},"status":{"conditions":[{"type":"Ready","status":"True"}],"nodeInfo":{"architecture":"arm64"}}}]}' ;;
  *) printf 'unexpected fixture kubectl call: %s\\n' "$*" >&2; exit 99 ;;
esac
`;
  const path = join(directory, "kubectl");
  await writeFile(path, source, "utf8");
  await chmod(path, 0o755);
  return directory;
}

async function createInstalledKubeVirtFixture() {
  const directory = await mkdtemp(join(tmpdir(), "tutti-kubevirt-installed-"));
  const kubectl = `#!/bin/sh
set -eu
case "$*" in
  "config get-contexts fixture-context -o name") printf '%s\\n' fixture-context ;;
  "--context fixture-context version -o json") printf '%s\\n' '{"serverVersion":{"gitVersion":"v1.34.8+fixture"}}' ;;
  "--context fixture-context get nodes -o json") printf '%s\\n' '{"items":[{"metadata":{"labels":{"kubernetes.io/arch":"arm64"}},"spec":{"unschedulable":false},"status":{"conditions":[{"type":"Ready","status":"True"}],"nodeInfo":{"architecture":"arm64"}}}]}' ;;
  *".status.observedKubeVirtVersion"*) printf '%s' v1.8.2 ;;
  *" apply -f "*) : ;;
  *".metadata.generation"*) printf '%s' 7 ;;
  *".status.observedGeneration"*) printf '%s' 7 ;;
  *"@.type==\\"Available\\""*) printf '%s' True ;;
  *".useEmulation"*) printf '%s' true ;;
  *".featureGates"*) printf '%s\\n' Sidecar ;;
  *) printf 'unexpected installed kubectl call: %s\\n' "$*" >&2; exit 99 ;;
esac
`;
  const curl = `#!/bin/sh
printf 'curl must not be called for an exactly pinned installed release\\n' >&2
exit 98
`;
  await Promise.all([
    writeExecutable(join(directory, "kubectl"), kubectl),
    writeExecutable(join(directory, "curl"), curl)
  ]);
  return directory;
}

async function writeExecutable(path, source) {
  await writeFile(path, source, "utf8");
  await chmod(path, 0o755);
}
