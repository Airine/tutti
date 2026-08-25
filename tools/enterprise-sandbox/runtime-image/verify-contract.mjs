#!/usr/bin/env node

import { access, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const directory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(directory, "..", "..", "..");
const contractPath = resolve(directory, "contract.json");
const dockerfilePath = resolve(directory, "Dockerfile");

const expectedBuildImages = Object.freeze({
  docker:
    "docker.io/library/docker@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659",
  go: "docker.io/library/golang@sha256:ef8c5c733079ac219c77edab604c425d748c740d8699530ea6aced9de79aea40"
});
const expectedRuntimeImages = Object.freeze({
  agent: "tutti-sim-agent-runtime:orb-v1",
  execution:
    "alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1",
  terminal:
    "docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659"
});
const expectedDownloads = Object.freeze({
  docker: Object.freeze({
    sha256: "8d16d8b3b158c132a9fb9963d4b4345746f925e287e154c9ed880ac257baf292",
    url: "https://download.docker.com/linux/static/stable/aarch64/docker-29.6.2.tgz"
  }),
  node: Object.freeze({
    sha256: "fde5421e2652e51199bc678e1e6c4d80bbb4c55337ec0a82206568517e9792ef",
    url: "https://nodejs.org/dist/v24.4.1/node-v24.4.1-linux-arm64.tar.gz"
  }),
  rootlessDocker: Object.freeze({
    sha256: "5f5f379166ac52e54941b3fe31e73b0796e20f2628e6a4e82b4863ed52e6751b",
    url: "https://download.docker.com/linux/static/stable/aarch64/docker-rootless-extras-29.6.2.tgz"
  })
});

export async function verifyAssignmentRuntimeContract(options = {}) {
  const contractText =
    options.contractText ?? (await readFile(contractPath, "utf8"));
  const dockerfile =
    options.dockerfileText ?? (await readFile(dockerfilePath, "utf8"));
  const contract = parsePlainJson(contractText);

  requireExactKeys(contract, [
    "architecture",
    "artifactImage",
    "assignmentId",
    "baseDisk",
    "buildImages",
    "downloads",
    "profile",
    "runtimeImages",
    "schemaVersion",
    "services",
    "storage"
  ]);
  requireCondition(contract.schemaVersion === 1, "Unsupported runtime schema.");
  requireCondition(
    contract.assignmentId === "assignment-local-demo" &&
      contract.architecture === "arm64" &&
      contract.profile === "development-emulation",
    "The development runtime identity is not fixed."
  );
  requireCondition(
    contract.baseDisk ===
      "quay.io/containerdisks/ubuntu@sha256:56738e1ed88e62b3c9a5d70fbc2486931587c540fa34cc7427408453ca1e3101",
    "The Arm64 Ubuntu container disk is not digest pinned."
  );
  requireCondition(
    contract.artifactImage ===
      "tutti-assignment-runtime-artifacts:arm64-dev-v1",
    "The local development artifact image identity is not fixed."
  );
  requireCondition(
    sameJsonValue(contract.buildImages, expectedBuildImages),
    "Runtime build images do not match the reviewed Arm64 pins."
  );
  requireCondition(
    sameJsonValue(contract.downloads, expectedDownloads),
    "Runtime downloads do not match the reviewed URL and digest pins."
  );
  requireCondition(
    sameJsonValue(contract.runtimeImages, expectedRuntimeImages),
    "Nested runtime images do not match the reviewed identities."
  );

  verifyStorage(contract.storage);
  verifyServices(contract.services);
  verifyDockerfile(dockerfile, contract);

  if (options.verifySources !== false) {
    await Promise.all(
      [
        "services/tuttid/main.go",
        "tools/enterprise-sandbox/runtime-image/artifact-server.go",
        "tools/enterprise-sandbox/runtime-image/kubernetes/live-new-api-smoke.mjs",
        "tools/enterprise-sandbox/runtime-image/kubernetes/project-contract-test-new-api-identity.sh",
        "tools/enterprise-sandbox/runtime-image/kubernetes/run-live-new-api-smoke.sh",
        "tools/docker-simulations/runnerd/server.mjs",
        "tools/docker-simulations/runnerd/preview-dispatch.mjs",
        "tools/docker-simulations/llm-proxy/new-api-contract.mjs",
        "tools/docker-simulations/llm-proxy/new-api-forward.mjs",
        "tools/docker-simulations/llm-proxy/server.mjs",
        "tools/enterprise-sandbox/new-api-token-exchange/contract.mjs",
        "tools/docker-simulations/preview-fixture/server.mjs"
      ].map((path) => access(resolve(repositoryRoot, path)))
    );
  }

  return Object.freeze({
    architecture: contract.architecture,
    assignmentId: contract.assignmentId,
    baseDisk: contract.baseDisk,
    buildImages: Object.keys(contract.buildImages).length,
    downloads: Object.keys(contract.downloads).length,
    runtimeImages: Object.keys(contract.runtimeImages).length,
    services: Object.keys(contract.services).length,
    status: "ok"
  });
}

function verifyStorage(storage) {
  requireExactKeys(storage, ["state", "workspace"]);
  requireExactKeys(storage.state, ["guestSerial", "mode", "mountPath"]);
  requireExactKeys(storage.workspace, ["guestSerial", "mode", "mountPath"]);
  requireCondition(
    storage.state.mode === "ReadWriteOnce" &&
      storage.state.mountPath === "/state" &&
      storage.state.guestSerial === "TUTTISTATE" &&
      storage.workspace.mode === "ReadWriteOnce" &&
      storage.workspace.mountPath === "/workspace" &&
      storage.workspace.guestSerial === "TUTTIWORKSPACE",
    "Runtime state and workspace storage identities are invalid."
  );
}

function verifyServices(services) {
  requireExactKeys(services, [
    "llmProxy",
    "previewProxy",
    "rootlessDocker",
    "runnerd",
    "tuttid"
  ]);
  const expected = {
    llmProxy: { port: 8085, user: "sandbox" },
    previewProxy: { port: 4173, user: "sandbox" },
    rootlessDocker: {
      socket: "/run/tutti-docker/docker.sock",
      user: "sandbox",
      uid: 2000
    },
    runnerd: { mtlsPort: 8443, port: 8082, user: "sandbox" },
    tuttid: { port: 4545, user: "sandbox" }
  };
  requireCondition(
    sameJsonValue(services, expected),
    "Runtime services, ports, or ownership drifted."
  );
}

function verifyDockerfile(dockerfile, contract) {
  for (const image of Object.values(contract.buildImages)) {
    requireCondition(
      dockerfile.includes(`FROM ${image}`),
      "The runtime Dockerfile does not use every pinned build image."
    );
  }
  for (const download of Object.values(contract.downloads)) {
    requireCondition(
      dockerfile.includes(`--checksum=sha256:${download.sha256}`) &&
        dockerfile.includes(download.url),
      "The runtime Dockerfile download is not checksum bound."
    );
  }
  requireCondition(
    dockerfile.includes("CGO_ENABLED=0 GOOS=linux GOARCH=arm64") &&
      dockerfile.includes("-trimpath -ldflags='-s -w -buildid='") &&
      dockerfile.includes("tar --sort=name --mtime='@0'") &&
      dockerfile.includes("gzip -n") &&
      dockerfile.includes("sha256sum assignment-runtime-arm64.tar.gz") &&
      dockerfile.includes("runtime-images-arm64.tar") &&
      dockerfile.includes("new-api-contract.mjs") &&
      dockerfile.includes("new-api-token-exchange/contract.mjs") &&
      dockerfile.includes("FROM bundle AS artifact-payload") &&
      dockerfile.includes("chmod 0555 /payload") &&
      dockerfile.includes("install -m 0444") &&
      dockerfile.includes("USER 65534:65534") &&
      dockerfile.includes("FROM scratch"),
    "The runtime bundle is not deterministic and non-root served."
  );
  requireCondition(
    !/(?:^|\s)(?:latest|curl|wget)(?:\s|$)/imu.test(dockerfile) &&
      !dockerfile.includes("COPY . ") &&
      !dockerfile.includes("--privileged"),
    "The runtime Dockerfile contains a mutable or broad build seam."
  );
}

function parsePlainJson(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Runtime contract is invalid JSON.");
  }
  requireCondition(isPlainObject(value), "Runtime contract must be an object.");
  return value;
}

function requireExactKeys(value, expected) {
  requireCondition(
    isPlainObject(value),
    "Runtime contract value must be an object."
  );
  requireCondition(
    Object.keys(value).sort().join("\0") === [...expected].sort().join("\0"),
    "Runtime contract keys are not exact."
  );
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function sameJsonValue(actual, expected) {
  return (
    JSON.stringify(canonicalize(actual)) ===
    JSON.stringify(canonicalize(expected))
  );
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize(value[key])])
  );
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(
      `${JSON.stringify(await verifyAssignmentRuntimeContract())}\n`
    );
  } catch (error) {
    process.stderr.write(
      `Assignment runtime contract verification failed: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}
