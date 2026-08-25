import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { verifyAssignmentRuntimeContract } from "../enterprise-sandbox/runtime-image/verify-contract.mjs";
import {
  createAssignmentRunnerMTLSSecret,
  createAssignmentRuntimeSecret,
} from "../enterprise-sandbox/runtime-image/kubernetes/copy-runtime-secret.mjs";
import { verifyAssignmentRuntimeManifest } from "../enterprise-sandbox/runtime-image/kubernetes/verify-manifest.mjs";

const workspaceRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const runtimeRoot = resolve(
  workspaceRoot,
  "tools",
  "enterprise-sandbox",
  "runtime-image",
);

test("Assignment VM runtime bundle pins its Arm64 execution inputs", async () => {
  const result = await verifyAssignmentRuntimeContract();
  assert.deepEqual(result, {
    architecture: "arm64",
    assignmentId: "assignment-local-demo",
    baseDisk:
      "quay.io/containerdisks/ubuntu@sha256:56738e1ed88e62b3c9a5d70fbc2486931587c540fa34cc7427408453ca1e3101",
    buildImages: 2,
    downloads: 3,
    runtimeImages: 3,
    services: 5,
    status: "ok",
  });
});

test("Assignment VM runtime verifier rejects mutable base and download drift", async () => {
  const [contract, dockerfile] = await Promise.all([
    readFile(resolve(runtimeRoot, "contract.json"), "utf8"),
    readFile(resolve(runtimeRoot, "Dockerfile"), "utf8"),
  ]);
  await assert.rejects(
    verifyAssignmentRuntimeContract({
      contractText: contract.replace(
        /ubuntu@sha256:[a-f0-9]{64}/u,
        "ubuntu:24.04",
      ),
      dockerfileText: dockerfile,
      verifySources: false,
    }),
    /container disk is not digest pinned/iu,
  );
  await assert.rejects(
    verifyAssignmentRuntimeContract({
      contractText: contract.replace(
        "5f5f379166ac52e54941b3fe31e73b0796e20f2628e6a4e82b4863ed52e6751b",
        "0".repeat(64),
      ),
      dockerfileText: dockerfile,
      verifySources: false,
    }),
    /downloads do not match/iu,
  );
});

test("Assignment VM runtime verifier binds deterministic and non-root assembly", async () => {
  const [contract, dockerfile] = await Promise.all([
    readFile(resolve(runtimeRoot, "contract.json"), "utf8"),
    readFile(resolve(runtimeRoot, "Dockerfile"), "utf8"),
  ]);
  await assert.rejects(
    verifyAssignmentRuntimeContract({
      contractText: contract,
      dockerfileText: dockerfile.replace("gzip -n", "gzip"),
      verifySources: false,
    }),
    /not deterministic/iu,
  );
  await assert.rejects(
    verifyAssignmentRuntimeContract({
      contractText: contract,
      dockerfileText: dockerfile.replace("USER 65534:65534", "USER root"),
      verifySources: false,
    }),
    /not deterministic/iu,
  );
  await assert.rejects(
    verifyAssignmentRuntimeContract({
      contractText: contract,
      dockerfileText: dockerfile.replace(
        "chmod 0555 /payload",
        "chmod 0755 /payload",
      ),
      verifySources: false,
    }),
    /not deterministic/iu,
  );
});

test("Assignment VM runtime builder resolves the Docker helper directory", async () => {
  const buildScript = await readFile(resolve(runtimeRoot, "build.sh"), "utf8");
  assert.match(buildScript, /docker_command=\$\(command -v "\$docker_bin"/u);
  assert.match(
    buildScript,
    /PATH="\$\(dirname -- "\$docker_command"\):\$PATH"/u,
  );
  assert.match(buildScript, /--platform linux\/arm64/u);
  assert.match(buildScript, /docker_bin save/u);
  assert.match(
    buildScript,
    /--build-context "runtime-images=\$temporary_directory"/u,
  );
  assert.match(
    buildScript,
    /image tag "\$execution_image" "\$execution_local_image"/u,
  );
  assert.match(
    buildScript,
    /image tag "\$terminal_image" "\$terminal_local_image"/u,
  );
});

test("Assignment VM runtime manifest binds the fixed VM service zone", async () => {
  assert.deepEqual(await verifyAssignmentRuntimeManifest(), {
    assignmentId: "assignment-local-demo",
    namespace: "tutti-assignment-local-demo-runtime",
    networkPolicies: 5,
    profile: "development-emulation",
    rootlessDocker: true,
    runtimeServices: 5,
    status: "ok",
  });
});

test("Assignment VM routing uses stable domain labels rather than KubeVirt generated names", async () => {
  const [runtimeText, smokeText] = await Promise.all([
    readFile(resolve(runtimeRoot, "kubernetes", "runtime.yaml"), "utf8"),
    readFile(resolve(runtimeRoot, "kubernetes", "smoke.sh"), "utf8"),
  ]);
  assert.doesNotMatch(runtimeText, /vm\.kubevirt\.io\/name/u);
  assert.match(
    runtimeText,
    /app\.kubernetes\.io\/component: assignment-vm\s+tutti\.singularity-x\.ai\/assignment: assignment-local-demo/u,
  );
  assert.match(
    smokeText,
    /app\.kubernetes\.io\/component=assignment-vm,tutti\.singularity-x\.ai\/assignment=assignment-local-demo/u,
  );
  assert.doesNotMatch(smokeText, /vm\.kubevirt\.io\/name/u);
});

test("Assignment VM runtime manifest rejects autostart and host Docker seams", async () => {
  const [runtimeText, bootstrapText] = await Promise.all([
    readFile(resolve(runtimeRoot, "kubernetes", "runtime.yaml"), "utf8"),
    readFile(resolve(runtimeRoot, "kubernetes", "bootstrap.sh"), "utf8"),
  ]);
  await assert.rejects(
    verifyAssignmentRuntimeManifest({
      runtimeText: runtimeText.replace(
        "runStrategy: Halted",
        "runStrategy: Always",
      ),
    }),
    /halted/iu,
  );
  await assert.rejects(
    verifyAssignmentRuntimeManifest({
      bootstrapText: bootstrapText.replace(
        "systemctl daemon-reload",
        "mount --bind /var/run/docker.sock /run/tutti-docker/docker.sock\nsystemctl daemon-reload",
      ),
    }),
    /host-control seam/iu,
  );
  await assert.rejects(
    verifyAssignmentRuntimeManifest({
      runtimeText: runtimeText.replace(
        '"ro,nosuid,nodev,noexec"',
        "ro,nosuid,nodev,noexec",
      ),
    }),
    /one bounded option argument/iu,
  );
});

test("Assignment runtime Secret projection copies bounded required and all-or-none New API identity keys", () => {
  const encoded = (value) => Buffer.from(value).toString("base64");
  const runtime = createAssignmentRuntimeSecret({
    bundleSha256: "a".repeat(64),
    runtimeImagesSha256: "b".repeat(64),
    source: {
      apiVersion: "v1",
      data: {
        "llm-token-exchange-token": encoded("x".repeat(32)),
        "llm-token-secret": encoded("y".repeat(32)),
        "runner-token": encoded("runner-token"),
        "should-not-cross": encoded("private-control-plane-token"),
        "tuttid-token": encoded("tuttid-token"),
      },
      kind: "Secret",
      metadata: { name: "tutti-sandbox-runtime" },
    },
  });
  assert.equal(runtime.metadata.name, "assignment-runtime-identity");
  assert.deepEqual(Object.keys(runtime.data).sort(), [
    "bundle.sha256",
    "llm-token-exchange-token",
    "llm-token-secret",
    "runner-token",
    "runtime-images.sha256",
    "tuttid-token",
  ]);
  assert.equal(runtime.data["should-not-cross"], undefined);

  const newAPIIdentity = Object.fromEntries(
    [
      "new-api-exchange-ca.pem",
      "new-api-exchange-client-cert.pem",
      "new-api-exchange-client-key.pem",
      "new-api-exchange-runtime-session-id",
    ].map((key) => [key, encoded(`bounded-${key}`)]),
  );
  const runtimeWithNewAPI = createAssignmentRuntimeSecret({
    bundleSha256: "a".repeat(64),
    runtimeImagesSha256: "b".repeat(64),
    source: {
      apiVersion: "v1",
      data: {
        ...runtime.data,
        ...newAPIIdentity,
      },
      kind: "Secret",
      metadata: { name: "tutti-sandbox-runtime" },
    },
  });
  for (const key of Object.keys(newAPIIdentity)) {
    assert.equal(runtimeWithNewAPI.data[key], newAPIIdentity[key]);
  }
  assert.throws(
    () =>
      createAssignmentRuntimeSecret({
        bundleSha256: "a".repeat(64),
        runtimeImagesSha256: "b".repeat(64),
        source: {
          apiVersion: "v1",
          data: {
            ...runtime.data,
            "new-api-exchange-ca.pem":
              newAPIIdentity["new-api-exchange-ca.pem"],
          },
          kind: "Secret",
          metadata: { name: "tutti-sandbox-runtime" },
        },
      }),
    /CA, client certificate, client key, and runtime session together/u,
  );

  const mtls = createAssignmentRunnerMTLSSecret({
    source: {
      apiVersion: "v1",
      data: Object.fromEntries(
        [
          "ca.pem",
          "client-cert.pem",
          "client-key.pem",
          "server-cert.pem",
          "server-key.pem",
        ].map((key) => [key, encoded(`bounded-${key}`)]),
      ),
      kind: "Secret",
      metadata: { name: "tutti-runner-mtls" },
    },
  });
  assert.equal(mtls.metadata.name, "assignment-runner-mtls");
  assert.equal(Object.keys(mtls.data).length, 5);
});

test("Assignment runtime deployment refreshes artifacts and VM before waiting for claims", async () => {
  const deployText = await readFile(
    resolve(runtimeRoot, "kubernetes", "deploy.sh"),
    "utf8",
  );
  const artifactRestartMarker =
    "rollout restart \\\n  deployment/assignment-runtime-artifacts";
  const haltMarker = '-p \'{"spec":{"runStrategy":"Halted"}}\'';
  const startMarker = '-p \'{"spec":{"runStrategy":"Always"}}\'';
  const claimMarker =
    "wait \\\n  pvc/assignment-state pvc/assignment-workspace";
  const artifactRestartIndex = deployText.indexOf(artifactRestartMarker);
  const haltIndex = deployText.indexOf(haltMarker);
  const startIndex = deployText.indexOf(startMarker);
  const claimIndex = deployText.indexOf(claimMarker);
  assert.notEqual(
    artifactRestartIndex,
    -1,
    "artifact Deployment restart is missing",
  );
  assert.notEqual(haltIndex, -1, "VM halt patch is missing");
  assert.notEqual(startIndex, -1, "VM start patch is missing");
  assert.notEqual(claimIndex, -1, "PVC wait is missing");
  assert.ok(
    artifactRestartIndex < haltIndex &&
      haltIndex < startIndex &&
      startIndex < claimIndex,
    "artifact rollout and VM restart must precede the WaitForFirstConsumer wait",
  );
});

test("Assignment runtime expands the reviewed bundle on the persistent state disk", async () => {
  const bootstrapText = await readFile(
    resolve(runtimeRoot, "kubernetes", "bootstrap.sh"),
    "utf8",
  );
  assert.match(bootstrapText, /runtime_root=\/state\/runtime-root/u);
  assert.match(bootstrapText, /tar -xzf "\$bundle" -C "\$runtime_root"/u);
  assert.match(
    bootstrapText,
    /ln -sfn "\$runtime_root\/opt\/tutti" \/opt\/tutti/u,
  );
  assert.match(
    bootstrapText,
    /ln -sfn "\$runtime_root\/opt\/enterprise-sandbox" \/opt\/enterprise-sandbox/u,
  );
  assert.doesNotMatch(bootstrapText, /tar -xzf "\$bundle" -C \/(?:\s|$)/u);
});

test("Assignment runtime grants only rootlesskit the Ubuntu user namespace exception", async () => {
  const [runtimeText, bootstrapText, rootlessUnitText] = await Promise.all([
    readFile(resolve(runtimeRoot, "kubernetes", "runtime.yaml"), "utf8"),
    readFile(resolve(runtimeRoot, "kubernetes", "bootstrap.sh"), "utf8"),
    readFile(
      resolve(
        runtimeRoot,
        "kubernetes",
        "units",
        "tutti-rootless-docker.service",
      ),
      "utf8",
    ),
  ]);
  assert.match(runtimeText, /^\s+- apparmor$/mu);
  assert.match(
    bootstrapText,
    /rootlesskit_path=\/state\/runtime-root\/opt\/tutti\/docker\/rootlesskit/u,
  );
  assert.match(
    bootstrapText,
    /"\$\{rootlesskit_path\}" flags=\(unconfined\) \{\s+userns,/u,
  );
  assert.match(bootstrapText, /apparmor_parser -r "\$profile_path"/u);
  assert.doesNotMatch(
    `${runtimeText}\n${bootstrapText}`,
    /kernel\.apparmor_restrict_unprivileged_userns=0/u,
  );
  assert.match(rootlessUnitText, /StandardOutput=journal/u);
  assert.match(rootlessUnitText, /StandardError=journal/u);
  assert.match(rootlessUnitText, /WantedBy=default\.target/u);
  assert.doesNotMatch(rootlessUnitText, /User=sandbox/u);
  assert.match(bootstrapText, /Delegate=cpu cpuset io memory pids/u);
  assert.match(bootstrapText, /loginctl enable-linger "\$sandbox_user"/u);
  assert.match(
    bootstrapText,
    /rootless_systemctl enable --now tutti-rootless-docker\.service/u,
  );
});

test("Assignment runtime restores only archive-bound local image tags", async () => {
  const [bootstrapText, loaderText, loaderUnitText, runnerText] =
    await Promise.all([
      readFile(resolve(runtimeRoot, "kubernetes", "bootstrap.sh"), "utf8"),
      readFile(
        resolve(runtimeRoot, "kubernetes", "scripts", "runtime-images-load.sh"),
        "utf8",
      ),
      readFile(
        resolve(
          runtimeRoot,
          "kubernetes",
          "units",
          "tutti-runtime-images.service",
        ),
        "utf8",
      ),
      readFile(
        resolve(
          workspaceRoot,
          "tools",
          "docker-simulations",
          "runnerd",
          "server.mjs",
        ),
        "utf8",
      ),
    ]);
  assert.match(bootstrapText, /TUTTI_EXECUTION_IMAGE=alpine:3\.22\.1/u);
  assert.match(bootstrapText, /TUTTI_TERMINAL_IMAGE=docker:29-dind/u);
  assert.match(bootstrapText, /TUTTI_REFERENCE_LOCAL_IMAGE=1/u);
  assert.match(loaderText, /docker image inspect alpine:3\.22\.1/u);
  assert.match(loaderText, /docker image inspect docker:29-dind/u);
  assert.match(loaderUnitText, /TimeoutStartSec=900/u);
  assert.match(loaderUnitText, /StandardOutput=journal\+console/u);
  assert.doesNotMatch(
    loaderUnitText,
    /Requires=tutti-rootless-docker\.service/u,
  );
  assert.match(runnerText, /function resolveTerminalImage\(\)/u);
  assert.match(
    runnerText,
    /TUTTI_TERMINAL_IMAGE override requires the explicit reference local-image flag/u,
  );
  assert.match(runnerText, /override !== "docker:29-dind"/u);
});

test("Assignment runtime exposes credential-free service diagnostics on its serial console", async () => {
  const [workspaceScript, workspaceUnit, runnerUnit, tuttidUnit] =
    await Promise.all([
      readFile(
        resolve(runtimeRoot, "kubernetes", "scripts", "workspace-init.sh"),
        "utf8",
      ),
      readFile(
        resolve(
          runtimeRoot,
          "kubernetes",
          "units",
          "tutti-workspace-init.service",
        ),
        "utf8",
      ),
      readFile(
        resolve(runtimeRoot, "kubernetes", "units", "tutti-runnerd.service"),
        "utf8",
      ),
      readFile(
        resolve(runtimeRoot, "kubernetes", "units", "tuttid.service"),
        "utf8",
      ),
    ]);
  assert.match(workspaceScript, /TUTTI_WORKSPACE_INIT starting/u);
  assert.match(workspaceScript, /TUTTI_WORKSPACE_INIT failed line=/u);
  assert.match(workspaceScript, /TUTTI_WORKSPACE_INIT git-ready/u);
  assert.match(workspaceScript, /TUTTI_WORKSPACE_INIT ready/u);
  for (const unit of [workspaceUnit, runnerUnit, tuttidUnit]) {
    assert.match(unit, /StandardOutput=journal\+console/u);
    assert.match(unit, /StandardError=journal\+console/u);
  }
});

test("Assignment runtime owns the persistent roots and grants only mapped container workspace ACLs", async () => {
  const bootstrapText = await readFile(
    resolve(runtimeRoot, "kubernetes", "bootstrap.sh"),
    "utf8",
  );
  assert.match(
    bootstrapText,
    /mount -o rw,nosuid,nodev "\$device" "\$target"\s+chown "\$sandbox_user:\$sandbox_group" "\$target"/u,
  );
  assert.match(bootstrapText, /mapped_agent_uid=100999/u);
  assert.match(bootstrapText, /mapped_execution_uid=165531/u);
  assert.match(bootstrapText, /setfacl -R -x u:1000 \/workspace/u);
  assert.match(
    bootstrapText,
    /d:u:\$\{sandbox_user\}:rwx,d:u:\$\{mapped_agent_uid\}:rwx,d:u:\$\{mapped_execution_uid\}:rwx/u,
  );
  assert.doesNotMatch(bootstrapText, /setfacl -Rm u:1000/u);
});

test("runner supports only the fixed VM rootless terminal Docker socket", async () => {
  const source = await readFile(
    resolve(
      workspaceRoot,
      "tools",
      "docker-simulations",
      "runnerd",
      "server.mjs",
    ),
    "utf8",
  );
  assert.match(source, /TERMINAL_DOCKER_SOCKET/u);
  assert.match(source, /value !== "\/run\/tutti-docker\/docker\.sock"/u);
  assert.match(
    source,
    /DOCKER_HOST=unix:\/\/\/run\/tutti-docker\/docker\.sock/u,
  );
  assert.match(source, /"--group-add",\s*"2000"/u);
});
