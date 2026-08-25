import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import {
  assertVdiStorageCapacity,
  buildVdiComposeEnvironment,
  createEphemeralVncPassword,
  parseVdiPocArguments,
  preflightVdiPoc,
  prepareVdiBuildContext,
  validateVdiDockerEndpoint,
  validateVdiDockerInfo,
  validateVdiAppImage
} from "./run-vdi-poc.mjs";
import {
  createVdiAcceptanceEvidence,
  decodeAutomatedVdiSummary,
  decodeManualVdiAcceptance,
  recordVdiPocAcceptance
} from "./vdi-poc-acceptance.mjs";

const composePath = new URL("../vdi-poc/compose.yml", import.meta.url);
const dockerfilePath = new URL("../vdi-poc/image/Dockerfile", import.meta.url);
const startupPath = new URL(
  "../vdi-poc/image/custom_startup.sh",
  import.meta.url
);
const probeScriptPath = new URL(
  "../vdi-poc/image/run-compose-probe.sh",
  import.meta.url
);
const probeComposePath = new URL(
  "../vdi-poc/image/compose-probe/compose.yml",
  import.meta.url
);
const probeDockerfilePath = new URL(
  "../vdi-poc/image/compose-probe/Dockerfile",
  import.meta.url
);
const manualAcceptanceTemplatePath = new URL(
  "../vdi-poc/manual-acceptance.template.json",
  import.meta.url
);
const launcherPath = fileURLToPath(
  new URL("./run-vdi-poc.mjs", import.meta.url)
);
const kasmAmd64Digest =
  "sha256:7ae60c2e39f1b1970329cd9798a6ca3fe2cdcc3bfcff3cad5f0883618d8c0229";
const isWindows = process.platform === "win32";

test("VDI PoC compose is loopback-only and admits its privileged VM-fixture boundary", async () => {
  const compose = parse(await readFile(composePath, "utf8"));
  const service = compose.services["tutti-vdi"];

  assert.equal(
    service.build.context,
    "${TUTTI_VDI_POC_BUILD_CONTEXT:?VDI build context is required}"
  );
  assert.equal(service.privileged, true);
  assert.equal(service.init, true);
  assert.equal(service.user, undefined);
  assert.deepEqual(service.ports, [
    "127.0.0.1:${TUTTI_VDI_POC_PORT:-6901}:6901"
  ]);
  assert.equal(
    service.environment.VNC_PW,
    "${TUTTI_VDI_POC_VNC_PASSWORD:?Ephemeral VNC password is required}"
  );
  assert.equal(service.environment.LC_ALL, "zh_CN.UTF-8");
  assert.deepEqual(service.volumes, ["tutti-vdi-profile:/home/kasm-user"]);
  assert.equal(compose.networks.default.name, "tutti-vdi-poc");
  assert.equal(JSON.stringify(service).includes("/var/run/docker.sock"), false);
  assert.match(
    service.healthcheck.test.join(" "),
    /https:\/\/127\.0\.0\.1:6901/u
  );
});

test("VDI PoC image installs the AppImage and input method without host downloads", async () => {
  const [dockerfile, startup] = await Promise.all([
    readFile(dockerfilePath, "utf8"),
    readFile(startupPath, "utf8")
  ]);

  assert.match(
    dockerfile,
    /^FROM kasmweb\/ubuntu-noble-dind-rootless:1\.17\.0@sha256:7ae60c2e39f1b1970329cd9798a6ca3fe2cdcc3bfcff3cad5f0883618d8c0229$/mu
  );
  assert.match(dockerfile, /fcitx5-chinese-addons/u);
  assert.match(dockerfile, /fonts-noto-cjk/u);
  assert.match(dockerfile, /Tutti\.AppImage --appimage-extract/u);
  assert.match(dockerfile, /-j18 -N2[\s\S]*62 0/u);
  assert.match(dockerfile, /^USER 1000$/mu);
  assert.doesNotMatch(dockerfile, /curl\s+https?:|wget\s+https?:/u);

  assert.match(startup, /\/usr\/bin\/desktop_ready/u);
  assert.match(startup, /fcitx5 --replace -d/u);
  assert.match(startup, /docker info/u);
  assert.match(startup, /\/opt\/tutti\/app\/AppRun/u);
  assert.doesNotMatch(startup, /--no-sandbox/u);
  assert.doesNotMatch(startup, /docker\.sock/u);
  if (!isWindows) {
    execFileSync("bash", ["-n", startupPath.pathname]);
  }
});

test("VDI PoC runs a registry-free rootless Docker Compose build and port probe", async () => {
  const [script, compose, dockerfile] = await Promise.all([
    readFile(probeScriptPath, "utf8"),
    readFile(probeComposePath, "utf8").then(parse),
    readFile(probeDockerfilePath, "utf8")
  ]);
  const probe = compose.services.probe;

  assert.match(script, /SecurityOptions[\s\S]*rootless/u);
  assert.match(script, /docker compose[\s\S]*up --build --detach --wait/u);
  assert.match(script, /127\.0\.0\.1:18080\/health\.txt/u);
  assert.match(script, /docker compose[\s\S]*down --volumes/u);
  assert.equal(probe.read_only, true);
  assert.deepEqual(probe.cap_drop, ["ALL"]);
  assert.deepEqual(probe.ports, ["127.0.0.1:18080:8080"]);
  assert.match(dockerfile, /^FROM scratch$/mu);
  assert.match(dockerfile, /^USER 65532:65532$/mu);
  if (!isWindows) {
    execFileSync("bash", ["-n", probeScriptPath.pathname]);
  }
});

test("VDI PoC arguments are closed and ports are bounded", () => {
  assert.deepEqual(parseVdiPocArguments(["--", "up"]), {
    command: "up",
    port: 6901
  });
  assert.deepEqual(
    parseVdiPocArguments(["up", "--port", "16901", "--appimage", "a"]),
    { appImage: "a", command: "up", port: 16901 }
  );
  assert.deepEqual(parseVdiPocArguments(["verify"]), {
    command: "verify",
    port: 6901
  });
  assert.deepEqual(parseVdiPocArguments(["record"]), {
    command: "record",
    port: 6901
  });
  assert.deepEqual(parseVdiPocArguments(["preflight", "--appimage", "a"]), {
    appImage: "a",
    command: "preflight",
    port: 6901
  });
  assert.throws(
    () => parseVdiPocArguments(["up", "--port", "80"]),
    hasVdiErrorCode("invalid_port")
  );
  assert.throws(
    () => parseVdiPocArguments(["up", "--port", "6901", "--port", "6902"]),
    hasVdiErrorCode("invalid_argument")
  );
  assert.throws(
    () => parseVdiPocArguments(["verify", "--port", "6901"]),
    hasVdiErrorCode("invalid_argument")
  );
  assert.throws(
    () => parseVdiPocArguments(["preflight", "--port", "6901"]),
    hasVdiErrorCode("invalid_argument")
  );
  assert.throws(
    () => parseVdiPocArguments(["up", "--password", "secret"]),
    hasVdiErrorCode("invalid_argument")
  );
});

test("VDI PoC preflight checks prerequisites without exposing local paths", async () => {
  const calls = [];
  let output = "";
  const report = await preflightVdiPoc(
    { appImage: "/workspace/apps/desktop/dist/Tutti.AppImage" },
    { write: (value) => (output += value) },
    {
      assertHost: () => calls.push("host"),
      inspectDocker: async () => {
        calls.push("docker");
        return "/var/lib/docker";
      },
      inspectStorage: async ({ dockerRootDirectory }) => {
        calls.push(`storage:${dockerRootDirectory}`);
      },
      validateAppImage: async (path) => {
        calls.push(`appimage:${path}`);
        return {
          name: "Tutti-1.0.0-linux-x64.AppImage",
          path,
          sha256: "a".repeat(64),
          sizeBytes: 1234
        };
      }
    }
  );

  assert.deepEqual(calls, [
    "host",
    "docker",
    "storage:/var/lib/docker",
    "appimage:/workspace/apps/desktop/dist/Tutti.AppImage"
  ]);
  assert.deepEqual(report, {
    appImage: {
      name: "Tutti-1.0.0-linux-x64.AppImage",
      sha256: "a".repeat(64),
      sizeBytes: 1234
    },
    baseImage: `kasmweb/ubuntu-noble-dind-rootless:1.17.0@${kasmAmd64Digest}`,
    checks: {
      appImageX64Elf: true,
      dockerLinuxX64: true,
      dockerLocalUnixSocket: true,
      hostLinuxX64: true,
      storageCapacity: true
    },
    minimumFreeGiB: 20,
    schemaVersion: 1,
    scope: "public-vdi-experience-poc-preflight",
    status: "ok"
  });
  assert.deepEqual(JSON.parse(output), report);
  assert.equal(output.includes("/var/lib/docker"), false);
  assert.equal(output.includes("/workspace/apps/desktop/dist"), false);
});

test("VDI PoC requires 20 GiB on both workspace and Docker filesystems", async () => {
  const minimumFreeBytes = 20n * 1024n * 1024n * 1024n;
  const blockSize = 4_096n;
  const minimumAvailableBlocks = minimumFreeBytes / blockSize;
  const calls = [];
  const capacity = await assertVdiStorageCapacity({
    dockerRootDirectory: "/var/lib/docker/",
    statfsImpl: async (directory, options) => {
      calls.push([directory, options]);
      return { bavail: minimumAvailableBlocks, bsize: blockSize };
    },
    workspaceDirectory: "/workspace/"
  });

  assert.deepEqual(calls, [
    ["/workspace", { bigint: true }],
    ["/var/lib/docker", { bigint: true }]
  ]);
  assert.deepEqual(capacity, {
    dockerAvailableBytes: minimumFreeBytes,
    minimumFreeBytes,
    workspaceAvailableBytes: minimumFreeBytes
  });

  for (const constrainedDirectory of ["/workspace", "/var/lib/docker"]) {
    await assert.rejects(
      assertVdiStorageCapacity({
        dockerRootDirectory: "/var/lib/docker",
        statfsImpl: async (directory) => ({
          bavail:
            directory === constrainedDirectory
              ? minimumAvailableBlocks - 1n
              : minimumAvailableBlocks,
          bsize: blockSize
        }),
        workspaceDirectory: "/workspace"
      }),
      hasVdiErrorCode("vdi_storage_insufficient")
    );
  }

  await assert.rejects(
    assertVdiStorageCapacity({
      dockerRootDirectory: "relative/docker",
      statfsImpl: async () => ({
        bavail: minimumAvailableBlocks,
        bsize: blockSize
      }),
      workspaceDirectory: "/workspace"
    }),
    hasVdiErrorCode("vdi_storage_check_failed")
  );
  await assert.rejects(
    assertVdiStorageCapacity({
      dockerRootDirectory: "/var/lib/docker",
      statfsImpl: async () => {
        throw new Error("unavailable");
      },
      workspaceDirectory: "/workspace"
    }),
    hasVdiErrorCode("vdi_storage_check_failed")
  );
  await assert.rejects(
    assertVdiStorageCapacity({
      dockerRootDirectory: "/var/lib/docker",
      statfsImpl: async () => ({ bavail: 1, bsize: 1 }),
      workspaceDirectory: "/workspace"
    }),
    hasVdiErrorCode("vdi_storage_check_failed")
  );
});

test("VDI PoC accepts only a local Unix Docker endpoint", () => {
  assert.equal(
    validateVdiDockerEndpoint("unix:///var/run/docker.sock/"),
    "unix:///var/run/docker.sock"
  );
  for (const endpoint of [
    "",
    "npipe:////./pipe/docker_engine",
    "ssh://builder.example.test",
    "tcp://127.0.0.1:2375",
    "unix://relative/docker.sock"
  ]) {
    assert.throws(
      () => validateVdiDockerEndpoint(endpoint),
      hasVdiErrorCode("vdi_remote_docker_denied")
    );
  }
});

test("VDI PoC requires a Linux x86-64 Docker server and absolute root", () => {
  for (const architecture of ["x86_64", "amd64"]) {
    assert.equal(
      validateVdiDockerInfo({
        Architecture: architecture,
        DockerRootDir: "/var/lib/docker/",
        OSType: "linux"
      }),
      "/var/lib/docker"
    );
  }
  for (const value of [
    null,
    {
      Architecture: "aarch64",
      DockerRootDir: "/var/lib/docker",
      OSType: "linux"
    },
    {
      Architecture: "x86_64",
      DockerRootDir: "/var/lib/docker",
      OSType: "windows"
    }
  ]) {
    assert.throws(
      () => validateVdiDockerInfo(value),
      hasVdiErrorCode("unsupported_vdi_docker")
    );
  }
  assert.throws(
    () =>
      validateVdiDockerInfo({
        Architecture: "x86_64",
        DockerRootDir: "relative/docker",
        OSType: "linux"
      }),
    hasVdiErrorCode("docker_command_failed")
  );
});

test("VDI PoC CLI preserves fixed validation codes during ESM startup", () => {
  const result = spawnSync(process.execPath, [launcherPath, "not-a-command"], {
    encoding: "utf8"
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "invalid_command: VDI PoC command failed\n");
  assert.doesNotMatch(result.stderr, /ReferenceError|vdi_poc_failed/u);
});

test(
  "VDI PoC accepts only a direct executable x86-64 ELF AppImage",
  {
    skip: isWindows
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "tutti-vdi-poc-test-"));
    const dist = join(root, "dist");
    await writeFile(join(root, "placeholder"), "x");
    await mkdir(dist, { recursive: true });
    t.after(() => rm(root, { force: true, recursive: true }));

    const artifact = join(dist, "Tutti-1.0.0-linux-x64.AppImage");
    await writeFile(artifact, createElf64Header(62));
    await chmod(artifact, 0o755);
    assert.deepEqual(
      await validateVdiAppImage(artifact, { distDirectory: dist }),
      {
        name: "Tutti-1.0.0-linux-x64.AppImage",
        path: await realpath(artifact),
        sha256: createHash("sha256")
          .update(createElf64Header(62))
          .digest("hex"),
        sizeBytes: 20
      }
    );

    const arm64Artifact = join(dist, "Tutti-1.0.0-linux-arm64.AppImage");
    await writeFile(arm64Artifact, createElf64Header(183));
    await chmod(arm64Artifact, 0o755);
    await assert.rejects(
      validateVdiAppImage(arm64Artifact, { distDirectory: dist }),
      /invalid_appimage/u
    );

    const outside = join(root, "outside.AppImage");
    await writeFile(outside, createElf64Header(62));
    await chmod(outside, 0o755);
    await assert.rejects(
      validateVdiAppImage(outside, { distDirectory: dist }),
      /invalid_appimage_path/u
    );

    const linked = join(dist, "linked.AppImage");
    await symlink(artifact, linked);
    await assert.rejects(
      validateVdiAppImage(linked, { distDirectory: dist }),
      /invalid_appimage/u
    );
  }
);

test("VDI PoC fences the validated AppImage digest before Docker build", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-vdi-context-test-"));
  const imageSource = join(root, "image-source");
  const buildContext = join(root, "build-context");
  const artifact = join(root, "Tutti.AppImage");
  const original = createElf64Header(62);
  const expectedSha256 = createHash("sha256").update(original).digest("hex");
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(imageSource, { recursive: true });
  await writeFile(join(imageSource, "Dockerfile"), "FROM scratch\n");
  await writeFile(artifact, original);

  assert.equal(
    await prepareVdiBuildContext(artifact, expectedSha256, {
      buildContext,
      imageSource
    }),
    expectedSha256
  );
  assert.deepEqual(
    await readFile(join(buildContext, "Tutti.AppImage")),
    original
  );

  await writeFile(artifact, Buffer.concat([original, Buffer.from("changed")]));
  await assert.rejects(
    prepareVdiBuildContext(artifact, expectedSha256, {
      buildContext,
      imageSource
    }),
    hasVdiErrorCode("invalid_appimage")
  );
  await assert.rejects(stat(buildContext), { code: "ENOENT" });
});

function createElf64Header(machine) {
  const header = Buffer.alloc(20);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header);
  header.writeUInt16LE(machine, 18);
  return header;
}

test("VDI PoC keeps its generated password out of command arguments and docs stay honest", async () => {
  const password = createEphemeralVncPassword();
  assert.match(password, /^[A-Za-z0-9_-]{24}$/u);
  const environment = buildVdiComposeEnvironment({
    buildContext: "/tmp/tutti-vdi-build-context",
    password,
    port: 6901
  });
  assert.equal(environment.TUTTI_VDI_POC_VNC_PASSWORD, password);

  const [launcher, readme, architecture, rootManifest] = await Promise.all([
    readFile(new URL("./run-vdi-poc.mjs", import.meta.url), "utf8"),
    readFile(new URL("../vdi-poc/README.md", import.meta.url), "utf8"),
    readFile(
      new URL("../../docs/architecture/enterprise-sandbox.md", import.meta.url),
      "utf8"
    ),
    readFile(new URL("../../package.json", import.meta.url), "utf8").then(
      JSON.parse
    )
  ]);
  assert.doesNotMatch(launcher, /--password/u);
  assert.match(readme, /not[\s\S]{0,80}production Enterprise Sandbox/iu);
  assert.match(readme, /privileged: true/u);
  assert.match(readme, /linux\/amd64\s+manifest digest/iu);
  assert.equal(launcher.includes(kasmAmd64Digest), true);
  assert.match(launcher, /artifact\.sha256/u);
  assert.equal(readme.includes(kasmAmd64Digest), true);
  assert.match(readme, /Never mount the VM\/host Docker socket/u);
  assert.match(architecture, /KasmVNC\/noVNC/u);
  assert.equal(
    rootManifest.scripts["vdi:poc"],
    "node ./tools/scripts/run-vdi-poc.mjs"
  );
  assert.match(rootManifest.scripts["test:tools"], /vdi-poc\.test\.mjs/u);
});

test("VDI PoC records only a closed manual result bound to successful automated evidence", async () => {
  const input = JSON.parse(
    await readFile(manualAcceptanceTemplatePath, "utf8")
  );
  input.completedAt = "2026-07-13T10:05:00.000Z";
  for (const name of Object.keys(input.checks)) input.checks[name] = "pass";
  input.newApiEvidence.openAiResponses = {
    latencyMs: 910,
    requestId: "resp_req_123"
  };
  input.newApiEvidence.anthropicMessages = {
    latencyMs: 870,
    requestId: "msg_req_456"
  };

  const manual = decodeManualVdiAcceptance(input);
  const automatedSummary = decodeAutomatedVdiSummary(
    createAutomatedSummary(),
    `kasmweb/ubuntu-noble-dind-rootless:1.17.0@${kasmAmd64Digest}`
  );
  const evidence = createVdiAcceptanceEvidence({
    automatedSummary,
    automatedSummarySha256: "a".repeat(64),
    manual,
    recordedAt: "2026-07-13T10:06:00.000Z"
  });

  assert.equal(evidence.status, "passed");
  assert.equal(evidence.automatedSummary.sha256, "a".repeat(64));
  assert.equal(
    evidence.newApiEvidence.openAiResponses.requestId,
    "resp_req_123"
  );
  assert.equal(
    Object.hasOwn(evidence, "notes") ||
      JSON.stringify(evidence).includes("do not retain me"),
    false
  );
});

test("VDI PoC manual evidence rejects unknown fields, free-form results, and unbound protocol details", async () => {
  const template = JSON.parse(
    await readFile(manualAcceptanceTemplatePath, "utf8")
  );
  template.completedAt = "2026-07-13T10:05:00.000Z";

  assert.throws(() =>
    decodeManualVdiAcceptance({ ...template, notes: "do not retain me" })
  );
  assert.throws(() =>
    decodeManualVdiAcceptance({
      ...template,
      checks: { ...template.checks, kasmVncLogin: "looks good" }
    })
  );
  assert.throws(() =>
    decodeManualVdiAcceptance({
      ...template,
      newApiEvidence: {
        ...template.newApiEvidence,
        openAiResponses: { latencyMs: 12, requestId: "unexpected" }
      }
    })
  );

  const manual = decodeManualVdiAcceptance(template);
  const automatedSummary = decodeAutomatedVdiSummary(
    createAutomatedSummary(),
    `kasmweb/ubuntu-noble-dind-rootless:1.17.0@${kasmAmd64Digest}`
  );
  assert.throws(() =>
    createVdiAcceptanceEvidence({
      automatedSummary,
      automatedSummarySha256: "a".repeat(64),
      manual: { ...manual, completedAt: "2026-07-13T09:59:59.000Z" },
      recordedAt: "2026-07-13T10:06:00.000Z"
    })
  );
});

test("VDI PoC recorder hashes the exact automated file, writes private evidence, and rejects linked input", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-vdi-evidence-test-"));
  const automatedPath = join(root, "summary.json");
  const manualPath = join(root, "manual.json");
  const outputPath = join(root, "evidence", "acceptance.json");
  t.after(() => rm(root, { force: true, recursive: true }));

  const automated = createAutomatedSummary();
  automated.startedAt = new Date(Date.now() - 120_000).toISOString();
  const automatedContent = `${JSON.stringify(automated, null, 2)}\n`;
  await writeFile(automatedPath, automatedContent);

  const manual = JSON.parse(
    await readFile(manualAcceptanceTemplatePath, "utf8")
  );
  manual.completedAt = new Date(Date.now() - 30_000).toISOString();
  for (const name of Object.keys(manual.checks)) manual.checks[name] = "pass";
  manual.newApiEvidence.openAiResponses = {
    latencyMs: 10,
    requestId: "resp_req_io"
  };
  manual.newApiEvidence.anthropicMessages = {
    latencyMs: 11,
    requestId: "msg_req_io"
  };
  await writeFile(manualPath, `${JSON.stringify(manual)}\n`);

  const evidence = await recordVdiPocAcceptance({
    automatedSummaryPath: automatedPath,
    expectedBaseImage: automated.baseImage,
    inputPath: manualPath,
    outputPath
  });
  assert.equal(evidence.status, "passed");
  assert.equal(
    evidence.automatedSummary.sha256,
    createHash("sha256").update(automatedContent).digest("hex")
  );
  if (!isWindows) {
    assert.equal((await stat(outputPath)).mode & 0o777, 0o600);
  }

  if (!isWindows) {
    const linkedInput = join(root, "linked-manual.json");
    await symlink(manualPath, linkedInput);
    await assert.rejects(
      recordVdiPocAcceptance({
        automatedSummaryPath: automatedPath,
        expectedBaseImage: automated.baseImage,
        inputPath: linkedInput,
        outputPath: join(root, "linked-output.json")
      }),
      /manual_acceptance_invalid/u
    );
  }
});

function hasVdiErrorCode(code) {
  return (error) => error?.code === code;
}

function createAutomatedSummary() {
  return {
    appImage: {
      name: "Tutti-1.0.0-linux-x64.AppImage",
      sha256: "b".repeat(64)
    },
    baseImage: `kasmweb/ubuntu-noble-dind-rootless:1.17.0@${kasmAmd64Digest}`,
    checks: {
      chineseImeProcess: true,
      dockerComposeBuildRun: true,
      kasmVncHttps: true,
      localDaemonProcess: true,
      localhostPort: true,
      rootlessDocker: true,
      tuttiDesktopProcess: true
    },
    kasmHttpsLatencyMs: { p95: 42, samples: 5 },
    limitations: ["one", "two", "three", "four"],
    schemaVersion: 1,
    scope: "public-vdi-experience-poc",
    startedAt: "2026-07-13T10:00:00.000Z",
    status: "ok"
  };
}
