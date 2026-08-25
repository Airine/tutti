#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  statfs,
  writeFile
} from "node:fs/promises";
import https from "node:https";
import { arch, platform } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findSingleAppImage } from "./smoke-linux-desktop-package.mjs";
import { recordVdiPocAcceptance } from "./vdi-poc-acceptance.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const composePath = join(workspaceRoot, "tools", "vdi-poc", "compose.yml");
const imageSourceDirectory = join(workspaceRoot, "tools", "vdi-poc", "image");
const desktopDistDirectory = join(workspaceRoot, "apps", "desktop", "dist");
const outputRoot = join(workspaceRoot, ".tmp", "vdi-poc");
const buildContextDirectory = join(outputRoot, "build-context");
const statePath = join(outputRoot, "state.json");
const evidenceDirectory = join(outputRoot, "evidence");
const summaryPath = join(evidenceDirectory, "summary.json");
const manualAcceptanceInputPath = join(outputRoot, "manual-acceptance.json");
const acceptanceEvidencePath = join(evidenceDirectory, "acceptance.json");
const containerName = "tutti-vdi-poc-desktop";
const projectName = "tutti-vdi-poc";
const defaultPort = 6901;
const maximumAppImageBytes = 2 * 1024 * 1024 * 1024;
const minimumVdiFreeBytes = 20n * 1024n * 1024n * 1024n;
const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const minimumElfIdentityBytes = 20;
const kasmBaseImage =
  "kasmweb/ubuntu-noble-dind-rootless:1.17.0@sha256:7ae60c2e39f1b1970329cd9798a6ca3fe2cdcc3bfcff3cad5f0883618d8c0229";

const limitations = Object.freeze([
  "This public VDI fixture is an experience PoC, not a production security boundary.",
  "Its privileged Kasm rootless-DinD container relies on the isolated Linux VM as the boundary.",
  "Automated checks do not prove Chinese input usability, AgentGUI behavior, Tutti preview routing, New API, GitLab, tenant isolation, or production credentials.",
  "The Kasm base is version- and linux/amd64-digest-pinned but is not signature- or SBOM-verified by this public fixture."
]);

export async function main(argv, { stdout = process.stdout } = {}) {
  const options = parseVdiPocArguments(argv);
  if (options.help) {
    stdout.write(usage());
    return null;
  }

  if (options.command === "preflight") {
    return preflightVdiPoc(options, stdout);
  }
  if (options.command === "up") {
    return startVdiPoc(options, stdout);
  }
  if (options.command === "verify") {
    return verifyVdiPoc(stdout);
  }
  if (options.command === "status") {
    return showVdiPocStatus(stdout);
  }
  if (options.command === "record") {
    return recordAcceptance(stdout);
  }
  if (options.command === "down") {
    return stopVdiPoc(stdout);
  }
  throw new VdiPocError("invalid_command");
}

export function parseVdiPocArguments(argv) {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  if (
    normalized.length === 0 ||
    normalized[0] === "--help" ||
    normalized[0] === "-h" ||
    normalized[0] === "help"
  ) {
    return { help: true };
  }
  const command = normalized[0];
  if (
    !new Set(["down", "preflight", "record", "status", "up", "verify"]).has(
      command
    )
  ) {
    throw new VdiPocError("invalid_command");
  }
  const result = { command, port: defaultPort };
  const seenOptions = new Set();
  for (let index = 1; index < normalized.length; index += 1) {
    const argument = normalized[index];
    const key = { "--appimage": "appImage", "--port": "port" }[argument];
    const optionAllowed =
      command === "up" || (command === "preflight" && key === "appImage");
    if (!key || !optionAllowed || seenOptions.has(key)) {
      throw new VdiPocError("invalid_argument");
    }
    const value = normalized[index + 1];
    if (!value || value.startsWith("--")) {
      throw new VdiPocError("invalid_argument");
    }
    if (key === "port") {
      if (result.port !== defaultPort || !/^\d{4,5}$/u.test(value)) {
        throw new VdiPocError("invalid_port");
      }
      result.port = Number(value);
      if (result.port < 1024 || result.port > 65_535) {
        throw new VdiPocError("invalid_port");
      }
    } else {
      result.appImage = value;
    }
    seenOptions.add(key);
    index += 1;
  }
  return result;
}

export async function validateVdiAppImage(
  value,
  { distDirectory = desktopDistDirectory } = {}
) {
  const appImagePath = resolve(value);
  const [distRoot, info] = await Promise.all([
    realpath(distDirectory),
    lstat(appImagePath)
  ]);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o111) === 0 ||
    info.size < minimumElfIdentityBytes ||
    info.size > maximumAppImageBytes
  ) {
    throw new VdiPocError("invalid_appimage");
  }
  const canonicalPath = await realpath(appImagePath);
  if (
    dirname(canonicalPath) !== distRoot ||
    !basename(canonicalPath).endsWith(".AppImage")
  ) {
    throw new VdiPocError("invalid_appimage_path");
  }
  const handle = await open(
    canonicalPath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  );
  try {
    const openedInfo = await handle.stat();
    if (
      !openedInfo.isFile() ||
      (openedInfo.mode & 0o111) === 0 ||
      openedInfo.size !== info.size ||
      openedInfo.dev !== info.dev ||
      openedInfo.ino !== info.ino
    ) {
      throw new VdiPocError("invalid_appimage");
    }
    const header = Buffer.alloc(minimumElfIdentityBytes);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (
      bytesRead !== header.length ||
      !header.subarray(0, elfMagic.length).equals(elfMagic) ||
      header[4] !== 2 ||
      header[5] !== 1 ||
      header[6] !== 1 ||
      header.readUInt16LE(18) !== 62
    ) {
      throw new VdiPocError("invalid_appimage");
    }
    return {
      name: basename(canonicalPath),
      path: canonicalPath,
      sha256: await sha256FileHandle(handle),
      sizeBytes: openedInfo.size
    };
  } finally {
    await handle.close();
  }
}

export function createEphemeralVncPassword() {
  return randomBytes(18).toString("base64url");
}

export function buildVdiComposeEnvironment({ buildContext, password, port }) {
  if (
    typeof password !== "string" ||
    !/^[A-Za-z0-9_-]{24}$/u.test(password) ||
    !Number.isSafeInteger(port) ||
    port < 1024 ||
    port > 65_535 ||
    !isAbsolute(buildContext)
  ) {
    throw new VdiPocError("invalid_compose_environment");
  }
  return {
    ...process.env,
    TUTTI_VDI_POC_BUILD_CONTEXT: buildContext,
    TUTTI_VDI_POC_PORT: String(port),
    TUTTI_VDI_POC_VNC_PASSWORD: password
  };
}

export async function assertVdiStorageCapacity({
  dockerRootDirectory,
  statfsImpl = statfs,
  workspaceDirectory = workspaceRoot
}) {
  const normalizedDockerRoot = normalizeLinuxAbsolutePath(dockerRootDirectory);
  const normalizedWorkspace = normalizeLinuxAbsolutePath(workspaceDirectory);
  if (
    !normalizedDockerRoot ||
    !normalizedWorkspace ||
    typeof statfsImpl !== "function"
  ) {
    throw new VdiPocError("vdi_storage_check_failed");
  }

  let filesystems;
  try {
    filesystems = await Promise.all(
      [normalizedWorkspace, normalizedDockerRoot].map(async (directory) => {
        const filesystem = await statfsImpl(directory, { bigint: true });
        if (
          typeof filesystem?.bavail !== "bigint" ||
          typeof filesystem.bsize !== "bigint" ||
          filesystem.bavail < 0n ||
          filesystem.bsize <= 0n
        ) {
          throw new Error("invalid statfs result");
        }
        return {
          availableBytes: filesystem.bavail * filesystem.bsize
        };
      })
    );
  } catch {
    throw new VdiPocError("vdi_storage_check_failed");
  }

  if (
    filesystems.some(
      ({ availableBytes }) =>
        typeof availableBytes !== "bigint" ||
        availableBytes < minimumVdiFreeBytes
    )
  ) {
    throw new VdiPocError("vdi_storage_insufficient");
  }

  return Object.freeze({
    dockerAvailableBytes: filesystems[1].availableBytes,
    minimumFreeBytes: minimumVdiFreeBytes,
    workspaceAvailableBytes: filesystems[0].availableBytes
  });
}

export function validateVdiDockerEndpoint(value) {
  if (typeof value !== "string" || !value.startsWith("unix://")) {
    throw new VdiPocError("vdi_remote_docker_denied");
  }
  const socketPath = normalizeLinuxAbsolutePath(value.slice("unix://".length));
  if (!socketPath) {
    throw new VdiPocError("vdi_remote_docker_denied");
  }
  return `unix://${socketPath}`;
}

export function validateVdiDockerInfo(value) {
  if (
    !isRecord(value) ||
    value.OSType !== "linux" ||
    !new Set(["amd64", "x86_64"]).has(value.Architecture)
  ) {
    throw new VdiPocError("unsupported_vdi_docker");
  }
  const dockerRootDirectory = normalizeLinuxAbsolutePath(value.DockerRootDir);
  if (!dockerRootDirectory) {
    throw new VdiPocError("docker_command_failed");
  }
  return dockerRootDirectory;
}

export async function preflightVdiPoc(
  options,
  stdout,
  {
    assertHost = assertSupportedHost,
    findAppImage = findSingleAppImage,
    inspectDocker = assertDockerAvailable,
    inspectStorage = assertVdiStorageCapacity,
    validateAppImage = validateVdiAppImage
  } = {}
) {
  assertHost();
  const dockerRootDirectory = await inspectDocker();
  await inspectStorage({ dockerRootDirectory });
  const selectedPath = options.appImage
    ? resolve(options.appImage)
    : await findAppImage(desktopDistDirectory);
  const artifact = await validateAppImage(selectedPath);
  const result = Object.freeze({
    appImage: Object.freeze({
      name: artifact.name,
      sha256: artifact.sha256,
      sizeBytes: artifact.sizeBytes
    }),
    baseImage: kasmBaseImage,
    checks: Object.freeze({
      appImageX64Elf: true,
      dockerLinuxX64: true,
      dockerLocalUnixSocket: true,
      hostLinuxX64: true,
      storageCapacity: true
    }),
    minimumFreeGiB: Number(minimumVdiFreeBytes / (1024n * 1024n * 1024n)),
    schemaVersion: 1,
    scope: "public-vdi-experience-poc-preflight",
    status: "ok"
  });
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

async function startVdiPoc(options, stdout) {
  assertSupportedHost();
  const dockerRootDirectory = await assertDockerAvailable();
  if (await containerExists()) {
    throw new VdiPocError("vdi_already_running");
  }
  await assertVdiStorageCapacity({ dockerRootDirectory });
  const selectedPath = options.appImage
    ? resolve(options.appImage)
    : await findSingleAppImage(desktopDistDirectory);
  const artifact = await validateVdiAppImage(selectedPath);
  const appImageSha256 = await prepareVdiBuildContext(
    artifact.path,
    artifact.sha256
  );

  const password = createEphemeralVncPassword();
  const environment = buildVdiComposeEnvironment({
    buildContext: buildContextDirectory,
    password,
    port: options.port
  });
  const startedAtMs = Date.now();
  try {
    await runDocker(
      [
        "compose",
        "--project-name",
        projectName,
        "--file",
        composePath,
        "up",
        "--build",
        "--detach"
      ],
      { environment, timeoutMs: 30 * 60_000 }
    );
    await waitForHealthyContainer(180_000);
    await writeJsonAtomically(statePath, {
      appImage: artifact.name,
      appImageSha256,
      baseImage: kasmBaseImage,
      port: options.port,
      scope: "public-vdi-experience-poc",
      startedAt: new Date(startedAtMs).toISOString()
    });
    stdout.write(
      [
        "Tutti VDI experience PoC started.",
        `URL: https://127.0.0.1:${options.port}`,
        "Username: kasm_user",
        `Ephemeral password: ${password}`,
        "Run `pnpm vdi:poc -- verify`, then complete tools/vdi-poc/acceptance-checklist.md.",
        "Run `pnpm vdi:poc -- down` to destroy the container and all PoC volumes."
      ].join("\n") + "\n"
    );
    return { port: options.port, status: "running" };
  } catch (error) {
    await composeDown(environment, { bestEffort: true });
    throw normalizeError(error, "vdi_start_failed");
  }
}

async function verifyVdiPoc(stdout) {
  assertSupportedHost();
  await assertDockerAvailable();
  const state = await readState();
  const summary = {
    appImage: {
      name: state.appImage,
      sha256: state.appImageSha256
    },
    baseImage: state.baseImage,
    checks: {
      chineseImeProcess: false,
      dockerComposeBuildRun: false,
      kasmVncHttps: false,
      localDaemonProcess: false,
      localhostPort: false,
      rootlessDocker: false,
      tuttiDesktopProcess: false
    },
    limitations,
    schemaVersion: 1,
    scope: "public-vdi-experience-poc",
    startedAt: state.startedAt,
    status: "failed"
  };

  try {
    const health = await inspectHealth();
    requireCheck(health === "healthy", "kasm_not_healthy");
    const latencies = [];
    for (let index = 0; index < 5; index += 1) {
      latencies.push(await probeKasmHttps(state.port));
    }
    summary.checks.kasmVncHttps = true;
    summary.kasmHttpsLatencyMs = {
      p95: percentile95(latencies),
      samples: latencies.length
    };

    await dockerExec(
      'test -s "$HOME/.local/state/tutti-vdi-poc/desktop.pid" && pid=$(cat "$HOME/.local/state/tutti-vdi-poc/desktop.pid") && kill -0 "$pid"'
    );
    summary.checks.tuttiDesktopProcess = true;
    await dockerExec("pgrep -x tuttid >/dev/null");
    summary.checks.localDaemonProcess = true;
    await dockerExec("pgrep -x fcitx5 >/dev/null");
    summary.checks.chineseImeProcess = true;

    const securityOptions = await dockerExec(
      "docker info --format '{{json .SecurityOptions}}'"
    );
    requireCheck(securityOptions.includes("rootless"), "docker_not_rootless");
    summary.checks.rootlessDocker = true;

    const probeResult = await dockerExec("/opt/tutti-vdi/run-compose-probe.sh");
    requireCheck(
      probeResult.trim() === "tutti-vdi-compose-probe-ok",
      "compose_probe_failed"
    );
    summary.checks.dockerComposeBuildRun = true;
    summary.checks.localhostPort = true;
    summary.status = "ok";
    await writeJsonAtomically(summaryPath, summary);
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } catch (error) {
    const normalized = normalizeError(error, "vdi_verify_failed");
    summary.errorCode = normalized.code;
    await writeJsonAtomically(summaryPath, summary);
    throw normalized;
  }
}

async function showVdiPocStatus(stdout) {
  await assertDockerAvailable();
  const state = await readState();
  const status = {
    health: await inspectHealth(),
    port: state.port,
    scope: state.scope,
    status: "running"
  };
  if (status.health !== "healthy") status.status = "degraded";
  stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  return status;
}

async function recordAcceptance(stdout) {
  let evidence;
  try {
    evidence = await recordVdiPocAcceptance({
      automatedSummaryPath: summaryPath,
      expectedBaseImage: kasmBaseImage,
      inputPath: manualAcceptanceInputPath,
      outputPath: acceptanceEvidencePath
    });
  } catch (error) {
    const code = new Set([
      "automated_summary_invalid",
      "manual_acceptance_invalid"
    ]).has(error?.code)
      ? error.code
      : "acceptance_record_failed";
    throw new VdiPocError(code);
  }
  stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}

async function stopVdiPoc(stdout) {
  await assertDockerAvailable();
  const state = await readOptionalState();
  await mkdir(buildContextDirectory, { recursive: true });
  const environment = buildVdiComposeEnvironment({
    buildContext: buildContextDirectory,
    password: createEphemeralVncPassword(),
    port: state?.port ?? defaultPort
  });
  await composeDown(environment);
  await Promise.all([
    rm(buildContextDirectory, { force: true, recursive: true }),
    rm(statePath, { force: true })
  ]);
  stdout.write(
    "Tutti VDI experience PoC container and volumes were removed.\n"
  );
  return { status: "stopped" };
}

export async function prepareVdiBuildContext(
  appImagePath,
  expectedSha256,
  {
    buildContext = buildContextDirectory,
    imageSource = imageSourceDirectory
  } = {}
) {
  if (!/^[a-f0-9]{64}$/u.test(expectedSha256)) {
    throw new VdiPocError("invalid_appimage");
  }
  await mkdir(dirname(buildContext), { recursive: true });
  await rm(buildContext, { force: true, recursive: true });
  await cp(imageSource, buildContext, {
    errorOnExist: true,
    force: false,
    recursive: true
  });
  const target = join(buildContext, "Tutti.AppImage");
  await copyFile(appImagePath, target);
  await chmod(target, 0o755);
  const copiedSha256 = await sha256File(target);
  if (copiedSha256 !== expectedSha256) {
    await rm(buildContext, { force: true, recursive: true });
    throw new VdiPocError("invalid_appimage");
  }
  return copiedSha256;
}

async function composeDown(environment, { bestEffort = false } = {}) {
  try {
    await runDocker(
      [
        "compose",
        "--project-name",
        projectName,
        "--file",
        composePath,
        "down",
        "--volumes",
        "--remove-orphans"
      ],
      { environment, timeoutMs: 120_000 }
    );
  } catch (error) {
    if (!bestEffort) throw error;
    // Failed-start cleanup remains best-effort so the original fixed code wins.
  }
}

async function dockerExec(command) {
  const { stdout } = await runDocker(
    ["exec", "--user", "1000", containerName, "bash", "-lc", command],
    { timeoutMs: 180_000 }
  );
  return stdout;
}

async function assertDockerAvailable() {
  const { stdout: endpointOutput } = await runDocker(
    ["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"],
    { timeoutMs: 5_000 }
  );
  let endpoint;
  try {
    endpoint = JSON.parse(endpointOutput.trim());
  } catch {
    throw new VdiPocError("docker_command_failed");
  }
  validateVdiDockerEndpoint(endpoint);

  const { stdout } = await runDocker(["info", "--format", "{{json .}}"], {
    timeoutMs: 10_000
  });
  let dockerInfo;
  try {
    dockerInfo = JSON.parse(stdout.trim());
  } catch {
    throw new VdiPocError("docker_command_failed");
  }
  return validateVdiDockerInfo(dockerInfo);
}

async function containerExists() {
  try {
    await runDocker(["inspect", containerName], { timeoutMs: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function inspectHealth() {
  const { stdout } = await runDocker(
    ["inspect", "--format", "{{.State.Health.Status}}", containerName],
    { timeoutMs: 5_000 }
  );
  return stdout.trim();
}

async function waitForHealthyContainer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = await inspectHealth();
      if (health === "healthy") return;
      if (health === "unhealthy") {
        throw new VdiPocError("kasm_unhealthy");
      }
    } catch (error) {
      if (error instanceof VdiPocError && error.code === "kasm_unhealthy") {
        throw error;
      }
    }
    await sleep(2_000);
  }
  throw new VdiPocError("kasm_health_timeout");
}

function runDocker(args, { environment = process.env, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      "docker",
      args,
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        env: environment,
        maxBuffer: 8 * 1024 * 1024,
        timeout: timeoutMs
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(new VdiPocError("docker_command_failed"));
          return;
        }
        resolvePromise({ stderr, stdout });
      }
    );
  });
}

function probeKasmHttps(port) {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = performance.now();
    const request = https.request(
      {
        host: "127.0.0.1",
        method: "GET",
        path: "/",
        port,
        rejectUnauthorized: false,
        timeout: 5_000
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          if ((response.statusCode ?? 500) >= 400) {
            rejectPromise(new VdiPocError("kasm_https_failed"));
            return;
          }
          resolvePromise(
            Math.max(0, Math.round(performance.now() - startedAt))
          );
        });
      }
    );
    request.once("timeout", () => request.destroy());
    request.once("error", () =>
      rejectPromise(new VdiPocError("kasm_https_failed"))
    );
    request.end();
  });
}

async function readState() {
  const state = await readOptionalState();
  if (!state) throw new VdiPocError("vdi_state_missing");
  return state;
}

async function readOptionalState() {
  let value;
  try {
    value = JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new VdiPocError("vdi_state_invalid");
  }
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !==
      "appImage,appImageSha256,baseImage,port,scope,startedAt" ||
    value.scope !== "public-vdi-experience-poc" ||
    typeof value.appImage !== "string" ||
    !/^[A-Za-z0-9._-]+\.AppImage$/u.test(value.appImage) ||
    typeof value.appImageSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.appImageSha256) ||
    value.baseImage !== kasmBaseImage ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1024 ||
    value.port > 65_535 ||
    typeof value.startedAt !== "string" ||
    !isCanonicalIsoTimestamp(value.startedAt)
  ) {
    throw new VdiPocError("vdi_state_invalid");
  }
  return value;
}

async function writeJsonAtomically(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await rm(temporaryPath, { force: true });
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, path);
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function sha256FileHandle(handle) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

function assertSupportedHost() {
  if (platform() !== "linux" || arch() !== "x64") {
    throw new VdiPocError("unsupported_vdi_host");
  }
}

function percentile95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

function requireCheck(condition, code) {
  if (!condition) throw new VdiPocError(code);
}

function normalizeError(error, fallbackCode) {
  return error instanceof VdiPocError ? error : new VdiPocError(fallbackCode);
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) =>
    setTimeout(resolvePromise, milliseconds)
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeLinuxAbsolutePath(value) {
  if (typeof value !== "string" || !posix.isAbsolute(value)) {
    return null;
  }
  const normalized = posix.normalize(value);
  return normalized === "/" ? normalized : normalized.replace(/\/+$/u, "");
}

function isCanonicalIsoTimestamp(value) {
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
}

function usage() {
  return `Usage:
  pnpm vdi:poc -- preflight [--appimage apps/desktop/dist/<file>.AppImage]
  pnpm vdi:poc -- up [--port 6901] [--appimage apps/desktop/dist/<file>.AppImage]
  pnpm vdi:poc -- verify
  pnpm vdi:poc -- record
  pnpm vdi:poc -- status
  pnpm vdi:poc -- down

Run only on the isolated Linux x86-64 Phase 1 VM. The stack is a privileged
KasmVNC experience fixture and is not a production security boundary.
`;
}

function isMainModule() {
  return (
    process.argv[1] != null &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}

class VdiPocError extends Error {
  constructor(code) {
    super(code);
    this.name = "VdiPocError";
    this.code = code;
  }
}

// Start only after every lexical dependency above has initialized. Starting at
// the top of this ESM can turn an early validation error into a TDZ
// ReferenceError and erase its fixed fail-closed diagnostic code.
if (isMainModule()) {
  main(process.argv.slice(2)).catch((error) => {
    const code = error instanceof VdiPocError ? error.code : "vdi_poc_failed";
    process.stderr.write(`${code}: VDI PoC command failed\n`);
    process.exitCode = 1;
  });
}
