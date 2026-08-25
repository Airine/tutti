#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { extractFile, getRawHeader, listPackage } from "@electron/asar";
import fuses from "@electron/fuses";
import fuseConstants from "@electron/fuses/dist/constants.js";
import { parseAst } from "vite";
import {
  assertDirectory,
  assertMissing,
  assertNonEmptyFile,
  assertPathChainWithoutSymlinks,
  normalizeExpectedVersion,
  resolveRequiredPath
} from "./enterprise-package-layout-paths.mjs";
import {
  resolveEnterpriseLinuxPackageLayout,
  validateEnterpriseLinuxPackage
} from "./enterprise-linux-package-layout.mjs";
import {
  enterpriseWindowsExecutableName,
  resolveEnterpriseWindowsPackageLayout,
  validateEnterpriseWindowsPackage
} from "./enterprise-windows-package-layout.mjs";
import { assertEnterpriseRuntimeCredentialMarkersAbsent } from "./enterprise-runtime-credential-markers.mjs";

export { assertPathChainWithoutSymlinks } from "./enterprise-package-layout-paths.mjs";
export { resolveEnterpriseWindowsPackageLayout } from "./enterprise-windows-package-layout.mjs";

const execFileAsync = promisify(execFile);
const { FuseV1Options, FuseVersion, getCurrentFuseWire } = fuses;
const { FuseState } = fuseConstants;
const enterpriseIdentity = Object.freeze({
  appId: "sh.tutti.enterprise",
  executableName: enterpriseWindowsExecutableName,
  packageName: "tutti-enterprise-desktop",
  productName: "Tutti Enterprise",
  protocolScheme: "tutti-enterprise"
});
const requiredAsarEntries = Object.freeze([
  "/out-enterprise/main/index.js",
  "/out-enterprise/preload/remote.cjs",
  "/out-enterprise/preload/remote-preview.cjs",
  "/out-enterprise/renderer/index.html",
  "/package.json"
]);
const forbiddenSensitiveEntryPattern =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.(?:crash|db|dmp|key|log|p12|p8|pem|sqlite|sqlite3))$/iu;
const relativePreloadChunkRequirePattern = /require\(["']\.\/[^"']+["']\)/u;
const enterpriseRuntimeScriptEntryPattern =
  /^\/out-enterprise\/(?:main|preload|renderer)\/.*\.(?:cjs|js|mjs)$/iu;
const requiredEnterpriseCrashPolicyMarkers = Object.freeze([
  "Enterprise crash reporting is disabled.",
  "tutti-enterprise-crash-",
  "crashDumps"
]);
const requiredMacEntitlements = Object.freeze([
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory"
]);
const forbiddenMacEntitlements = Object.freeze([
  "com.apple.security.cs.disable-library-validation",
  "com.apple.security.get-task-allow"
]);

export async function validateEnterpriseDesktopPackageLayout(input) {
  const platform = requirePlatform(input?.platform);
  const architecture = requireArchitecture(platform, input?.architecture);
  const distDirectory = resolveRequiredPath(input?.distDirectory, "dist");
  const expectedVersion = normalizeExpectedVersion(input?.expectedVersion);
  await assertDirectory(distDirectory, "Enterprise dist directory");

  const layout =
    platform === "darwin"
      ? resolveMacLayout(distDirectory, architecture)
      : platform === "linux"
        ? await resolveEnterpriseLinuxPackageLayout({
            distDirectory,
            expectedVersion
          })
        : await resolveEnterpriseWindowsPackageLayout({
            distDirectory,
            expectedVersion
          });
  for (const path of layout.criticalPaths) {
    await assertPathChainWithoutSymlinks(distDirectory, path);
  }
  await assertDirectory(layout.packageRoot, "Enterprise package root");
  await assertDirectory(layout.resourcesDirectory, "Enterprise resources");
  await assertNonEmptyFile(layout.executablePath, "Enterprise executable");
  await assertNonEmptyFile(layout.asarPath, "Enterprise ASAR");
  await assertMissing(join(layout.resourcesDirectory, "app.asar.unpacked"));
  await assertMissing(join(layout.resourcesDirectory, "app-update.yml"));
  await assertMissing(join(layout.resourcesDirectory, "bin"));

  const platformChecks =
    platform === "darwin"
      ? await validateMacPackage({
          architecture,
          asarPath: layout.asarPath,
          executablePath: layout.executablePath,
          expectedVersion,
          packageRoot: layout.packageRoot,
          plistPath: layout.plistPath
        })
      : platform === "linux"
        ? await validateEnterpriseLinuxPackage(layout)
        : await validateEnterpriseWindowsPackage(layout);

  const asar = await validateEnterpriseAsarContents({
    asarPath: layout.asarPath,
    expectedVersion
  });
  const fuses = await validateEnterpriseElectronFuses(layout.executablePath);

  return Object.freeze({
    architecture,
    asar,
    fuses,
    identity: enterpriseIdentity,
    packageRoot: layout.packageRoot,
    platform,
    platformChecks,
    schemaVersion: 1,
    scope: "enterprise-desktop-package-layout"
  });
}

export async function validateEnterpriseAsarContents(input) {
  const asarPath = resolveRequiredPath(input?.asarPath, "ASAR");
  const expectedVersion = normalizeExpectedVersion(input?.expectedVersion);
  await assertNonEmptyFile(asarPath, "Enterprise ASAR");
  const entries = [...new Set(listPackage(asarPath))].sort();
  const entrySet = new Set(entries);
  for (const required of requiredAsarEntries) {
    if (!entrySet.has(required)) {
      throw new Error(`Enterprise ASAR is missing ${required}.`);
    }
  }
  const nonCanonicalOutputEntry = entries.find((entry) => {
    const normalizedEntry = entry.toLowerCase();
    return (
      normalizedEntry.startsWith("/out-enterprise/") &&
      !entry.startsWith("/out-enterprise/")
    );
  });
  if (nonCanonicalOutputEntry) {
    throw new Error(
      `Enterprise ASAR contains non-canonical output entry ${nonCanonicalOutputEntry}.`
    );
  }
  const preloadEntries = entries.filter((entry) =>
    entry.toLowerCase().startsWith("/out-enterprise/preload/")
  );
  if (
    preloadEntries.length !== 2 ||
    !preloadEntries.includes("/out-enterprise/preload/remote.cjs") ||
    !preloadEntries.includes("/out-enterprise/preload/remote-preview.cjs")
  ) {
    throw new Error(
      "Enterprise ASAR must contain only the dedicated Remote preloads."
    );
  }
  const forbiddenEntry = entries.find((entry) => {
    const normalizedEntry = entry.toLowerCase();
    return (
      normalizedEntry.startsWith("/out/") ||
      normalizedEntry.endsWith(".map") ||
      normalizedEntry.endsWith(".node") ||
      forbiddenSensitiveEntryPattern.test(normalizedEntry)
    );
  });
  if (forbiddenEntry) {
    throw new Error(
      `Enterprise ASAR contains forbidden entry ${forbiddenEntry}.`
    );
  }
  const rendererHtml = extractFile(
    asarPath,
    "out-enterprise/renderer/index.html"
  ).toString("utf8");
  assertEnterpriseRendererHasNoInlineScripts(rendererHtml);
  const runtimeScriptEntries = entries.filter((entry) =>
    enterpriseRuntimeScriptEntryPattern.test(entry)
  );
  for (const entry of runtimeScriptEntries) {
    assertEnterpriseRuntimeCredentialMarkersAbsent(
      extractFile(asarPath, entry.slice(1)).toString("utf8"),
      entry
    );
  }

  const packageJson = parseJsonBuffer(
    extractFile(asarPath, "package.json"),
    "Enterprise ASAR package metadata"
  );
  if (
    packageJson.name !== enterpriseIdentity.packageName ||
    packageJson.productName !== enterpriseIdentity.productName ||
    packageJson.description !== "Tutti Enterprise Remote desktop shell." ||
    packageJson.main !== "./out-enterprise/main/index.js" ||
    packageJson.private !== true ||
    packageJson.version !== expectedVersion
  ) {
    throw new Error(
      "Enterprise ASAR package metadata does not match the fixed identity."
    );
  }
  const enterpriseMain = extractFile(
    asarPath,
    "out-enterprise/main/index.js"
  ).toString("utf8");
  if (
    !enterpriseMain ||
    requiredEnterpriseCrashPolicyMarkers.some(
      (marker) => !enterpriseMain.includes(marker)
    ) ||
    !enterpriseMainAppliesCrashPolicyBeforeProductLoad(enterpriseMain)
  ) {
    throw new Error(
      "Enterprise main is missing the fixed crash-data retention policy."
    );
  }
  const remotePreload = extractFile(
    asarPath,
    "out-enterprise/preload/remote.cjs"
  ).toString("utf8");
  if (
    !remotePreload ||
    relativePreloadChunkRequirePattern.test(remotePreload)
  ) {
    throw new Error(
      "Enterprise Remote preload is empty or depends on a relative chunk."
    );
  }
  const remotePreviewPreload = extractFile(
    asarPath,
    "out-enterprise/preload/remote-preview.cjs"
  ).toString("utf8");
  if (
    !remotePreviewPreload ||
    relativePreloadChunkRequirePattern.test(remotePreviewPreload)
  ) {
    throw new Error(
      "Enterprise Remote preview preload is empty or depends on a relative chunk."
    );
  }

  return Object.freeze({
    entryCount: entries.length,
    crashReporterStartDisabled: true,
    forbiddenServiceCredentialMarkersAbsent: true,
    main: packageJson.main,
    preload: "/out-enterprise/preload/remote.cjs",
    previewPreload: "/out-enterprise/preload/remote-preview.cjs",
    rendererInlineScriptsAbsent: true,
    runtimeScriptEntryCount: runtimeScriptEntries.length,
    version: packageJson.version
  });
}

function assertEnterpriseRendererHasNoInlineScripts(source) {
  const scriptElements = [
    ...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)
  ];
  const scriptOpenings = [...source.matchAll(/<script\b/giu)];
  if (scriptElements.length !== scriptOpenings.length) {
    throw new Error(
      "Enterprise renderer HTML contains an invalid script element."
    );
  }
  for (const match of scriptElements) {
    if (match[1]?.trim()) {
      throw new Error(
        "Enterprise renderer HTML must not contain inline script content."
      );
    }
  }
}

function enterpriseMainAppliesCrashPolicyBeforeProductLoad(source) {
  let program;
  try {
    program = parseAst(source);
  } catch {
    return false;
  }
  const crashPolicyCall = findTopLevelDirectCall(
    program,
    "installEnterpriseCrashDataPolicy"
  );
  const privateProductLoad = findTopLevelDirectCall(
    program,
    "startEnterpriseDesktopProductFromModule"
  );
  return (
    crashPolicyCall !== null &&
    privateProductLoad !== null &&
    crashPolicyCall < privateProductLoad
  );
}

function findTopLevelDirectCall(program, functionName) {
  const pending = [program];
  let earliest = null;
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== "object") {
      continue;
    }
    if (
      node !== program &&
      (node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression" ||
        node.type === "ClassDeclaration" ||
        node.type === "ClassExpression")
    ) {
      continue;
    }
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === functionName &&
      Number.isSafeInteger(node.start) &&
      (earliest === null || node.start < earliest)
    ) {
      earliest = node.start;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        pending.push(...value);
      } else if (value && typeof value === "object") {
        pending.push(value);
      }
    }
  }
  return earliest;
}

async function validateEnterpriseElectronFuses(executablePath) {
  const wire = await getCurrentFuseWire(executablePath);
  const expected = new Map([
    [FuseV1Options.RunAsNode, FuseState.DISABLE],
    [FuseV1Options.EnableCookieEncryption, FuseState.ENABLE],
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.DISABLE],
    [FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE],
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.ENABLE],
    [FuseV1Options.OnlyLoadAppFromAsar, FuseState.ENABLE]
  ]);
  if (wire.version !== FuseVersion.V1) {
    throw new Error(
      "Enterprise Electron executable has an unsupported fuse wire."
    );
  }
  for (const [fuse, state] of expected) {
    if (wire[fuse] !== state) {
      throw new Error(`Enterprise Electron fuse ${fuse} has an unsafe state.`);
    }
  }
  return Object.freeze({ version: wire.version, verified: expected.size });
}

function resolveMacLayout(distDirectory, architecture) {
  const outputDirectory =
    architecture === "arm64"
      ? "mac-arm64"
      : architecture === "universal"
        ? "mac-universal"
        : "mac";
  const packageRoot = join(
    distDirectory,
    outputDirectory,
    `${enterpriseIdentity.executableName}.app`
  );
  const contentsDirectory = join(packageRoot, "Contents");
  const resourcesDirectory = join(contentsDirectory, "Resources");
  const plistPath = join(contentsDirectory, "Info.plist");
  const executablePath = join(
    contentsDirectory,
    "MacOS",
    enterpriseIdentity.executableName
  );
  const asarPath = join(resourcesDirectory, "app.asar");
  return {
    asarPath,
    criticalPaths: [
      packageRoot,
      resourcesDirectory,
      plistPath,
      executablePath,
      asarPath
    ],
    executablePath,
    packageRoot,
    plistPath,
    resourcesDirectory
  };
}

async function validateMacPackage(input) {
  await assertNonEmptyFile(input.plistPath, "Enterprise Info.plist");
  const [
    appId,
    productName,
    executableName,
    shortVersion,
    fullVersion,
    urlTypes,
    asarIntegrity,
    appTransportSecurity
  ] = await Promise.all([
    readPlistRaw(input.plistPath, "CFBundleIdentifier"),
    readPlistRaw(input.plistPath, "CFBundleName"),
    readPlistRaw(input.plistPath, "CFBundleExecutable"),
    readPlistRaw(input.plistPath, "CFBundleShortVersionString"),
    readPlistRaw(input.plistPath, "CFBundleVersion"),
    readPlistJson(input.plistPath, "CFBundleURLTypes"),
    readPlistJson(input.plistPath, "ElectronAsarIntegrity"),
    readPlistJson(input.plistPath, "NSAppTransportSecurity")
  ]);
  const schemes = Array.isArray(urlTypes)
    ? urlTypes.flatMap((entry) => entry?.CFBundleURLSchemes ?? [])
    : [];
  if (
    appId !== enterpriseIdentity.appId ||
    productName !== enterpriseIdentity.productName ||
    executableName !== enterpriseIdentity.executableName ||
    shortVersion !== input.expectedVersion ||
    fullVersion !== input.expectedVersion ||
    schemes.length !== 1 ||
    schemes[0] !== enterpriseIdentity.protocolScheme
  ) {
    throw new Error(
      "Enterprise macOS bundle identity does not match the fixed contract."
    );
  }
  const asarIntegrityEntry = asarIntegrity?.["Resources/app.asar"];
  const actualAsarHash = hashAsarHeaderSha256(input.asarPath);
  if (
    asarIntegrityEntry?.algorithm !== "SHA256" ||
    asarIntegrityEntry.hash !== actualAsarHash
  ) {
    throw new Error(
      "Enterprise macOS ASAR integrity metadata does not match app.asar."
    );
  }
  if (
    !appTransportSecurity ||
    appTransportSecurity.NSAllowsArbitraryLoads !== false ||
    appTransportSecurity.NSAllowsLocalNetworking !== false ||
    appTransportSecurity.NSExceptionDomains !== undefined
  ) {
    throw new Error(
      "Enterprise macOS App Transport Security must deny arbitrary and local networking."
    );
  }
  const executableChecks = await validateMacExecutable(input);
  return Object.freeze({
    ...executableChecks,
    appTransportSecurity: Object.freeze({
      arbitraryLoads: false,
      exceptionDomains: false,
      localNetworking: false
    }),
    asarIntegrity: Object.freeze({ algorithm: "SHA256", verified: true })
  });
}

async function validateMacExecutable(input) {
  await execFileAsync(
    "codesign",
    ["--verify", "--deep", "--strict", input.packageRoot],
    { maxBuffer: 1024 * 1024, timeout: 30_000 }
  );

  const codeObjects = await resolveMacExecutableCodeObjects(input);
  const codeObjectChecks = [];
  for (const codeObject of codeObjects) {
    const { stdout: lipoOutput } = await execFileAsync(
      "lipo",
      ["-archs", codeObject.executablePath],
      { maxBuffer: 1024 * 1024, timeout: 10_000 }
    );
    const executableArchitectures = validateMacExecutableArchitectures(
      input.architecture,
      lipoOutput
    );
    const signatureDetails = commandOutput(
      await execFileAsync("codesign", ["-dvv", codeObject.executablePath], {
        maxBuffer: 1024 * 1024,
        timeout: 10_000
      })
    );
    validateMacHardenedRuntime(signatureDetails);
    const entitlementDetails = commandOutput(
      await execFileAsync(
        "codesign",
        ["-d", "--entitlements", "-", codeObject.executablePath],
        { maxBuffer: 1024 * 1024, timeout: 10_000 }
      )
    );
    validateMacEntitlementDetails(
      entitlementDetails,
      codeObject.requireRuntimeEntitlements
    );
    codeObjectChecks.push(
      Object.freeze({
        executableArchitectures,
        kind: codeObject.kind,
        name: codeObject.name,
        runtimeEntitlementsRequired: codeObject.requireRuntimeEntitlements
      })
    );
  }

  const mainExecutableCheck = codeObjectChecks.find(
    ({ kind }) => kind === "main"
  );
  if (!mainExecutableCheck) {
    throw new Error("Enterprise macOS main executable check is missing.");
  }

  return Object.freeze({
    codeObjects: Object.freeze(codeObjectChecks),
    codeSignature: Object.freeze({ hardenedRuntime: true, strict: true }),
    entitlements: Object.freeze({
      forbiddenAbsent: forbiddenMacEntitlements,
      required: requiredMacEntitlements
    }),
    executableArchitectures: mainExecutableCheck.executableArchitectures
  });
}

async function resolveMacExecutableCodeObjects(input) {
  const codeObjects = [
    Object.freeze({
      executablePath: input.executablePath,
      kind: "main",
      name: enterpriseIdentity.executableName,
      requireRuntimeEntitlements: true
    })
  ];
  const frameworksDirectory = join(input.packageRoot, "Contents", "Frameworks");
  const frameworkEntries = await readdir(frameworksDirectory, {
    withFileTypes: true
  });
  const helperApplications = frameworkEntries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (helperApplications.length !== 4) {
    throw new Error(
      `Enterprise macOS package must contain four helper applications, found ${helperApplications.length}.`
    );
  }
  for (const helper of helperApplications) {
    const helperRoot = join(frameworksDirectory, helper.name);
    const helperExecutableName = await readPlistRaw(
      join(helperRoot, "Contents", "Info.plist"),
      "CFBundleExecutable"
    );
    const helperExecutablePath = join(
      helperRoot,
      "Contents",
      "MacOS",
      helperExecutableName
    );
    await assertPathChainWithoutSymlinks(
      input.packageRoot,
      helperExecutablePath
    );
    await assertNonEmptyFile(
      helperExecutablePath,
      `Enterprise macOS helper ${helperExecutableName}`
    );
    codeObjects.push(
      Object.freeze({
        executablePath: helperExecutablePath,
        kind: "helper",
        name: helperExecutableName,
        requireRuntimeEntitlements: true
      })
    );
  }

  const electronFrameworkVersions = join(
    frameworksDirectory,
    "Electron Framework.framework",
    "Versions"
  );
  const frameworkVersionEntries = (
    await readdir(electronFrameworkVersions, { withFileTypes: true })
  ).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
  if (frameworkVersionEntries.length !== 1) {
    throw new Error(
      "Enterprise macOS package must contain one concrete Electron Framework version."
    );
  }
  const electronFrameworkExecutable = join(
    electronFrameworkVersions,
    frameworkVersionEntries[0].name,
    "Electron Framework"
  );
  await assertPathChainWithoutSymlinks(
    input.packageRoot,
    electronFrameworkExecutable
  );
  await assertNonEmptyFile(
    electronFrameworkExecutable,
    "Enterprise Electron Framework executable"
  );
  codeObjects.push(
    Object.freeze({
      executablePath: electronFrameworkExecutable,
      kind: "framework",
      name: "Electron Framework",
      requireRuntimeEntitlements: false
    })
  );
  return Object.freeze(codeObjects);
}

export function validateMacExecutableArchitectures(
  requestedArchitecture,
  lipoOutput
) {
  const expectedArchitectures = Object.freeze(
    requestedArchitecture === "arm64"
      ? ["arm64"]
      : requestedArchitecture === "x64"
        ? ["x86_64"]
        : requestedArchitecture === "universal"
          ? ["arm64", "x86_64"]
          : []
  );
  if (expectedArchitectures.length === 0 || typeof lipoOutput !== "string") {
    throw new Error("Enterprise macOS architecture evidence is invalid.");
  }
  const actualArchitectures = Object.freeze(
    [...new Set(lipoOutput.trim().split(/\s+/u).filter(Boolean))].sort()
  );
  if (
    actualArchitectures.length !== expectedArchitectures.length ||
    [...expectedArchitectures]
      .sort()
      .some(
        (architecture, index) => architecture !== actualArchitectures[index]
      )
  ) {
    throw new Error(
      `Enterprise macOS executable architectures do not match ${requestedArchitecture}.`
    );
  }
  return actualArchitectures;
}

export function validateMacHardenedRuntime(signatureDetails) {
  if (
    typeof signatureDetails !== "string" ||
    !/flags=.*\([^)]*\bruntime\b[^)]*\)/u.test(signatureDetails)
  ) {
    throw new Error(
      "Enterprise macOS executable is missing the hardened runtime flag."
    );
  }
  return true;
}

export function validateMacEntitlementDetails(
  entitlementDetails,
  requireRuntimeEntitlements = true
) {
  if (typeof entitlementDetails !== "string") {
    throw new Error("Enterprise macOS entitlement evidence is invalid.");
  }
  if (requireRuntimeEntitlements) {
    for (const entitlement of requiredMacEntitlements) {
      if (!hasTrueMacEntitlement(entitlementDetails, entitlement)) {
        throw new Error(
          `Enterprise macOS executable is missing required entitlement ${entitlement}.`
        );
      }
    }
  }
  for (const entitlement of forbiddenMacEntitlements) {
    if (entitlementDetails.includes(entitlement)) {
      throw new Error(
        `Enterprise macOS executable has forbidden entitlement ${entitlement}.`
      );
    }
  }
  return true;
}

function commandOutput(result) {
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

function hashAsarHeaderSha256(path) {
  const { headerString } = getRawHeader(path);
  return createHash("sha256").update(headerString).digest("hex");
}

function hasTrueMacEntitlement(details, entitlement) {
  const pattern = new RegExp(
    `\\[Key\\]\\s+${escapeRegExp(entitlement)}(?:(?!\\[Key\\])[\\s\\S])*?\\[Bool\\]\\s+true`,
    "u"
  );
  return pattern.test(details);
}

async function readPlistRaw(path, key) {
  const { stdout } = await execFileAsync(
    "plutil",
    ["-extract", key, "raw", "-o", "-", path],
    { maxBuffer: 1024 * 1024, timeout: 10_000 }
  );
  return stdout.trim();
}

async function readPlistJson(path, key) {
  const { stdout } = await execFileAsync(
    "plutil",
    ["-extract", key, "json", "-o", "-", path],
    { maxBuffer: 1024 * 1024, timeout: 10_000 }
  );
  return JSON.parse(stdout);
}

function parseJsonBuffer(buffer, label) {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function requirePlatform(value) {
  if (value !== "darwin" && value !== "linux" && value !== "win32") {
    throw new Error(
      "Enterprise package platform must be darwin, linux, or win32."
    );
  }
  return value;
}

function requireArchitecture(platform, value) {
  const allowed =
    platform === "darwin" ? ["arm64", "x64", "universal"] : ["x64"];
  if (!allowed.includes(value)) {
    throw new Error(`Enterprise ${platform} package architecture is invalid.`);
  }
  return value;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function parseCliArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new Error(
        "Enterprise package verifier expects --name value arguments."
      );
    }
    values.set(flag.slice(2), value);
  }
  return {
    architecture: values.get("arch"),
    distDirectory: values.get("dist"),
    expectedVersion: values.get("expected-version"),
    platform: values.get("platform")
  };
}

if (
  process.argv[1] &&
  basename(process.argv[1]) === basename(import.meta.filename)
) {
  validateEnterpriseDesktopPackageLayout(
    parseCliArguments(process.argv.slice(2))
  )
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(
        `[enterprise-package-layout] ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    });
}
