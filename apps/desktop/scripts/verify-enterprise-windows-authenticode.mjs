#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import {
  basename,
  extname,
  isAbsolute,
  join,
  parse,
  resolve,
  win32
} from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  resolveEnterpriseWindowsPackageLayout,
  validateEnterpriseDesktopPackageLayout
} from "./verify-enterprise-package-layout.mjs";
import { normalizeExpectedVersion } from "./enterprise-package-layout-paths.mjs";

const execFileAsync = promisify(execFile);

export const enterpriseWindowsAuthenticodeEvidenceSchemaVersion = 1;
export const enterpriseWindowsAuthenticodeEvidenceScope =
  "enterprise-windows-authenticode";

const evidenceByteLimit = 64 * 1024;
const evidenceCollectionTimeoutMs = 150_000;
const subjectCharacterLimit = 512;
const subjectByteLimit = 2 * 1024;
const passwordCharacterLimit = 4 * 1024;
const expectedArtifactRoles = Object.freeze(["main", "elevate", "installer"]);
const topLevelEvidenceKeys = Object.freeze([
  "artifacts",
  "schemaVersion",
  "scope"
]);
const artifactEvidenceKeys = Object.freeze([
  "role",
  "signatureType",
  "signerChainBuilt",
  "signerChainStatusCount",
  "signerHasCodeSigningEku",
  "signerSubject",
  "signerThumbprint",
  "status",
  "timestampCertificatePresent",
  "timestampChainBuilt",
  "timestampChainStatusCount",
  "timestampHasTimeStampingEku"
]);
const powershellArtifactEnvironmentNames = Object.freeze({
  elevate: "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_ELEVATE",
  installer: "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_INSTALLER",
  main: "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_MAIN"
});

/**
 * Validate only the native signing environment and return non-sensitive proof.
 * The certificate path, password, thumbprint, and subject never leave the
 * internal configuration object used by the verifier.
 */
export async function validateEnterpriseWindowsAuthenticodeEnvironment(
  input = {}
) {
  await readSigningEnvironment(input);
  if (input.platform === undefined) {
    await resolveTrustedPowerShellRuntime(input.environment ?? process.env);
  }
  return Object.freeze({
    architecture: "x64",
    certificateSource: "local-pfx",
    ready: true,
    schemaVersion: enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
    scope: `${enterpriseWindowsAuthenticodeEvidenceScope}-environment`
  });
}

/**
 * Validate already-collected PowerShell evidence. This pure seam is also used
 * by repository tests so malformed or adversarial evidence can be exercised
 * without weakening the native Windows verification path.
 */
export function validateEnterpriseWindowsAuthenticodeEvidence(
  evidenceInput,
  expectedIdentity
) {
  const expected = validateExpectedIdentity(expectedIdentity);
  const evidence = parseBoundedEvidence(evidenceInput);
  requirePlainRecord(evidence, "Authenticode evidence");
  requireExactKeys(evidence, topLevelEvidenceKeys, "Authenticode evidence");
  if (
    evidence.schemaVersion !==
      enterpriseWindowsAuthenticodeEvidenceSchemaVersion ||
    evidence.scope !== enterpriseWindowsAuthenticodeEvidenceScope ||
    !Array.isArray(evidence.artifacts) ||
    evidence.artifacts.length !== expectedArtifactRoles.length
  ) {
    throw new Error("Authenticode evidence has an unsupported schema.");
  }

  for (let index = 0; index < expectedArtifactRoles.length; index += 1) {
    const artifact = evidence.artifacts[index];
    const expectedRole = expectedArtifactRoles[index];
    requirePlainRecord(artifact, "Authenticode artifact evidence");
    requireExactKeys(
      artifact,
      artifactEvidenceKeys,
      "Authenticode artifact evidence"
    );
    if (artifact.role !== expectedRole) {
      throw new Error("Authenticode evidence has invalid artifact roles.");
    }
    if (artifact.status !== "Valid") {
      throw new Error(
        `Enterprise ${expectedRole} signature is not Authenticode-valid.`
      );
    }
    if (artifact.signatureType !== "Authenticode") {
      throw new Error(
        `Enterprise ${expectedRole} signature is not embedded Authenticode.`
      );
    }
    if (
      artifact.signerThumbprint !== expected.signerThumbprint ||
      artifact.signerSubject !== expected.signerSubject
    ) {
      throw new Error(
        `Enterprise ${expectedRole} signer does not match the fixed identity.`
      );
    }
    if (artifact.signerHasCodeSigningEku !== true) {
      throw new Error(
        `Enterprise ${expectedRole} signer lacks the code-signing EKU.`
      );
    }
    requireCleanChain(
      artifact.signerChainBuilt,
      artifact.signerChainStatusCount,
      `Enterprise ${expectedRole} signer`
    );
    if (
      artifact.timestampCertificatePresent !== true ||
      artifact.timestampHasTimeStampingEku !== true
    ) {
      throw new Error(
        `Enterprise ${expectedRole} signature lacks a trusted timestamp certificate.`
      );
    }
    requireCleanChain(
      artifact.timestampChainBuilt,
      artifact.timestampChainStatusCount,
      `Enterprise ${expectedRole} timestamp`
    );
  }

  // Deliberately omit all certificate metadata and local paths from results.
  return Object.freeze({
    artifactCount: expectedArtifactRoles.length,
    artifacts: expectedArtifactRoles,
    schemaVersion: enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
    scope: enterpriseWindowsAuthenticodeEvidenceScope,
    verified: true
  });
}

export async function verifyEnterpriseWindowsAuthenticode(input = {}) {
  const expectedIdentity = readExpectedSignerIdentity(
    input.environment ?? process.env
  );
  const platform = input.platform ?? process.platform;
  const architecture = input.architecture ?? process.arch;
  if (platform !== "win32" || architecture !== "x64") {
    throw new Error(
      "Enterprise Windows signing verification requires native win32/x64."
    );
  }
  const expectedVersion = normalizeExpectedVersion(input.expectedVersion);
  const layout = await resolveEnterpriseWindowsPackageLayout({
    distDirectory: input.distDirectory,
    expectedVersion
  });
  const artifacts = await readArtifactPaths(
    layout.authenticodePaths,
    input.platform
  );
  const beforeFingerprint = await fingerprintEnterpriseWindowsLayout(layout);
  await validateEnterpriseDesktopPackageLayout({
    architecture: "x64",
    distDirectory: input.distDirectory,
    expectedVersion,
    platform: "win32"
  });
  const powershellRuntime = await resolveTrustedPowerShellRuntime(
    input.environment ?? process.env
  );
  const powershellScript = fileURLToPath(
    new URL("./read-enterprise-windows-authenticode.ps1", import.meta.url)
  );
  const childEnvironment = buildEnterpriseWindowsPowerShellChildEnvironment({
    artifacts,
    environment: input.environment ?? process.env,
    systemRoot: powershellRuntime.systemRoot
  });

  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      powershellRuntime.executablePath,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        powershellScript
      ],
      {
        encoding: "utf8",
        env: childEnvironment,
        maxBuffer: evidenceByteLimit,
        timeout: evidenceCollectionTimeoutMs,
        windowsHide: true
      }
    ));
  } catch {
    throw new Error("Windows Authenticode evidence collection failed.");
  }

  const evidence = validateEnterpriseWindowsAuthenticodeEvidence(stdout, {
    signerSubject: expectedIdentity.signerSubject,
    signerThumbprint: expectedIdentity.signerThumbprint
  });
  const afterFingerprint = await fingerprintEnterpriseWindowsLayout(layout);
  assertMatchingFingerprints(beforeFingerprint, afterFingerprint);
  return evidence;
}

export function buildEnterpriseWindowsPowerShellChildEnvironment(input = {}) {
  const environment = input.environment ?? {};
  const artifacts = input.artifacts ?? {};
  const systemRoot = input.systemRoot;
  if (
    typeof systemRoot !== "string" ||
    !win32.isAbsolute(systemRoot) ||
    systemRoot !== win32.resolve(systemRoot)
  ) {
    throw new Error("Trusted Windows PowerShell root is invalid.");
  }
  const powershellRoot = win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0"
  );
  const childEnvironment = {
    PATH: `${win32.join(systemRoot, "System32")};${powershellRoot}`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PSModulePath: win32.join(powershellRoot, "Modules"),
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    [powershellArtifactEnvironmentNames.elevate]: artifacts.elevate,
    [powershellArtifactEnvironmentNames.installer]: artifacts.installer,
    [powershellArtifactEnvironmentNames.main]: artifacts.main
  };
  for (const name of [
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "USERPROFILE"
  ]) {
    if (typeof environment[name] === "string" && environment[name]) {
      childEnvironment[name] = environment[name];
    }
  }
  return childEnvironment;
}

async function resolveTrustedPowerShellRuntime(environment) {
  const systemRoot = requireEnvironmentString(
    environment.SystemRoot ?? environment.WINDIR,
    "SystemRoot"
  );
  if (
    !win32.isAbsolute(systemRoot) ||
    systemRoot !== win32.resolve(systemRoot) ||
    /^(?:\\\\|\/\/)/u.test(systemRoot)
  ) {
    throw new Error("Trusted Windows PowerShell root is invalid.");
  }
  const powershellRoot = win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0"
  );
  const executablePath = win32.join(powershellRoot, "powershell.exe");
  await assertCanonicalLocalFile(executablePath, {
    extensions: [".exe"],
    label: "Trusted Windows PowerShell",
    platform: "win32"
  });
  await assertCanonicalLocalDirectory(win32.join(powershellRoot, "Modules"), {
    label: "Trusted Windows PowerShell module root",
    platform: "win32"
  });
  for (const moduleName of [
    "Microsoft.PowerShell.Management",
    "Microsoft.PowerShell.Security",
    "Microsoft.PowerShell.Utility"
  ]) {
    await assertCanonicalLocalFile(
      win32.join(powershellRoot, "Modules", moduleName, `${moduleName}.psd1`),
      {
        extensions: [".psd1"],
        label: "Trusted Windows PowerShell module",
        platform: "win32"
      }
    );
  }
  return { executablePath, systemRoot };
}

async function readSigningEnvironment(input) {
  const platform = input.platform ?? process.platform;
  const architecture = input.architecture ?? process.arch;
  if (platform !== "win32" || architecture !== "x64") {
    throw new Error(
      "Enterprise Windows signing verification requires native win32/x64."
    );
  }
  const environment = input.environment ?? process.env;
  const certificatePath = requireEnvironmentString(
    environment.WIN_CSC_LINK,
    "WIN_CSC_LINK"
  );
  const password = requireEnvironmentString(
    environment.WIN_CSC_KEY_PASSWORD,
    "WIN_CSC_KEY_PASSWORD",
    { preserveWhitespace: true }
  );
  if (
    password.trim().length === 0 ||
    password !== password.trim() ||
    password.length > passwordCharacterLimit ||
    password.includes("\0")
  ) {
    throw new Error("WIN_CSC_KEY_PASSWORD is invalid.");
  }
  const { signerSubject, signerThumbprint } =
    readExpectedSignerIdentity(environment);
  await assertCanonicalLocalFile(certificatePath, {
    extensions: [".p12", ".pfx"],
    label: "Windows signing certificate",
    platform
  });
  return { certificatePath, password, signerSubject, signerThumbprint };
}

function readExpectedSignerIdentity(environment) {
  const signerThumbprint = requireEnvironmentString(
    environment.TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1,
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1"
  );
  if (!/^[0-9A-F]{40}$/u.test(signerThumbprint)) {
    throw new Error(
      "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1 must be canonical uppercase SHA-1."
    );
  }
  const signerSubject = requireEnvironmentString(
    environment.TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT,
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT"
  );
  validateSignerSubject(signerSubject);
  return { signerSubject, signerThumbprint };
}

async function readArtifactPaths(input, platform = process.platform) {
  requirePlainRecord(input, "Enterprise Authenticode artifact paths");
  requireExactKeys(input, expectedArtifactRoles, "Enterprise artifact paths");
  const result = {};
  const distinctPaths = new Set();
  for (const role of expectedArtifactRoles) {
    const artifactPath = input[role];
    await assertCanonicalLocalFile(artifactPath, {
      extensions: [".exe"],
      label: `Enterprise ${role} executable`,
      platform
    });
    if (distinctPaths.has(artifactPath)) {
      throw new Error(
        "Enterprise Authenticode artifact paths must be distinct."
      );
    }
    distinctPaths.add(artifactPath);
    result[role] = artifactPath;
  }
  return Object.freeze(result);
}

async function fingerprintEnterpriseWindowsLayout(layout) {
  const paths = {
    asar: layout.asarPath,
    blockmap: layout.blockmapPath,
    elevate: layout.elevateExecutablePath,
    installer: layout.installerPath,
    main: layout.executablePath
  };
  const fingerprints = {};
  for (const [role, path] of Object.entries(paths)) {
    const hash = createHash("sha256");
    let byteLength = 0;
    try {
      for await (const chunk of createReadStream(path)) {
        byteLength += chunk.byteLength;
        hash.update(chunk);
      }
    } catch {
      throw new Error("Enterprise Windows package fingerprinting failed.");
    }
    fingerprints[role] = `${byteLength}:${hash.digest("hex")}`;
  }
  return fingerprints;
}

function assertMatchingFingerprints(before, after) {
  const roles = Object.keys(before).sort();
  if (
    roles.length !== Object.keys(after).length ||
    roles.some((role) => before[role] !== after[role])
  ) {
    throw new Error("Enterprise Windows package changed during verification.");
  }
}

async function assertCanonicalLocalFile(filePath, options) {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    !isAbsolute(filePath) ||
    resolve(filePath) !== filePath ||
    isNetworkOrDevicePath(filePath, options.platform) ||
    !options.extensions.includes(extname(filePath).toLowerCase())
  ) {
    throw new Error(`${options.label} must be a canonical local file.`);
  }

  try {
    const root = parse(filePath).root;
    const segments = filePath
      .slice(root.length)
      .split(/[\\/]/u)
      .filter(Boolean);
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      const details = await lstat(current);
      if (details.isSymbolicLink()) {
        throw new Error("unsafe-link");
      }
    }
    const [canonicalPath, details] = await Promise.all([
      realpath(filePath),
      stat(filePath)
    ]);
    if (canonicalPath !== filePath || !details.isFile() || details.size <= 0) {
      throw new Error("unsafe-file");
    }
  } catch {
    throw new Error(
      `${options.label} must be a non-empty canonical file without links or reparse redirection.`
    );
  }
}

async function assertCanonicalLocalDirectory(directoryPath, options) {
  if (
    typeof directoryPath !== "string" ||
    directoryPath.length === 0 ||
    directoryPath.includes("\0") ||
    !isAbsolute(directoryPath) ||
    resolve(directoryPath) !== directoryPath ||
    isNetworkOrDevicePath(directoryPath, options.platform)
  ) {
    throw new Error(`${options.label} must be a canonical local directory.`);
  }

  try {
    const root = parse(directoryPath).root;
    const segments = directoryPath
      .slice(root.length)
      .split(/[\\/]/u)
      .filter(Boolean);
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      const details = await lstat(current);
      if (details.isSymbolicLink()) {
        throw new Error("unsafe-link");
      }
    }
    const [canonicalPath, details] = await Promise.all([
      realpath(directoryPath),
      stat(directoryPath)
    ]);
    if (canonicalPath !== directoryPath || !details.isDirectory()) {
      throw new Error("unsafe-directory");
    }
  } catch {
    throw new Error(
      `${options.label} must be a canonical directory without links or reparse redirection.`
    );
  }
}

function isNetworkOrDevicePath(filePath, platform) {
  if (platform !== "win32") {
    return false;
  }
  return /^(?:\\\\|\/\/)/u.test(filePath);
}

function validateExpectedIdentity(expectedIdentity) {
  requirePlainRecord(expectedIdentity, "Expected signer identity");
  requireExactKeys(
    expectedIdentity,
    ["signerSubject", "signerThumbprint"],
    "Expected signer identity"
  );
  if (
    typeof expectedIdentity.signerThumbprint !== "string" ||
    !/^[0-9A-F]{40}$/u.test(expectedIdentity.signerThumbprint)
  ) {
    throw new Error("Expected signer thumbprint is invalid.");
  }
  if (typeof expectedIdentity.signerSubject !== "string") {
    throw new Error("Expected signer subject is invalid.");
  }
  validateSignerSubject(expectedIdentity.signerSubject);
  return expectedIdentity;
}

function validateSignerSubject(value) {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    value.length > subjectCharacterLimit ||
    Buffer.byteLength(value, "utf8") > subjectByteLimit ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  ) {
    throw new Error("Expected Windows signer subject is invalid.");
  }
}

function parseBoundedEvidence(input) {
  let serialized;
  if (typeof input === "string" || Buffer.isBuffer(input)) {
    if (Buffer.byteLength(input) > evidenceByteLimit) {
      throw new Error("Authenticode evidence exceeds the size limit.");
    }
    serialized = input.toString();
  } else {
    try {
      assertPlainJsonData(input);
      serialized = JSON.stringify(input);
    } catch {
      throw new Error("Authenticode evidence is malformed.");
    }
    if (
      typeof serialized !== "string" ||
      Buffer.byteLength(serialized) > evidenceByteLimit
    ) {
      throw new Error("Authenticode evidence exceeds the size limit.");
    }
  }
  try {
    return JSON.parse(serialized);
  } catch {
    throw new Error("Authenticode evidence is malformed.");
  }
}

function assertPlainJsonData(value, seen = new Set(), depth = 0) {
  if (depth > 32) {
    throw new Error("Authenticode evidence is malformed.");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (typeof value !== "object" || seen.has(value)) {
    throw new Error("Authenticode evidence is malformed.");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        Object.keys(value).length !== value.length ||
        !value.every((_entry, index) => Object.hasOwn(value, index))
      ) {
        throw new Error("Authenticode evidence is malformed.");
      }
    } else {
      requirePlainRecord(value, "Authenticode evidence value");
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || key === "toJSON") {
        throw new Error("Authenticode evidence is malformed.");
      }
      if (
        Array.isArray(value) &&
        key !== "length" &&
        !/^(?:0|[1-9][0-9]*)$/u.test(key)
      ) {
        throw new Error("Authenticode evidence is malformed.");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        key !== "length" &&
        (!descriptor?.enumerable || !("value" in descriptor))
      ) {
        throw new Error("Authenticode evidence is malformed.");
      }
      if (key !== "length") {
        assertPlainJsonData(descriptor.value, seen, depth + 1);
      }
    }
  } finally {
    seen.delete(value);
  }
}

function requireCleanChain(built, statusCount, label) {
  if (built !== true || statusCount !== 0) {
    throw new Error(`${label} certificate chain is not clean.`);
  }
}

function requireEnvironmentString(value, name, options = {}) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    (!options.preserveWhitespace && value !== value.trim())
  ) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function requirePlainRecord(value, label) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error(`${label} must be an object.`);
  }
}

function requireExactKeys(value, expectedKeys, label) {
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw new Error(`${label} has unexpected fields.`);
  }
}

function parseCliArguments(argv) {
  const result = {};
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (seen.has(flag)) {
      throw new Error("Duplicate verifier argument.");
    }
    seen.add(flag);
    if (flag === "--validate-environment") {
      result.validateEnvironment = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error("Verifier arguments require values.");
    }
    index += 1;
    if (flag === "--arch") {
      result.architecture = value;
    } else if (flag === "--dist") {
      result.distDirectory = value;
    } else if (flag === "--expected-version") {
      result.expectedVersion = value;
    } else {
      throw new Error("Unsupported verifier argument.");
    }
  }
  if (result.architecture !== "x64") {
    throw new Error("Verifier requires --arch x64.");
  }
  if (
    result.validateEnvironment &&
    (result.distDirectory !== undefined || result.expectedVersion !== undefined)
  ) {
    throw new Error("Environment validation does not accept package inputs.");
  }
  if (
    !result.validateEnvironment &&
    (result.distDirectory === undefined || result.expectedVersion === undefined)
  ) {
    throw new Error("Package verification requires dist and version inputs.");
  }
  return result;
}

if (
  process.argv[1] &&
  basename(process.argv[1]) === basename(import.meta.filename)
) {
  let input;
  try {
    input = parseCliArguments(process.argv.slice(2));
  } catch {
    process.stderr.write(
      "[enterprise-windows-authenticode] invalid verifier invocation.\n"
    );
    process.exitCode = 1;
  }
  if (input) {
    const operation = input.validateEnvironment
      ? validateEnterpriseWindowsAuthenticodeEnvironment({
          architecture: input.architecture
        })
      : verifyEnterpriseWindowsAuthenticode({
          architecture: input.architecture,
          distDirectory: input.distDirectory,
          expectedVersion: input.expectedVersion
        });
    operation
      .then((result) => {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      })
      .catch(() => {
        process.stderr.write(
          "[enterprise-windows-authenticode] verification failed.\n"
        );
        process.exitCode = 1;
      });
  }
}
