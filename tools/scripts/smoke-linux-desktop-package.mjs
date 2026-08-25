#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const defaultDistDirectory = join(workspaceRoot, "apps", "desktop", "dist");
const defaultOutputDirectory = join(
  workspaceRoot,
  ".tmp",
  "linux-desktop-package-smoke"
);
const startupPollIntervalMs = 250;
const healthRequestTimeoutMs = 3_000;
const extractionTimeoutMs = 60_000;
const defaultStartupTimeoutMs = 60_000;
const shutdownTimeoutMs = 5_000;
const unsafeStartupTimeoutMs = 15_000;
const maximumLogBytes = 8 * 1024 * 1024;
const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

const limitations = [
  "This unsigned AppImage smoke is not a release-signing or auto-update verification.",
  "It does not provision or validate KasmVNC, noVNC, a VM, KubeVirt, nested Docker, or tenant isolation.",
  "It validates Local packaged startup only; it is not an Enterprise Sandbox production-security boundary."
];

export async function findSingleAppImage(distDirectory = defaultDistDirectory) {
  const entries = await readdir(distDirectory, { withFileTypes: true });
  const matches = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".AppImage"))
    .map((entry) => join(distDirectory, entry.name))
    .sort();

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Linux AppImage in ${distDirectory}, found ${matches.length}.`
    );
  }

  return matches[0];
}

export function resolveSmokeOutputDirectory(value = defaultOutputDirectory) {
  const allowedRoot = join(workspaceRoot, ".tmp");
  const outputDirectory = resolve(value);
  const relativePath = relative(allowedRoot, outputDirectory);
  if (
    !relativePath ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath)
  ) {
    throw new Error(
      "Linux desktop package smoke evidence must stay under the workspace .tmp directory."
    );
  }
  return outputDirectory;
}

export async function validateExtractedLinuxPackage(packageRoot) {
  const resourcesDirectory = join(packageRoot, "resources");
  const paths = {
    appRun: join(packageRoot, "AppRun"),
    applicationAsar: join(resourcesDirectory, "app.asar"),
    browserMcpEntry: join(
      resourcesDirectory,
      "bin",
      "browser-mcp",
      "node_modules",
      "chrome-devtools-mcp",
      "build",
      "src",
      "bin",
      "chrome-devtools-mcp.js"
    ),
    claudeSidecarEntry: join(
      resourcesDirectory,
      "bin",
      "claude-sdk-sidecar",
      "src",
      "main.ts"
    ),
    tuttiCli: join(resourcesDirectory, "bin", "tutti"),
    tuttid: join(resourcesDirectory, "bin", "tuttid")
  };

  await assertElfExecutable(paths.appRun, "extracted AppRun");
  await assertElfExecutable(paths.tuttid, "bundled tuttid");
  await assertElfExecutable(paths.tuttiCli, "bundled tutti CLI");
  await assertNonEmptyFile(paths.applicationAsar, "application ASAR");
  await assertNonEmptyFile(paths.browserMcpEntry, "Browser MCP entry");
  await assertNonEmptyFile(
    paths.claudeSidecarEntry,
    "Claude SDK sidecar entry"
  );

  return paths;
}

export function parseListenerInfo(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("Daemon listener info is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
    throw new Error("Daemon listener info has an unsupported version.");
  }
  if (typeof parsed.addr !== "string" || parsed.addr.trim() === "") {
    throw new Error("Daemon listener info is missing its address.");
  }
  if (
    !parsed.auth ||
    typeof parsed.auth !== "object" ||
    parsed.auth.scheme !== "bearer" ||
    typeof parsed.auth.token !== "string" ||
    parsed.auth.token.trim() === ""
  ) {
    throw new Error("Daemon listener info is missing bearer authentication.");
  }
  const accessToken = parsed.auth.token;
  if (
    accessToken !== accessToken.trim() ||
    accessToken.length > 4096 ||
    containsC0Control(accessToken)
  ) {
    throw new Error(
      "Daemon listener info contains invalid bearer authentication."
    );
  }

  let baseUrl;
  try {
    baseUrl = new URL(`http://${parsed.addr.trim()}`);
  } catch {
    throw new Error("Daemon listener info contains an invalid address.");
  }

  const normalizedHostname = baseUrl.hostname.replace(/^\[|\]$/gu, "");
  if (
    (normalizedHostname !== "127.0.0.1" && normalizedHostname !== "::1") ||
    baseUrl.port === "" ||
    baseUrl.username !== "" ||
    baseUrl.password !== "" ||
    baseUrl.pathname !== "/" ||
    baseUrl.search !== "" ||
    baseUrl.hash !== ""
  ) {
    throw new Error("Daemon listener info must identify a loopback TCP port.");
  }

  return {
    accessToken,
    baseUrl: baseUrl.origin
  };
}

function containsC0Control(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      return true;
    }
  }
  return false;
}

export function sanitizeSmokeLog(content, secretValues = []) {
  let sanitized = content;
  for (const value of secretValues) {
    if (typeof value === "string" && value !== "") {
      sanitized = sanitized.replaceAll(value, "[redacted]");
    }
  }

  return sanitized
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(/("token"\s*:\s*")[^"]+("?)/giu, "$1[redacted]$2");
}

export async function runLinuxDesktopPackageSmoke(options = {}) {
  const outputDirectory = resolveSmokeOutputDirectory(options.outputDirectory);
  const startupTimeoutMs = resolvePositiveInteger(
    options.startupTimeoutMs ??
      process.env.TUTTI_LINUX_PACKAGE_SMOKE_TIMEOUT_MS,
    defaultStartupTimeoutMs
  );
  const log = createBoundedLog(maximumLogBytes);
  const secretValues = [];
  let runtimeDirectory;
  let desktopProcess;
  let failure;
  let artifactPath = "";
  let artifactSha256 = "";
  let summary = {
    schemaVersion: 1,
    status: "failed",
    artifact: null,
    sha256: null,
    checks: {
      appImageElf: false,
      bundledResources: false,
      daemonHealth: false,
      rendererProcess: false,
      unsafeCommandLineRejected: false
    },
    limitations
  };

  try {
    if (process.platform !== "linux") {
      throw new Error("Linux desktop package smoke must run on Linux.");
    }
    if (!process.env.DISPLAY?.trim()) {
      throw new Error(
        "Linux desktop package smoke requires DISPLAY (run it through xvfb-run in headless environments)."
      );
    }

    await rm(outputDirectory, { recursive: true, force: true });
    await mkdir(outputDirectory, { recursive: true });

    artifactPath = options.artifactPath
      ? resolve(options.artifactPath)
      : await findSingleAppImage(options.distDirectory ?? defaultDistDirectory);
    await assertElfExecutable(artifactPath, "AppImage artifact");
    summary.checks.appImageElf = true;

    artifactSha256 = await sha256File(artifactPath);
    await writeFile(
      `${artifactPath}.sha256`,
      `${artifactSha256}  ${basename(artifactPath)}\n`,
      "utf8"
    );
    summary.artifact = basename(artifactPath);
    summary.sha256 = artifactSha256;
    log.append(`[smoke] artifact=${basename(artifactPath)}\n`);
    log.append(`[smoke] sha256=${artifactSha256}\n`);

    runtimeDirectory = await mkdtemp(
      join(tmpdir(), "tutti-linux-package-smoke-")
    );
    const extractionDirectory = join(runtimeDirectory, "extraction");
    await mkdir(extractionDirectory, { recursive: true });
    await runCommand(artifactPath, ["--appimage-extract"], {
      cwd: extractionDirectory,
      env: selectEnvironment([
        "HOME",
        "LANG",
        "LC_ALL",
        "PATH",
        "TMPDIR",
        "TZ"
      ]),
      log,
      timeoutMs: extractionTimeoutMs
    });

    const packageRoot = join(extractionDirectory, "squashfs-root");
    const packagePaths = await validateExtractedLinuxPackage(packageRoot);
    summary.checks.bundledResources = true;

    const unsafeIsolatedPaths = await prepareIsolatedRuntime(
      join(runtimeDirectory, "unsafe-command-line")
    );
    for (const [argument, expectedSwitch] of [
      ["--remote-debugging-port=0", "remote-debugging-port"],
      ["--tutti-remote-watermark=forged", "tutti-remote-watermark"]
    ]) {
      await assertPackagedUnsafeCommandLineRejected({
        appRunPath: packagePaths.appRun,
        argument,
        expectedSwitch,
        isolatedPaths: unsafeIsolatedPaths,
        log,
        packageRoot
      });
    }
    summary.checks.unsafeCommandLineRejected = true;

    const isolatedPaths = await prepareIsolatedRuntime(
      join(runtimeDirectory, "normal-startup")
    );
    const listenerInfoPath = join(
      isolatedPaths.state,
      "run",
      "tuttid.listener.json"
    );
    desktopProcess = launchExtractedDesktop({
      appRunPath: packagePaths.appRun,
      isolatedPaths,
      log,
      packageRoot
    });

    const startupEvidence = await waitForPackagedStartup({
      desktopProcess,
      listenerInfoPath,
      log,
      onEvidence(evidence) {
        summary.checks.daemonHealth = evidence.daemonHealth;
        summary.checks.rendererProcess = evidence.rendererProcess;
      },
      secretValues,
      timeoutMs: startupTimeoutMs
    });
    summary.checks.daemonHealth = startupEvidence.daemonHealth;
    summary.checks.rendererProcess = startupEvidence.rendererProcess;
    summary.status = "ok";
    log.append("[smoke] packaged Local desktop startup passed\n");
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    log.append(`[smoke] failure=${failure.stack ?? failure.message}\n`);
    summary = {
      ...summary,
      error: sanitizeSmokeLog(failure.message, secretValues)
    };
  } finally {
    if (desktopProcess) {
      try {
        await stopProcessGroup(desktopProcess, log);
      } catch (error) {
        const cleanupError =
          error instanceof Error ? error : new Error(String(error));
        log.append(
          `[smoke] packaged process cleanup failure=${cleanupError.stack ?? cleanupError.message}\n`
        );
        failure ??= cleanupError;
        summary = {
          ...summary,
          status: "failed",
          error: sanitizeSmokeLog(failure.message, secretValues)
        };
      }
    }

    try {
      await mkdir(outputDirectory, { recursive: true });
      await writeFile(
        join(outputDirectory, "smoke.log"),
        sanitizeSmokeLog(log.toString(), secretValues),
        "utf8"
      );
      await writeFile(
        join(outputDirectory, "summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8"
      );
    } finally {
      if (runtimeDirectory) {
        await rm(runtimeDirectory, { recursive: true, force: true });
      }
    }
  }

  if (failure) {
    throw failure;
  }
  return summary;
}

async function assertElfExecutable(path, label) {
  await access(path, constants.X_OK).catch(() => {
    throw new Error(`${label} is missing or is not executable.`);
  });
  const fileStat = await stat(path);
  if (!fileStat.isFile() || fileStat.size < elfMagic.length) {
    throw new Error(`${label} is not a non-empty regular file.`);
  }

  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(elfMagic.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== elfMagic.length || !header.equals(elfMagic)) {
      throw new Error(`${label} is not a Linux ELF binary.`);
    }
  } finally {
    await handle.close();
  }
}

async function assertNonEmptyFile(path, label) {
  const fileStat = await stat(path).catch(() => null);
  if (!fileStat?.isFile() || fileStat.size === 0) {
    throw new Error(`${label} is missing or empty.`);
  }
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function prepareIsolatedRuntime(runtimeDirectory) {
  const paths = {
    cache: join(runtimeDirectory, "xdg-cache"),
    config: join(runtimeDirectory, "xdg-config"),
    data: join(runtimeDirectory, "xdg-data"),
    home: join(runtimeDirectory, "home"),
    runtime: join(runtimeDirectory, "xdg-runtime"),
    state: join(runtimeDirectory, "state"),
    systemTemp: join(runtimeDirectory, "tmp")
  };

  await Promise.all(
    Object.values(paths).map((path) => mkdir(path, { recursive: true }))
  );
  await chmod(paths.runtime, 0o700);
  return paths;
}

function launchExtractedDesktop({
  appRunPath,
  isolatedPaths,
  log,
  packageRoot
}) {
  const environment = createExtractedDesktopEnvironment(isolatedPaths);

  log.append("[smoke] launching extracted AppRun under isolated state\n");
  const child = spawn(appRunPath, ["--disable-gpu"], {
    cwd: packageRoot,
    detached: true,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout?.on("data", (chunk) => log.append(chunk, "[desktop stdout] "));
  child.stderr?.on("data", (chunk) => log.append(chunk, "[desktop stderr] "));
  child.on("error", (error) => {
    log.append(`[desktop spawn error] ${error.stack ?? error.message}\n`);
  });
  return child;
}

async function assertPackagedUnsafeCommandLineRejected({
  appRunPath,
  argument,
  expectedSwitch,
  isolatedPaths,
  log,
  packageRoot
}) {
  const environment = createExtractedDesktopEnvironment(isolatedPaths);
  let output = "";
  log.append(
    `[smoke] verifying packaged desktop rejects unsafe switch ${expectedSwitch}\n`
  );
  const child = spawn(appRunPath, ["--disable-gpu", argument], {
    cwd: packageRoot,
    detached: true,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const capture = (chunk, prefix) => {
    const text = Buffer.isBuffer(chunk)
      ? chunk.toString("utf8")
      : String(chunk);
    output = `${output}${text}`.slice(-32 * 1024);
    log.append(chunk, prefix);
  };
  child.stdout?.on("data", (chunk) =>
    capture(chunk, "[unsafe desktop stdout] ")
  );
  child.stderr?.on("data", (chunk) =>
    capture(chunk, "[unsafe desktop stderr] ")
  );

  let outcome;
  try {
    outcome = await waitForChildOutcome(child, unsafeStartupTimeoutMs);
  } finally {
    if (isChildAlive(child)) {
      await stopProcessGroup(child, log);
    }
  }
  if (!outcome) {
    throw new Error(
      "Packaged desktop did not reject the unsafe Electron switch before startup."
    );
  }
  if (
    outcome.code !== 1 ||
    outcome.signal !== null ||
    !output.includes(`unsafe Electron switch ${expectedSwitch}`)
  ) {
    throw new Error(
      `Packaged desktop unsafe-switch rejection was not fail-closed (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`
    );
  }
  log.append("[smoke] packaged unsafe Electron switch rejection passed\n");
}

function createExtractedDesktopEnvironment(isolatedPaths) {
  const environment = selectEnvironment([
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "LANG",
    "LC_ALL",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TZ",
    "USER",
    "XAUTHORITY"
  ]);
  Object.assign(environment, {
    HOME: isolatedPaths.home,
    TMPDIR: isolatedPaths.systemTemp,
    TUTTI_ANALYTICS_DISABLED: "true",
    TUTTI_DESKTOP_LOG_OUTPUT: "tee",
    TUTTI_ENV: "production",
    TUTTI_STATE_DIR: isolatedPaths.state,
    TUTTID_ADDR: "127.0.0.1:0",
    TUTTID_LOG_OUTPUT: "tee",
    XDG_CACHE_HOME: isolatedPaths.cache,
    XDG_CONFIG_HOME: isolatedPaths.config,
    XDG_DATA_HOME: isolatedPaths.data,
    XDG_RUNTIME_DIR: isolatedPaths.runtime,
    XDG_STATE_HOME: isolatedPaths.state
  });
  return environment;
}

async function waitForPackagedStartup({
  desktopProcess,
  listenerInfoPath,
  log,
  onEvidence,
  secretValues,
  timeoutMs
}) {
  const deadline = Date.now() + timeoutMs;
  let daemonHealth = false;
  let rendererProcess = false;
  let lastError;

  while (Date.now() < deadline) {
    if (!isChildAlive(desktopProcess)) {
      throw new Error(
        `Packaged desktop exited before startup completed${formatLastError(lastError)}.`
      );
    }

    if (!daemonHealth) {
      try {
        const listener = parseListenerInfo(
          await readFile(listenerInfoPath, "utf8")
        );
        if (!secretValues.includes(listener.accessToken)) {
          secretValues.push(listener.accessToken);
        }
        await requestDaemonHealth(listener);
        daemonHealth = true;
        onEvidence?.({ daemonHealth, rendererProcess });
        log.append("[smoke] authenticated bundled tuttid health passed\n");
      } catch (error) {
        lastError = error;
      }
    }

    if (!rendererProcess && desktopProcess.pid) {
      try {
        const commands = await descendantProcessCommands(desktopProcess.pid);
        rendererProcess = commands.some((command) =>
          /(?:^|\s)--type=renderer(?:\s|$)/u.test(command)
        );
        if (rendererProcess) {
          onEvidence?.({ daemonHealth, rendererProcess });
          log.append("[smoke] Electron renderer process observed\n");
        }
      } catch (error) {
        lastError = error;
      }
    }

    if (daemonHealth && rendererProcess) {
      await sleep(1_000);
      if (!isChildAlive(desktopProcess)) {
        throw new Error(
          "Packaged desktop exited during startup stabilization."
        );
      }
      return { daemonHealth, rendererProcess };
    }

    await sleep(startupPollIntervalMs);
  }

  throw new Error(
    `Timed out waiting for packaged desktop startup (daemonHealth=${daemonHealth}, rendererProcess=${rendererProcess})${formatLastError(lastError)}.`
  );
}

async function requestDaemonHealth(listener) {
  const response = await fetch(new URL("/v1/health", listener.baseUrl), {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${listener.accessToken}`
    },
    redirect: "error",
    signal: AbortSignal.timeout(healthRequestTimeoutMs)
  });
  if (!response.ok) {
    throw new Error(`Daemon health request returned HTTP ${response.status}.`);
  }

  const body = await response.json();
  if (body?.service !== "tuttid" || body?.status !== "ok") {
    throw new Error("Daemon health response did not report tuttid as healthy.");
  }
}

function descendantProcessCommands(rootPid) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      "ps",
      ["-eo", "pid=,ppid=,args="],
      { maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(
            new Error(
              `Unable to inspect packaged process tree: ${(stderr || error.message).trim()}`
            )
          );
          return;
        }

        const processes = stdout
          .split("\n")
          .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/u))
          .filter(Boolean)
          .map((match) => ({
            args: match[3],
            parentPid: Number.parseInt(match[2], 10),
            pid: Number.parseInt(match[1], 10)
          }));
        const descendants = new Set([rootPid]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const processInfo of processes) {
            if (
              descendants.has(processInfo.parentPid) &&
              !descendants.has(processInfo.pid)
            ) {
              descendants.add(processInfo.pid);
              changed = true;
            }
          }
        }

        resolvePromise(
          processes
            .filter(
              (processInfo) =>
                processInfo.pid !== rootPid && descendants.has(processInfo.pid)
            )
            .map((processInfo) => processInfo.args)
        );
      }
    );
  });
}

function runCommand(command, args, { cwd, env, log, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    log.append(`[smoke] command=${basename(command)} ${args.join(" ")}\n`);
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout?.on("data", (chunk) => log.append(chunk, "[extract stdout] "));
    child.stderr?.on("data", (chunk) => log.append(chunk, "[extract stderr] "));

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectPromise(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (timedOut) {
        rejectPromise(
          new Error(
            `Command ${basename(command)} timed out after ${timeoutMs}ms.`
          )
        );
        return;
      }
      if (code !== 0) {
        rejectPromise(
          new Error(
            `Command ${basename(command)} failed with code ${String(code)} and signal ${String(signal)}.`
          )
        );
        return;
      }
      resolvePromise();
    });
  });
}

async function stopProcessGroup(child, log) {
  if (!isChildAlive(child) || !child.pid) {
    return;
  }

  log.append("[smoke] stopping packaged desktop process group\n");
  signalProcessGroup(child.pid, "SIGTERM");
  await Promise.race([onceChildExit(child), sleep(shutdownTimeoutMs)]);
  if (isChildAlive(child)) {
    log.append("[smoke] packaged desktop did not stop; sending SIGKILL\n");
    signalProcessGroup(child.pid, "SIGKILL");
    await Promise.race([onceChildExit(child), sleep(1_000)]);
  }
}

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") {
      throw error;
    }
  }
}

function onceChildExit(child) {
  if (!isChildAlive(child)) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => {
    child.once("exit", () => resolvePromise());
  });
}

function waitForChildOutcome(child, timeoutMs) {
  if (!isChildAlive(child)) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
      cleanup();
      resolvePromise(null);
    }, timeoutMs);
    const onError = (error) => {
      cleanup();
      rejectPromise(error);
    };
    const onExit = (code, signal) => {
      cleanup();
      resolvePromise({ code, signal });
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function isChildAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function selectEnvironment(names) {
  return Object.fromEntries(
    names
      .map((name) => [name, process.env[name]])
      .filter((entry) => typeof entry[1] === "string" && entry[1] !== "")
  );
}

function resolvePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("Linux package smoke timeout must be a positive integer.");
  }
  return parsed;
}

function createBoundedLog(maximumBytes) {
  const chunks = [];
  let byteLength = 0;
  let truncated = false;

  return {
    append(value, prefix = "") {
      if (truncated) {
        return;
      }
      const content = `${prefix}${Buffer.isBuffer(value) ? value.toString("utf8") : String(value)}`;
      const contentBytes = Buffer.byteLength(content);
      const availableBytes = maximumBytes - byteLength;
      if (contentBytes <= availableBytes) {
        chunks.push(content);
        byteLength += contentBytes;
        return;
      }

      if (availableBytes > 0) {
        chunks.push(
          Buffer.from(content).subarray(0, availableBytes).toString()
        );
      }
      chunks.push("\n[smoke] log truncated\n");
      truncated = true;
    },
    toString() {
      return chunks.join("");
    }
  };
}

function formatLastError(error) {
  if (!error) {
    return "";
  }
  return `; last observation: ${error instanceof Error ? error.message : String(error)}`;
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runLinuxDesktopPackageSmoke()
    .then((summary) => {
      process.stdout.write(
        `Linux desktop package smoke passed: ${summary.artifact} (${summary.sha256})\n`
      );
      process.stdout.write(
        `Evidence: ${join(defaultOutputDirectory, "summary.json")}\n`
      );
    })
    .catch((error) => {
      process.stderr.write(
        `Linux desktop package smoke failed: ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.stderr.write(
        `Evidence: ${join(defaultOutputDirectory, "smoke.log")}\n`
      );
      process.exitCode = 1;
    });
}
