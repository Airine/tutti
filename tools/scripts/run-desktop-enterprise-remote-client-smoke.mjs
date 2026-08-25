#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { enterpriseRemoteClientSmokeEvidenceSchemaVersion } from "./enterprise-remote-client-smoke-evidence-contract.mjs";

export { enterpriseRemoteClientSmokeEvidenceSchemaVersion } from "./enterprise-remote-client-smoke-evidence-contract.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const desktopDirectory = resolve(workspaceRoot, "apps", "desktop");
const outputRoot = resolve(
  workspaceRoot,
  ".tmp",
  "enterprise-remote-client-smoke",
);
const appDirectory = resolve(outputRoot, "app");
const runtimeRoot = resolve(outputRoot, "runtime");
const evidenceDirectory = resolve(outputRoot, "evidence");
const evidencePath = resolve(evidenceDirectory, "summary.json");
const logPath = resolve(evidenceDirectory, "run.log");
const runnerFailurePath = resolve(evidenceDirectory, "runner-failure.json");
const maximumLogBytes = 4 * 1024 * 1024;
const defaultTimeoutMs = 60_000;
const defaultBuildTimeoutMs = 180_000;
const minimumRunTimeoutMs = 15_000;
const secretPattern =
  /enterprise-smoke-(?:access|refresh|cookie)-[A-Za-z0-9-]+/gu;

export const enterpriseRemoteClientSmokeCheckNames = Object.freeze([
  "allowedGatewayRequest",
  "assignmentSessionCookie",
  "authoritativeApiUnauthorizedClosedWebSockets",
  "authoritativeApiUnauthorizedDestroyedRemoteWindows",
  "automaticFreshTicketWssReconnect",
  "backendConfigCredentialFree",
  "bootstrapBeforeRuntimeStart",
  "builtRendererLoaded",
  "clipboardMenuDisabled",
  "crashReporterDisabled",
  "encryptedCredentialPersistence",
  "freshTicketWssReconnect",
  "gatewayRouteMethodDenial",
  "hostPermissionDenial",
  "interactivePreviewWindow",
  "localRuntimeAbsent",
  "logoutRevokedAndDeletedCredential",
  "mergeRequestMutationBoundary",
  "oidcPkceCallback",
  "remotePartitionCookieCleared",
  "previewPartitionCookieCleared",
  "previewTicketUrlMainOnly",
  "realTlsCookieDelivery",
  "remoteRuntimeInvalidated",
  "sandboxedRemoteWindow",
  "sandboxedRemotePreviewWindow",
  "ticketReceiptEnvelope",
  "ticketedTerminalWssFrames",
  "ticketedWssHandshake",
]);
export const enterpriseRemoteClientSmokeLimitationIds = Object.freeze([
  "no-real-enterprise-services",
  "loopback-network-is-not-production-network",
  "no-production-event-stream-or-runner",
  "synthetic-oidc-callback",
  "fixture-credential-and-updater-peers",
  "unpackaged-launcher-switch-normalized",
  "no-package-or-private-runtime-services",
  "single-platform-is-not-cross-platform-hardening",
  "windows-process-tree-cleanup-not-ci-verified",
  "no-intentional-process-crash",
]);

export function resolveEnterpriseRemoteClientSmokeOutputPath(
  value = outputRoot,
) {
  const candidate = resolve(value);
  const allowedRoot = resolve(workspaceRoot, ".tmp");
  const child = relative(allowedRoot, candidate);
  if (!child || child.startsWith("..") || isAbsolute(child)) {
    throw new Error(
      "Enterprise Remote client smoke output must stay under the workspace .tmp directory.",
    );
  }
  return candidate;
}

export function resolveDesktopElectronPath(options = {}) {
  const desktopRoot = resolve(options.desktopRoot ?? desktopDirectory);
  const requireFromDesktop = (options.createRequireImpl ?? createRequire)(
    resolve(desktopRoot, "package.json"),
  );
  const electronPath = requireFromDesktop("electron");
  if (typeof electronPath !== "string" || !isAbsolute(electronPath)) {
    throw new Error(
      "Enterprise Remote client smoke could not resolve the desktop Electron executable.",
    );
  }
  return electronPath;
}

export function sanitizeEnterpriseRemoteClientSmokeLog(value) {
  return String(value).replace(secretPattern, "[redacted]");
}

export function validateEnterpriseRemoteClientSmokeSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Enterprise Remote client smoke summary is invalid.");
  }
  if (
    value.scope !== "public-client-composition-fixture" ||
    value.status !== "ok" ||
    value.schemaVersion !== enterpriseRemoteClientSmokeEvidenceSchemaVersion
  ) {
    throw new Error("Enterprise Remote client smoke did not complete.");
  }
  const topLevelNames = Object.keys(value).sort();
  const expectedTopLevelNames = [
    "checks",
    "limitationIds",
    "limitations",
    "schemaVersion",
    "scope",
    "status",
  ];
  if (
    topLevelNames.length !== expectedTopLevelNames.length ||
    expectedTopLevelNames.some((name, index) => topLevelNames[index] !== name)
  ) {
    throw new Error("Enterprise Remote client smoke summary is invalid.");
  }
  if (
    !value.checks ||
    typeof value.checks !== "object" ||
    Array.isArray(value.checks) ||
    Object.keys(value.checks).length !==
      enterpriseRemoteClientSmokeCheckNames.length ||
    enterpriseRemoteClientSmokeCheckNames.some(
      (name) => value.checks[name] !== true,
    )
  ) {
    throw new Error("Enterprise Remote client smoke checks are incomplete.");
  }
  if (
    !Array.isArray(value.limitationIds) ||
    value.limitationIds.length !==
      enterpriseRemoteClientSmokeLimitationIds.length ||
    enterpriseRemoteClientSmokeLimitationIds.some(
      (id, index) => value.limitationIds[index] !== id,
    ) ||
    !Array.isArray(value.limitations) ||
    value.limitations.length !==
      enterpriseRemoteClientSmokeLimitationIds.length ||
    value.limitations.some(
      (limitation) => typeof limitation !== "string" || !limitation.trim(),
    )
  ) {
    throw new Error(
      "Enterprise Remote client smoke limitations are incomplete.",
    );
  }
  const serialized = JSON.stringify(value);
  if (secretPattern.test(serialized)) {
    secretPattern.lastIndex = 0;
    throw new Error(
      "Enterprise Remote client smoke summary contains a secret.",
    );
  }
  secretPattern.lastIndex = 0;
  return value;
}

export async function runEnterpriseRemoteClientSmoke(options = {}) {
  const selectedOutputRoot = resolveEnterpriseRemoteClientSmokeOutputPath(
    options.outputRoot ?? outputRoot,
  );
  if (selectedOutputRoot !== outputRoot) {
    throw new Error(
      "Enterprise Remote client smoke currently requires its isolated default build directory.",
    );
  }
  const timeoutMs = resolvePositiveInteger(
    options.timeoutMs ??
      process.env.TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_TIMEOUT_MS,
    defaultTimeoutMs,
  );
  const buildTimeoutMs = resolvePositiveInteger(
    options.buildTimeoutMs ??
      process.env.TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_BUILD_TIMEOUT_MS,
    Math.max(defaultBuildTimeoutMs, timeoutMs),
  );
  if (timeoutMs < minimumRunTimeoutMs) {
    throw new Error(
      `Enterprise Remote client smoke timeout must be at least ${minimumRunTimeoutMs}ms.`,
    );
  }

  await rm(outputRoot, { force: true, recursive: true });
  await mkdir(evidenceDirectory, { recursive: true });
  let stage = "build";
  try {
    await runCommand(
      resolvePnpmExecutable(),
      ["exec", "electron-vite", "build"],
      {
        cwd: desktopDirectory,
        env: {
          ...selectEnvironment([
            "HOME",
            "LANG",
            "LC_ALL",
            "PATH",
            "TMPDIR",
            "TZ",
          ]),
          TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT_SMOKE: "1",
        },
        timeoutMs: buildTimeoutMs,
      },
    );
    await writeFile(
      resolve(appDirectory, "package.json"),
      `${JSON.stringify(
        {
          main: "out-enterprise/main/index.js",
          name: "tutti-enterprise-remote-client-smoke",
          private: true,
          type: "module",
          version: "0.0.0",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const isolatedEnvironment = {
      ...selectEnvironment([
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "LANG",
        "LC_ALL",
        "PATH",
        "TMPDIR",
        "TZ",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
      ]),
      HOME: resolve(runtimeRoot, "home"),
      TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_EVIDENCE: evidencePath,
      TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_MAIN_TIMEOUT_MS: String(
        Math.max(5_000, timeoutMs - 10_000),
      ),
      TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_ROOT: runtimeRoot,
      TUTTI_ENV: "production",
      TUTTI_LOG_DIR: resolve(runtimeRoot, "state", "logs"),
      TUTTI_STATE_DIR: resolve(runtimeRoot, "state"),
      XDG_CACHE_HOME: resolve(runtimeRoot, "xdg-cache"),
      XDG_CONFIG_HOME: resolve(runtimeRoot, "xdg-config"),
      XDG_DATA_HOME: resolve(runtimeRoot, "xdg-data"),
    };
    for (const directory of [
      isolatedEnvironment.HOME,
      isolatedEnvironment.TUTTI_LOG_DIR,
      isolatedEnvironment.TUTTI_STATE_DIR,
      isolatedEnvironment.XDG_CACHE_HOME,
      isolatedEnvironment.XDG_CONFIG_HOME,
      isolatedEnvironment.XDG_DATA_HOME,
    ]) {
      await mkdir(directory, { recursive: true });
    }

    stage = "electron";
    const electronPath = options.electronPath ?? resolveDesktopElectronPath();
    const execution = await runCommand(electronPath, [appDirectory], {
      cwd: appDirectory,
      env: isolatedEnvironment,
      timeoutMs,
    });
    const combinedLog = `${execution.stdout}${execution.stderr}`;
    const sanitizedLog = sanitizeEnterpriseRemoteClientSmokeLog(combinedLog);
    await writeFile(logPath, sanitizedLog, "utf8");
    if (combinedLog !== sanitizedLog) {
      throw new Error(
        "Enterprise Remote client smoke emitted a secret into its process log.",
      );
    }

    stage = "evidence";
    const summary = validateEnterpriseRemoteClientSmokeSummary(
      JSON.parse(await readFile(evidencePath, "utf8")),
    );
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return summary;
  } catch (error) {
    await persistRunnerFailureEvidence(error, stage);
    throw new Error(
      sanitizeEnterpriseRemoteClientSmokeLog(errorMessage(error)),
    );
  }
}

async function runCommand(command, args, options) {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let capturedBytes = 0;
    let timer;
    const removeSignalHandlers = () => {
      process.removeListener("SIGINT", handleSigint);
      process.removeListener("SIGTERM", handleSigterm);
    };
    const append = (current, chunk) => {
      capturedBytes += Buffer.byteLength(chunk);
      if (capturedBytes > maximumLogBytes) {
        throw new Error(
          "Enterprise Remote client smoke log exceeded its limit.",
        );
      }
      return current + chunk.toString("utf8");
    };
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      removeSignalHandlers();
      const commandError =
        error instanceof EnterpriseRemoteClientSmokeCommandError
          ? error
          : new EnterpriseRemoteClientSmokeCommandError(
              errorMessage(error),
              `${stdout}${stderr}`,
            );
      void terminateProcessTree(child).then(
        () => rejectCommand(commandError),
        (cleanupError) =>
          rejectCommand(
            new EnterpriseRemoteClientSmokeCommandError(
              `${commandError.message}\nEnterprise Remote client smoke process cleanup failed: ${errorMessage(cleanupError)}`,
              commandError.capturedOutput,
            ),
          ),
      );
    };
    const handleSigint = () => {
      fail(new Error("Enterprise Remote client smoke interrupted by SIGINT."));
    };
    const handleSigterm = () => {
      fail(new Error("Enterprise Remote client smoke interrupted by SIGTERM."));
    };
    process.once("SIGINT", handleSigint);
    process.once("SIGTERM", handleSigterm);
    child.stdout.on("data", (chunk) => {
      try {
        stdout = append(stdout, chunk);
      } catch (error) {
        fail(error);
      }
    });
    child.stderr.on("data", (chunk) => {
      try {
        stderr = append(stderr, chunk);
      } catch (error) {
        fail(error);
      }
    });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      removeSignalHandlers();
      if (code !== 0) {
        const capturedOutput = `${stdout}${stderr}`;
        const output =
          sanitizeEnterpriseRemoteClientSmokeLog(capturedOutput).slice(-16_000);
        const commandError = new EnterpriseRemoteClientSmokeCommandError(
          `Enterprise Remote client smoke command failed (${code ?? signal ?? "unknown"}).\n${output}`,
          capturedOutput,
        );
        void terminateProcessTree(child, false).then(
          () => rejectCommand(commandError),
          (cleanupError) =>
            rejectCommand(
              new EnterpriseRemoteClientSmokeCommandError(
                `${commandError.message}\nEnterprise Remote client smoke process cleanup failed: ${errorMessage(cleanupError)}`,
                capturedOutput,
              ),
            ),
        );
        return;
      }
      resolveCommand({ stderr, stdout });
    });
    timer = setTimeout(() => {
      fail(new Error("Enterprise Remote client smoke command timed out."));
    }, options.timeoutMs);
  });
}

export function runEnterpriseRemoteClientSmokeCommandForTest(
  command,
  args,
  options,
) {
  return runCommand(command, args, options);
}

class EnterpriseRemoteClientSmokeCommandError extends Error {
  constructor(message, capturedOutput) {
    super(message);
    this.name = "EnterpriseRemoteClientSmokeCommandError";
    this.capturedOutput = capturedOutput;
  }
}

async function terminateProcessTree(child, waitForClose = true) {
  if (!child.pid) {
    return;
  }
  const closePromise = waitForClose
    ? waitForChildProcessClose(child)
    : Promise.resolve();
  if (process.platform === "win32") {
    await runWindowsTaskkill(child.pid);
    await closePromise;
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error?.code === "ESRCH") {
      await closePromise;
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Report the original process-group failure below.
    }
    throw error;
  }
  await closePromise;
}

function waitForChildProcessClose(child) {
  return new Promise((resolveClose, rejectClose) => {
    let settled = false;
    let timer;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.removeListener("close", handleClose);
      if (error) {
        rejectClose(error);
      } else {
        resolveClose();
      }
    };
    const handleClose = () => finish();
    child.once("close", handleClose);
    timer = setTimeout(
      () => finish(new Error("Child process close timed out after cleanup.")),
      5_000,
    );
  });
}

async function runWindowsTaskkill(pid) {
  await new Promise((resolveKill, rejectKill) => {
    const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    let timer;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        rejectKill(error);
      } else {
        resolveKill();
      }
    };
    killer.once("error", finish);
    killer.once("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(new Error(`taskkill failed with exit code ${code ?? "unknown"}.`));
    });
    timer = setTimeout(() => {
      killer.kill();
      finish(new Error("taskkill timed out."));
    }, 5_000);
  });
}

async function persistRunnerFailureEvidence(
  error,
  stage,
  paths = { evidencePath, logPath, runnerFailurePath },
) {
  await rm(paths.evidencePath, { force: true });
  let priorLog = "";
  try {
    priorLog = await readFile(paths.logPath, "utf8");
  } catch {
    // The build or Electron process may have failed before run.log existed.
  }
  const capturedOutput =
    error instanceof EnterpriseRemoteClientSmokeCommandError
      ? error.capturedOutput
      : "";
  const failureLog = sanitizeEnterpriseRemoteClientSmokeLog(
    capturedOutput || priorLog || errorMessage(error),
  );
  await writeFile(paths.logPath, failureLog, "utf8");
  await writeFile(
    paths.runnerFailurePath,
    `${JSON.stringify(
      {
        error: sanitizeEnterpriseRemoteClientSmokeLog(
          errorMessage(error),
        ).slice(0, 4_000),
        schemaVersion: enterpriseRemoteClientSmokeEvidenceSchemaVersion,
        scope: "public-client-composition-fixture",
        stage,
        status: "failed",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

export function persistEnterpriseRemoteClientSmokeRunnerFailureForTest(input) {
  return persistRunnerFailureEvidence(input.error, input.stage, input.paths);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function selectEnvironment(names) {
  const selected = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) {
      selected[name] = value;
    }
  }
  return selected;
}

function resolvePnpmExecutable() {
  return process.platform === "win32" ? "pnpm.cmd" : "pnpm";
}

function resolvePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("Enterprise Remote client smoke timeout is invalid.");
  }
  return parsed;
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  runEnterpriseRemoteClientSmoke().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
