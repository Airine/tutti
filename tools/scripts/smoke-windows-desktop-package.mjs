#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { parse as parseYaml } from "yaml";
import {
  inspectWindowsPEFile,
  verifyWindowsAmd64PEFile
} from "../../apps/desktop/scripts/verify-windows-pe.mjs";
import { sanitizeSmokeLog } from "./smoke-linux-desktop-package.mjs";
import {
  assertUnsafeWindowsStartupRejected,
  launchWindowsDesktop,
  prepareWindowsRuntime,
  probeWindowsPackagedRuntimes,
  readAuthenticodeStatus,
  stopWindowsProcessTree,
  waitForWindowsPackagedStartup
} from "./windows-desktop-package-smoke-runtime.mjs";
import {
  assertWindowsPackagePathsSafe,
  assertWindowsSmokeOutputDirectorySafe,
  resolveWindowsSmokeOutputDirectoryWithin
} from "./windows-desktop-package-smoke-paths.mjs";

export {
  appendWindowsSmokeOutputTail,
  findWindowsProcessDescendants,
  parseWindowsProcessSnapshot
} from "./windows-desktop-package-smoke-runtime.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const defaultDistDirectory = join(workspaceRoot, "apps", "desktop", "dist");
const defaultOutputDirectory = join(
  workspaceRoot,
  ".tmp",
  "windows-desktop-package-smoke"
);
const defaultStartupTimeoutMs = 90_000;
const maximumLogBytes = 8 * 1024 * 1024;
const expectedClaudePlatformPackage = "claude-agent-sdk-win32-x64";
const claudePlatformPackagePattern =
  /^claude-agent-sdk-(?:darwin|linux|win32)-/u;
const expectedLocalUpdateProvider = Object.freeze({
  owner: "tutti-os",
  provider: "github",
  repo: "tutti",
  updaterCacheDirName: "@tutti-osdesktop-updater"
});

const limitationEntries = [
  {
    id: "unsigned-local-package",
    text: "This builds and starts unsigned Tutti Local; it is not an Enterprise Remote client or published release."
  },
  {
    id: "unpacked-startup-only",
    text: "Startup uses win-unpacked and does not execute NSIS install, upgrade, rollback, or uninstall flows."
  },
  {
    id: "no-windows-trust-chain",
    text: "It does not validate Authenticode trust, timestamping, SmartScreen reputation, or a signed update source."
  },
  {
    id: "no-dpapi-filesystem-hardening",
    text: "It does not validate packaged DPAPI, credential-file DACL, or reparse-point defenses."
  },
  {
    id: "no-enterprise-services",
    text: "It does not validate OIDC, Gateway/RBAC, VM, runner, Docker, GitLab, JuiceFS, New API, or tenant isolation."
  },
  {
    id: "x64-only",
    text: "This is Windows x64 evidence only and does not validate Windows ARM64."
  }
];

export async function findSingleWindowsInstaller(
  distDirectory = defaultDistDirectory
) {
  const entries = await readdir(distDirectory, { withFileTypes: true });
  const matches = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith("-win-x64.exe"))
    .map((entry) => join(distDirectory, entry.name))
    .sort();
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Windows x64 installer in ${distDirectory}, found ${matches.length}.`
    );
  }
  return matches[0];
}

export function resolveWindowsSmokeOutputDirectory(
  value = defaultOutputDirectory
) {
  return resolveWindowsSmokeOutputDirectoryWithin(
    join(workspaceRoot, ".tmp"),
    value
  );
}

export async function validateWindowsPackageLayout(input = {}) {
  const distDirectory = resolve(input.distDirectory ?? defaultDistDirectory);
  const installerPath = input.installerPath
    ? resolve(input.installerPath)
    : await findSingleWindowsInstaller(distDirectory);
  if (!basename(installerPath).endsWith("-win-x64.exe")) {
    throw new Error(
      "Windows x64 installer must be a direct child of the validated dist directory."
    );
  }
  await assertWindowsPackagePathsSafe(distDirectory, installerPath);
  const packageRoot = join(distDirectory, "win-unpacked");
  const resourcesDirectory = join(packageRoot, "resources");
  const claudePlatformDirectory = join(
    resourcesDirectory,
    "bin",
    "claude-sdk-sidecar",
    "node_modules",
    "@anthropic-ai"
  );
  const paths = {
    applicationAsar: join(resourcesDirectory, "app.asar"),
    applicationUpdate: join(resourcesDirectory, "app-update.yml"),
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
    browserMcpManifest: join(
      resourcesDirectory,
      "bin",
      "browser-mcp",
      "package.json"
    ),
    browserMcpLock: join(
      resourcesDirectory,
      "bin",
      "browser-mcp",
      "package-lock.json"
    ),
    browserMcpPackageManifest: join(
      resourcesDirectory,
      "bin",
      "browser-mcp",
      "node_modules",
      "chrome-devtools-mcp",
      "package.json"
    ),
    claudeExecutable: join(
      claudePlatformDirectory,
      expectedClaudePlatformPackage,
      "claude.exe"
    ),
    claudeSidecarEntry: join(
      resourcesDirectory,
      "bin",
      "claude-sdk-sidecar",
      "src",
      "main.ts"
    ),
    claudeSidecarLock: join(
      resourcesDirectory,
      "bin",
      "claude-sdk-sidecar",
      "package-lock.json"
    ),
    claudeSidecarManifest: join(
      resourcesDirectory,
      "bin",
      "claude-sdk-sidecar",
      "package.json"
    ),
    claudeSdkManifest: join(
      resourcesDirectory,
      "bin",
      "claude-sdk-sidecar",
      "node_modules",
      "@anthropic-ai",
      "claude-agent-sdk",
      "package.json"
    ),
    claudeSdkPlatformManifest: join(
      claudePlatformDirectory,
      expectedClaudePlatformPackage,
      "package.json"
    ),
    installer: installerPath,
    installerBlockmap: `${installerPath}.blockmap`,
    latestMetadata: join(distDirectory, "latest.yml"),
    packageRoot,
    tutti: join(packageRoot, "Tutti.exe"),
    tuttiCli: join(resourcesDirectory, "bin", "tutti.exe"),
    tuttid: join(resourcesDirectory, "bin", "tuttid.exe")
  };

  const installerPE = inspectWindowsPEFile(paths.installer);
  if (!["i386", "amd64"].includes(installerPE.architecture)) {
    throw new Error("Windows NSIS installer has an unsupported architecture.");
  }
  for (const [label, path] of [
    ["Tutti.exe", paths.tutti],
    ["bundled tuttid.exe", paths.tuttid],
    ["bundled tutti.exe", paths.tuttiCli],
    ["Claude win32-x64 executable", paths.claudeExecutable]
  ]) {
    try {
      verifyWindowsAmd64PEFile(path);
    } catch (error) {
      throw new Error(
        `${label} is not an AMD64 PE32+ executable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  await Promise.all([
    assertNonEmptyFile(paths.applicationAsar, "application ASAR"),
    assertNonEmptyFile(paths.browserMcpEntry, "Browser MCP entry"),
    assertNonEmptyFile(paths.claudeSidecarEntry, "Claude SDK sidecar entry")
  ]);
  await assertPathMissing(join(resourcesDirectory, "app.asar.unpacked"));

  const platformPackages = (
    await readdir(claudePlatformDirectory, {
      withFileTypes: true
    })
  )
    .filter(
      (entry) =>
        entry.isDirectory() && claudePlatformPackagePattern.test(entry.name)
    )
    .map((entry) => entry.name)
    .sort();
  if (
    platformPackages.length !== 1 ||
    platformPackages[0] !== expectedClaudePlatformPackage
  ) {
    throw new Error(
      `Windows package Claude platform resources are invalid: ${platformPackages.join(", ") || "none"}.`
    );
  }

  await assertNoForbiddenRuntimeFiles(
    join(resourcesDirectory, "bin", "claude-sdk-sidecar")
  );
  await assertNoForbiddenRuntimeFiles(
    join(resourcesDirectory, "bin", "browser-mcp")
  );
  const blockmap = await validateWindowsBlockmap(
    paths.installerBlockmap,
    installerPath
  );
  const runtimeManifests = await validateWindowsRuntimeManifests(paths);
  const applicationUpdate = await validateWindowsAppUpdateConfig(
    paths.applicationUpdate
  );
  const updateMetadata = await validateWindowsUpdateMetadata(
    paths.latestMetadata,
    installerPath
  );
  return {
    applicationUpdate,
    blockmap,
    installerPE,
    paths,
    platformPackages,
    runtimeManifests,
    updateMetadata
  };
}

export async function validateWindowsBlockmap(blockmapPath, installerPath) {
  let blockmap;
  try {
    const decompressed = gunzipSync(await readFile(blockmapPath), {
      maxOutputLength: 16 * 1024 * 1024
    });
    blockmap = JSON.parse(decompressed.toString("utf8"));
  } catch (error) {
    throw new Error(
      `Windows installer blockmap is not valid gzip JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const file =
    blockmap?.version === "2" &&
    Array.isArray(blockmap.files) &&
    blockmap.files.length === 1
      ? blockmap.files[0]
      : null;
  const installerSize = (await stat(installerPath)).size;
  const validChunks =
    file &&
    file.name === "file" &&
    file.offset === 0 &&
    Array.isArray(file.checksums) &&
    Array.isArray(file.sizes) &&
    file.checksums.length > 0 &&
    file.checksums.length === file.sizes.length &&
    file.checksums.every(
      (checksum) =>
        typeof checksum === "string" && /^[A-Za-z0-9+/]+={0,2}$/u.test(checksum)
    ) &&
    file.sizes.every((size) => Number.isSafeInteger(size) && size > 0) &&
    file.sizes.reduce((total, size) => total + size, 0) === installerSize;
  if (!validChunks) {
    throw new Error(
      "Windows installer blockmap does not cover the installer bytes."
    );
  }
  return Object.freeze({
    chunks: file.sizes.length,
    version: blockmap.version
  });
}

export async function validateWindowsRuntimeManifests(paths) {
  const [
    browserManifest,
    browserLock,
    browserPackageManifest,
    claudeManifest,
    claudeLock,
    claudeSdkManifest,
    claudePlatformManifest
  ] = await Promise.all([
    readJsonFile(paths.browserMcpManifest, "Browser MCP manifest"),
    readJsonFile(paths.browserMcpLock, "Browser MCP lock"),
    readJsonFile(paths.browserMcpPackageManifest, "Browser MCP package"),
    readJsonFile(paths.claudeSidecarManifest, "Claude sidecar manifest"),
    readJsonFile(paths.claudeSidecarLock, "Claude sidecar lock"),
    readJsonFile(paths.claudeSdkManifest, "Claude SDK package"),
    readJsonFile(paths.claudeSdkPlatformManifest, "Claude platform package")
  ]);
  const browserDependencies = { "chrome-devtools-mcp": "1.2.0" };
  const claudeDependencies = {
    "@anthropic-ai/claude-agent-sdk": "0.3.201",
    zod: "^4.0.0"
  };
  if (
    browserManifest.name !== "tutti-vendored-browser-mcp" ||
    browserManifest.version !== "0.0.0" ||
    !recordsEqual(browserManifest.dependencies, browserDependencies) ||
    browserLock.lockfileVersion !== 3 ||
    !recordsEqual(
      browserLock.packages?.[""]?.dependencies,
      browserDependencies
    ) ||
    browserPackageManifest.name !== "chrome-devtools-mcp" ||
    browserPackageManifest.version !== "1.2.0"
  ) {
    throw new Error(
      "Windows package Browser MCP runtime manifests are invalid."
    );
  }
  if (
    claudeManifest.name !== "tutti-vendored-claude-sdk-sidecar" ||
    !recordsEqual(claudeManifest.dependencies, claudeDependencies) ||
    claudeLock.lockfileVersion !== 3 ||
    !recordsEqual(
      claudeLock.packages?.[""]?.dependencies,
      claudeDependencies
    ) ||
    claudeSdkManifest.name !== "@anthropic-ai/claude-agent-sdk" ||
    claudeSdkManifest.version !== "0.3.201" ||
    claudePlatformManifest.name !==
      "@anthropic-ai/claude-agent-sdk-win32-x64" ||
    claudePlatformManifest.version !== "0.3.201"
  ) {
    throw new Error(
      "Windows package Claude SDK sidecar runtime manifests are invalid."
    );
  }
  return Object.freeze({
    browserMcp: browserPackageManifest.version,
    claudeSdk: claudeSdkManifest.version
  });
}

export async function validateWindowsAppUpdateConfig(path) {
  const config = parseYaml(await readFile(path, "utf8"));
  const expectedKeys = Object.keys(expectedLocalUpdateProvider).sort();
  if (
    !config ||
    typeof config !== "object" ||
    Array.isArray(config) ||
    JSON.stringify(Object.keys(config).sort()) !==
      JSON.stringify(expectedKeys) ||
    config.provider !== expectedLocalUpdateProvider.provider ||
    config.owner !== expectedLocalUpdateProvider.owner ||
    config.repo !== expectedLocalUpdateProvider.repo ||
    config.updaterCacheDirName !==
      expectedLocalUpdateProvider.updaterCacheDirName
  ) {
    throw new Error(
      "Windows application update config does not match the locked Tutti Local updater configuration."
    );
  }
  return expectedLocalUpdateProvider;
}

export async function validateWindowsUpdateMetadata(
  metadataPath,
  installerPath
) {
  const metadata = parseYaml(await readFile(metadataPath, "utf8"));
  const installerName = basename(installerPath);
  const installerStat = await stat(installerPath);
  const sha512 = await hashFile(installerPath, "sha512", "base64");
  const expectedInstallerName =
    typeof metadata?.version === "string" && metadata.version.trim()
      ? `Tutti-${metadata.version}-win-x64.exe`
      : null;
  const file =
    Array.isArray(metadata?.files) && metadata.files.length === 1
      ? metadata.files[0]
      : null;
  if (
    expectedInstallerName !== installerName ||
    metadata.path !== installerName ||
    metadata.sha512 !== sha512 ||
    !file ||
    file.url !== installerName ||
    file.sha512 !== sha512 ||
    file.size !== installerStat.size
  ) {
    throw new Error("Windows updater metadata does not match the installer.");
  }
  return Object.freeze({
    installer: installerName,
    sha512,
    size: installerStat.size,
    version: metadata.version
  });
}

export async function runWindowsDesktopPackageSmoke(options = {}) {
  const outputDirectory = resolveWindowsSmokeOutputDirectory(
    options.outputDirectory
  );
  const startupTimeoutMs = resolvePositiveInteger(
    options.startupTimeoutMs ??
      process.env.TUTTI_WINDOWS_PACKAGE_SMOKE_TIMEOUT_MS,
    defaultStartupTimeoutMs
  );
  const log = createBoundedLog(maximumLogBytes);
  const secretValues = [];
  let desktopProcess;
  let failure;
  let layout;
  let runtimeRoot;
  let summary = createInitialSummary();

  try {
    if (process.platform !== "win32") {
      throw new Error("Windows desktop package smoke must run on Windows.");
    }
    await assertWindowsSmokeOutputDirectorySafe(outputDirectory);
    await rm(outputDirectory, { force: true, recursive: true });
    await mkdir(outputDirectory, { recursive: true });
    runtimeRoot = await mkdtemp(join(tmpdir(), "tutti-windows-package-smoke-"));

    layout = await validateWindowsPackageLayout(options);
    summary.artifact = basename(layout.paths.installer);
    summary.checks.installerAndUpdaterMetadata = true;
    summary.checks.packagedAmd64Executables = true;
    summary.checks.packagedRuntimeResources = true;
    summary.checks.win32ClaudeSidecar = true;

    const sha256 = await hashFile(layout.paths.installer, "sha256", "hex");
    await writeFile(
      `${layout.paths.installer}.sha256`,
      `${sha256}  ${basename(layout.paths.installer)}\n`,
      "utf8"
    );
    summary.sha256 = sha256;

    const signatureStatuses = await Promise.all([
      readAuthenticodeStatus(layout.paths.installer),
      readAuthenticodeStatus(layout.paths.tutti)
    ]);
    if (signatureStatuses.some((status) => status !== "NotSigned")) {
      throw new Error(
        `Unsigned Windows package smoke found an unexpected signature status: ${signatureStatuses.join(", ")}.`
      );
    }
    summary.checks.unsignedArtifacts = true;

    await probeWindowsPackagedRuntimes(layout.paths, runtimeRoot, log);
    summary.checks.packagedRuntimeProbes = true;

    for (const [argument, expectedSwitch] of [
      ["--remote-debugging-port=0", "remote-debugging-port"],
      ["--tutti-remote-watermark=forged", "tutti-remote-watermark"]
    ]) {
      await assertUnsafeWindowsStartupRejected({
        argument,
        executablePath: layout.paths.tutti,
        expectedSwitch,
        log,
        runtimeRoot
      });
    }
    summary.checks.unsafeCommandLineRejected = true;

    const isolated = await prepareWindowsRuntime(join(runtimeRoot, "runtime"));
    desktopProcess = launchWindowsDesktop(layout.paths.tutti, isolated, log);
    const startup = await waitForWindowsPackagedStartup({
      desktopProcess,
      listenerInfoPath: join(isolated.state, "run", "tuttid.listener.json"),
      log,
      secretValues,
      timeoutMs: startupTimeoutMs
    });
    summary.checks.daemonHealth = startup.daemonHealth;
    summary.checks.rendererProcess = startup.rendererProcess;
    summary.status = "ok";
    log.append("[smoke] packaged Windows Local startup passed\n");
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    log.append(`[smoke] failure=${failure.stack ?? failure.message}\n`);
    summary = {
      ...summary,
      error: sanitizeSmokeLog(failure.message, secretValues),
      status: "failed"
    };
  } finally {
    if (desktopProcess) {
      try {
        await stopWindowsProcessTree(desktopProcess, log);
      } catch (error) {
        const cleanupError =
          error instanceof Error ? error : new Error(String(error));
        log.append(`[smoke] cleanup failure=${cleanupError.message}\n`);
        failure ??= cleanupError;
        summary = {
          ...summary,
          error: sanitizeSmokeLog(failure.message, secretValues),
          status: "failed"
        };
      }
    }
    if (runtimeRoot) {
      try {
        await rm(runtimeRoot, { force: true, recursive: true });
      } catch (error) {
        const cleanupError =
          error instanceof Error ? error : new Error(String(error));
        log.append(`[smoke] runtime cleanup failure=${cleanupError.message}\n`);
        failure ??= cleanupError;
        summary = {
          ...summary,
          error: sanitizeSmokeLog(failure.message, secretValues),
          status: "failed"
        };
      }
    }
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
  }

  if (failure) {
    throw failure;
  }
  return summary;
}

function createInitialSummary() {
  return {
    artifact: null,
    checks: {
      daemonHealth: false,
      installerAndUpdaterMetadata: false,
      packagedAmd64Executables: false,
      packagedRuntimeResources: false,
      packagedRuntimeProbes: false,
      rendererProcess: false,
      unsafeCommandLineRejected: false,
      unsignedArtifacts: false,
      win32ClaudeSidecar: false
    },
    limitationIds: limitationEntries.map(({ id }) => id),
    limitations: limitationEntries.map(({ text }) => text),
    schemaVersion: 1,
    scope: "public-local-windows-package-smoke",
    sha256: null,
    status: "failed"
  };
}

async function assertNoForbiddenRuntimeFiles(root) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Packaged runtime contains a symbolic link: ${path}`);
    }
    if (
      entry.name.startsWith(".env") ||
      entry.name.endsWith(".map") ||
      /\.(?:spec|test)(?:\.|$)/u.test(entry.name)
    ) {
      throw new Error(`Packaged runtime contains a forbidden file: ${path}`);
    }
    if (entry.isDirectory()) {
      await assertNoForbiddenRuntimeFiles(path);
    }
  }
}

async function readJsonFile(path, label) {
  let value;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is not a JSON object.`);
  }
  return value;
}

function recordsEqual(left, right) {
  if (!left || typeof left !== "object" || Array.isArray(left)) {
    return false;
  }
  const sortEntries = (value) =>
    Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en"))
    );
  return (
    JSON.stringify(sortEntries(left)) === JSON.stringify(sortEntries(right))
  );
}

async function assertNonEmptyFile(path, label) {
  const details = await stat(path);
  if (!details.isFile() || details.size === 0) {
    throw new Error(`${label} is missing or empty.`);
  }
}

async function assertPathMissing(path) {
  try {
    await access(path);
  } catch {
    return;
  }
  throw new Error(`Unexpected packaged path exists: ${path}`);
}

async function hashFile(path, algorithm, encoding) {
  const hash = createHash(algorithm);
  await new Promise((resolveHash, rejectHash) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", rejectHash);
    stream.once("end", resolveHash);
  });
  return hash.digest(encoding);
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
      const available = maximumBytes - byteLength;
      if (Buffer.byteLength(content) <= available) {
        chunks.push(content);
        byteLength += Buffer.byteLength(content);
        return;
      }
      if (available > 0) {
        chunks.push(Buffer.from(content).subarray(0, available).toString());
      }
      chunks.push("\n[smoke] log truncated\n");
      truncated = true;
    },
    toString() {
      return chunks.join("");
    }
  };
}

function resolvePositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("Windows desktop package smoke timeout is invalid.");
  }
  return parsed;
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  runWindowsDesktopPackageSmoke()
    .then((summary) => {
      process.stdout.write(
        `Windows Local package smoke passed: ${summary.artifact} (${summary.sha256})\n`
      );
      process.stdout.write(
        `Evidence: ${join(defaultOutputDirectory, "summary.json")}\n`
      );
    })
    .catch((error) => {
      process.stderr.write(
        `Windows Local package smoke failed: ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.stderr.write(
        `Evidence: ${join(defaultOutputDirectory, "smoke.log")}\n`
      );
      process.exitCode = 1;
    });
}
