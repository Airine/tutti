import { execFile, spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseListenerInfo } from "./smoke-linux-desktop-package.mjs";

const unsafeStartupTimeoutMs = 15_000;
const processCleanupTimeoutMs = 10_000;
const pollingIntervalMs = 500;
const maximumCapturedOutputBytes = 32 * 1024;

export function parseWindowsProcessSnapshot(value) {
  if (!value.trim()) {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Windows process snapshot is not valid JSON.");
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries
    .filter(
      (entry) =>
        entry &&
        Number.isSafeInteger(Number(entry.ProcessId)) &&
        Number.isSafeInteger(Number(entry.ParentProcessId))
    )
    .map((entry) => ({
      commandLine:
        typeof entry.CommandLine === "string" ? entry.CommandLine : "",
      parentProcessId: Number(entry.ParentProcessId),
      processId: Number(entry.ProcessId)
    }));
}

export function findWindowsProcessDescendants(processes, rootProcessId) {
  const descendants = [];
  const pendingParents = [rootProcessId];
  const seen = new Set([rootProcessId]);
  while (pendingParents.length > 0) {
    const parent = pendingParents.shift();
    for (const process of processes) {
      if (process.parentProcessId !== parent || seen.has(process.processId)) {
        continue;
      }
      seen.add(process.processId);
      descendants.push(process);
      pendingParents.push(process.processId);
    }
  }
  return descendants;
}

export async function assertUnsafeWindowsStartupRejected(input) {
  const isolated = await prepareWindowsRuntime(
    join(
      input.runtimeRoot,
      "unsafe",
      input.expectedSwitch.replaceAll(/[^a-z0-9-]/giu, "-")
    )
  );
  const child = launchWindowsDesktop(
    input.executablePath,
    isolated,
    input.log,
    { args: [input.argument], captureOutputTail: true }
  );
  const result = await waitForChildExit(child, unsafeStartupTimeoutMs).catch(
    async (error) => {
      try {
        await stopWindowsProcessTree(child, input.log);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Unsafe Windows startup timed out and cleanup failed."
        );
      }
      throw error;
    }
  );
  await stopWindowsProcessTree(child, input.log);
  if (result.code !== 1 || result.signal !== null) {
    throw new Error(
      `Unsafe Electron switch ${input.expectedSwitch} did not exit through the policy rejection path.`
    );
  }
  const output = `${result.stdout}${result.stderr}`;
  if (!output.includes(`unsafe Electron switch ${input.expectedSwitch}`)) {
    throw new Error(
      `Unsafe Electron switch ${input.expectedSwitch} did not fail with the expected policy error.`
    );
  }
}

export async function prepareWindowsRuntime(root) {
  const paths = {
    appData: join(root, "appdata"),
    home: join(root, "home"),
    localAppData: join(root, "localappdata"),
    logs: join(root, "state", "logs"),
    state: join(root, "state"),
    temp: join(root, "temp")
  };
  await Promise.all(
    Object.values(paths).map((path) => mkdir(path, { recursive: true }))
  );
  return paths;
}

export function launchWindowsDesktop(
  executablePath,
  isolated,
  log,
  options = {}
) {
  const child = spawn(executablePath, options.args ?? [], {
    cwd: dirname(executablePath),
    env: {
      ...selectEnvironment([
        "COMSPEC",
        "LANG",
        "PATH",
        "PATHEXT",
        "SystemRoot",
        "WINDIR"
      ]),
      APPDATA: isolated.appData,
      HOME: isolated.home,
      LOCALAPPDATA: isolated.localAppData,
      TEMP: isolated.temp,
      TMP: isolated.temp,
      TUTTI_ANALYTICS_DISABLED: "true",
      TUTTI_ENV: "production",
      TUTTI_LOG_DIR: isolated.logs,
      TUTTI_STATE_DIR: isolated.state,
      TUTTID_ADDR: "127.0.0.1:0",
      USERPROFILE: isolated.home
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  child.smokeOutput = options.captureOutputTail
    ? { stderr: "", stdout: "" }
    : undefined;
  child.smokeSpawnError = null;
  child.on("error", (error) => {
    child.smokeSpawnError = error;
    log.append(`[desktop:spawn-error] ${error.message}\n`);
  });
  child.stdout.on("data", (chunk) => {
    if (child.smokeOutput) {
      child.smokeOutput.stdout = appendWindowsSmokeOutputTail(
        child.smokeOutput.stdout,
        chunk
      );
    }
    log.append(chunk, "[desktop:stdout] ");
  });
  child.stderr.on("data", (chunk) => {
    if (child.smokeOutput) {
      child.smokeOutput.stderr = appendWindowsSmokeOutputTail(
        child.smokeOutput.stderr,
        chunk
      );
    }
    log.append(chunk, "[desktop:stderr] ");
  });
  return child;
}

export function appendWindowsSmokeOutputTail(current, chunk) {
  const output = Buffer.from(`${current}${chunk.toString("utf8")}`, "utf8");
  if (output.byteLength <= maximumCapturedOutputBytes) {
    return output.toString("utf8");
  }
  return output
    .subarray(output.byteLength - maximumCapturedOutputBytes)
    .toString("utf8");
}

export async function waitForWindowsPackagedStartup(input) {
  const deadline = Date.now() + input.timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    assertWindowsDesktopProcessRunning(input.desktopProcess);
    try {
      const listener = parseListenerInfo(
        await readFile(input.listenerInfoPath, "utf8")
      );
      if (!input.secretValues.includes(listener.accessToken)) {
        input.secretValues.push(listener.accessToken);
      }
      const daemonHealth = await requestDaemonHealth(listener);
      const processes = await readWindowsProcessSnapshot();
      const descendants = findWindowsProcessDescendants(
        processes,
        input.desktopProcess.pid
      );
      const rendererProcess = descendants.some((process) =>
        /(?:^|\s)--type=renderer(?:\s|$)/u.test(process.commandLine)
      );
      if (daemonHealth && rendererProcess) {
        await sleep(1_000);
        assertWindowsDesktopProcessRunning(input.desktopProcess);
        const stableListener = parseListenerInfo(
          await readFile(input.listenerInfoPath, "utf8")
        );
        if (!input.secretValues.includes(stableListener.accessToken)) {
          input.secretValues.push(stableListener.accessToken);
        }
        await requestDaemonHealth(stableListener);
        const stableRenderer = findWindowsProcessDescendants(
          await readWindowsProcessSnapshot(),
          input.desktopProcess.pid
        ).some((process) =>
          /(?:^|\s)--type=renderer(?:\s|$)/u.test(process.commandLine)
        );
        if (!stableRenderer) {
          throw new Error(
            "Packaged Windows renderer disappeared during startup stabilization."
          );
        }
        return { daemonHealth: true, rendererProcess: true };
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(pollingIntervalMs);
  }
  throw new Error(
    `Packaged Windows desktop startup timed out${lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : "."}`
  );
}

function assertWindowsDesktopProcessRunning(child) {
  if (child.smokeSpawnError) {
    throw child.smokeSpawnError;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(
      `Packaged Windows desktop exited before startup completed (code=${child.exitCode}, signal=${child.signalCode}).`
    );
  }
}

export async function readAuthenticodeStatus(path) {
  const script =
    "$status = (Get-AuthenticodeSignature -LiteralPath $env:TUTTI_SMOKE_WINDOWS_ARTIFACT).Status.ToString(); [Console]::Out.Write($status)";
  const result = await execFileBounded(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, TUTTI_SMOKE_WINDOWS_ARTIFACT: path },
      timeoutMs: 10_000
    }
  );
  return result.stdout.trim();
}

export async function probeWindowsPackagedRuntimes(paths, runtimeRoot, log) {
  const isolated = await prepareWindowsRuntime(join(runtimeRoot, "probes"));
  const probeEnvironment = {
    ...selectEnvironment([
      "COMSPEC",
      "PATH",
      "PATHEXT",
      "SystemRoot",
      "WINDIR"
    ]),
    APPDATA: isolated.appData,
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
    CI: "true",
    HOME: isolated.home,
    LOCALAPPDATA: isolated.localAppData,
    TEMP: isolated.temp,
    TMP: isolated.temp,
    TUTTI_ANALYTICS_DISABLED: "true",
    TUTTI_ENV: "production",
    TUTTI_STATE_DIR: isolated.state,
    USERPROFILE: isolated.home
  };
  const probes = [
    {
      args: ["--help"],
      command: paths.tuttiCli,
      label: "tutti CLI",
      pattern: /Usage:/u
    },
    {
      args: ["--version"],
      command: paths.claudeExecutable,
      label: "Claude native runtime",
      pattern: /\S/u
    },
    {
      args: [paths.browserMcpEntry, "--help"],
      command: process.execPath,
      label: "Browser MCP",
      pattern: /\S/u
    },
    createClaudeSidecarSourceProbe(paths.claudeSidecarEntry)
  ];
  for (const probe of probes) {
    const result = await runWindowsPackagedRuntimeProbe({
      args: probe.args,
      command: probe.command,
      env: probeEnvironment,
      label: probe.label,
      log,
      timeoutMs: 15_000
    });
    const output = `${result.stdout}${result.stderr}`;
    if (!probe.pattern.test(output)) {
      throw new Error(
        `${probe.label} packaged runtime probe returned no evidence.`
      );
    }
  }
}

export function createClaudeSidecarSourceProbe(entryPath) {
  const marker = "tutti-claude-sidecar-import-ok";
  return {
    args: [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(pathToFileURL(entryPath).href)}); process.stdout.write(${JSON.stringify(marker)});`
    ],
    command: process.execPath,
    label: "Claude SDK sidecar source",
    pattern: new RegExp(marker, "u")
  };
}

export async function runWindowsPackagedRuntimeProbe(input, dependencies = {}) {
  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const stopProcessTree =
    dependencies.stopProcessTree ?? stopWindowsProcessTree;
  const child = spawnProcess(input.command, input.args, {
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  child.smokeOutput = { stderr: "", stdout: "" };
  child.smokeSpawnError = null;
  child.on("error", (error) => {
    child.smokeSpawnError = error;
    input.log.append(`[probe:${input.label}:spawn-error] ${error.message}\n`);
  });
  child.stdout?.on("data", (chunk) => {
    child.smokeOutput.stdout = appendWindowsSmokeOutputTail(
      child.smokeOutput.stdout,
      chunk
    );
    input.log.append(chunk, `[probe:${input.label}:stdout] `);
  });
  child.stderr?.on("data", (chunk) => {
    child.smokeOutput.stderr = appendWindowsSmokeOutputTail(
      child.smokeOutput.stderr,
      chunk
    );
    input.log.append(chunk, `[probe:${input.label}:stderr] `);
  });

  let commandError;
  let result;
  try {
    result = await waitForChildExit(child, input.timeoutMs);
    if (result.code !== 0 || result.signal !== null) {
      throw new Error(
        `${input.label} packaged runtime probe failed (code=${result.code}, signal=${result.signal}).`
      );
    }
  } catch (error) {
    commandError = error instanceof Error ? error : new Error(String(error));
  }

  let cleanupError;
  try {
    await stopProcessTree(child, input.log);
  } catch (error) {
    cleanupError = error instanceof Error ? error : new Error(String(error));
  }
  if (commandError && cleanupError) {
    throw new AggregateError(
      [commandError, cleanupError],
      `${input.label} packaged runtime probe failed and process-tree cleanup failed.`
    );
  }
  if (commandError) {
    throw commandError;
  }
  if (cleanupError) {
    throw cleanupError;
  }
  return result;
}

export async function stopWindowsProcessTree(child, log) {
  if (!child.pid) {
    return;
  }
  const cleanupErrors = [];
  let descendantsBeforeCleanup = [];
  try {
    descendantsBeforeCleanup = findWindowsProcessDescendants(
      await readWindowsProcessSnapshot(),
      child.pid
    );
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (child.exitCode === null && child.signalCode === null) {
    await taskkillWindowsProcess(child.pid, log).catch((error) => {
      if (!isTaskkillProcessNotFound(error)) {
        cleanupErrors.push(error);
      }
    });
  }
  await waitForChildExit(child, processCleanupTimeoutMs).catch((error) => {
    cleanupErrors.push(error);
  });

  let processIdsAfterRootKill;
  try {
    processIdsAfterRootKill = new Set(
      (await readWindowsProcessSnapshot()).map(({ processId }) => processId)
    );
  } catch (error) {
    cleanupErrors.push(error);
    processIdsAfterRootKill = new Set(
      descendantsBeforeCleanup.map(({ processId }) => processId)
    );
  }
  for (const process of descendantsBeforeCleanup.toReversed()) {
    if (!processIdsAfterRootKill.has(process.processId)) {
      continue;
    }
    await taskkillWindowsProcess(process.processId, log).catch((error) => {
      if (!isTaskkillProcessNotFound(error)) {
        cleanupErrors.push(error);
      }
    });
  }
  let remainingProcessIds = new Set();
  try {
    remainingProcessIds = new Set(
      (await readWindowsProcessSnapshot()).map(({ processId }) => processId)
    );
  } catch (error) {
    cleanupErrors.push(error);
  }
  const residualProcessIds = [
    child.pid,
    ...descendantsBeforeCleanup.map(({ processId }) => processId)
  ].filter((processId) => remainingProcessIds.has(processId));
  if (residualProcessIds.length > 0) {
    cleanupErrors.push(
      new Error(
        `Windows desktop process cleanup left live processes: ${residualProcessIds.join(", ")}.`
      )
    );
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      cleanupErrors,
      "Windows desktop process cleanup did not complete cleanly."
    );
  }
}

async function requestDaemonHealth(listener) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetch(`${listener.baseUrl}/v1/health`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${listener.accessToken}`
      },
      redirect: "error",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(
        `Daemon health request returned HTTP ${response.status}.`
      );
    }
    const body = await response.json();
    if (body?.service !== "tuttid" || body?.status !== "ok") {
      throw new Error(
        "Daemon health response did not report tuttid as healthy."
      );
    }
    return true;
  } finally {
    clearTimeout(timeout);
  }
}

async function readWindowsProcessSnapshot() {
  const script = [
    "$items = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine",
    "if ($null -eq $items) { [Console]::Out.Write('[]') } else { [Console]::Out.Write(($items | ConvertTo-Json -Compress)) }"
  ].join("; ");
  const result = await execFileBounded(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { env: process.env, timeoutMs: 10_000 }
  );
  return parseWindowsProcessSnapshot(result.stdout);
}

async function taskkillWindowsProcess(processId, log) {
  const result = await execFileBounded(
    "taskkill.exe",
    ["/PID", String(processId), "/T", "/F"],
    { env: process.env, timeoutMs: processCleanupTimeoutMs }
  );
  log.append(result.stdout, "[taskkill] ");
  log.append(result.stderr, "[taskkill] ");
}

function isTaskkillProcessNotFound(error) {
  return (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === 128 || error.code === 255)
  );
}

async function waitForChildExit(child, timeoutMs) {
  if (child.smokeSpawnError) {
    throw child.smokeSpawnError;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      code: child.exitCode,
      signal: child.signalCode,
      stderr: child.smokeOutput?.stderr ?? "",
      stdout: child.smokeOutput?.stdout ?? ""
    };
  }
  return new Promise((resolveExit, rejectExit) => {
    let settled = false;
    const finish = (error, result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      child.removeListener("error", handleError);
      child.removeListener("close", handleClose);
      if (error) {
        rejectExit(error);
      } else {
        resolveExit({
          ...result,
          stderr: child.smokeOutput?.stderr ?? "",
          stdout: child.smokeOutput?.stdout ?? ""
        });
      }
    };
    const handleError = (error) => finish(error);
    const handleClose = (code, signal) => finish(null, { code, signal });
    child.once("error", handleError);
    child.once("close", handleClose);
    const timeout = setTimeout(
      () => finish(new Error("Windows desktop process exit timed out.")),
      timeoutMs
    );
  });
}

async function execFileBounded(command, args, options) {
  return new Promise((resolveCommand, rejectCommand) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        env: options.env,
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
        timeout: options.timeoutMs,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectCommand(error);
          return;
        }
        resolveCommand({ stderr, stdout });
      }
    );
  });
}

function selectEnvironment(names) {
  const selected = {};
  for (const name of names) {
    if (process.env[name] !== undefined) {
      selected[name] = process.env[name];
    }
  }
  return selected;
}

function sleep(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
