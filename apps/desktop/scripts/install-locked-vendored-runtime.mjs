import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function resolveNpmInvocation(
  platform = process.platform,
  environment = process.env
) {
  return platform === "win32"
    ? {
        argsPrefix: ["/d", "/s", "/c", "npm.cmd"],
        executable: environment.ComSpec || "cmd.exe"
      }
    : { argsPrefix: [], executable: "npm" };
}

export function copyValidatedVendoredRuntimeLock(input) {
  const lock = JSON.parse(readFileSync(input.source, "utf8"));
  validateVendoredRuntimeLock(lock, input.dependencies, input.label);
  copyFileSync(input.source, join(input.destination, "package-lock.json"));
}

export function validateVendoredRuntimeLock(lock, dependencies, label) {
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) {
    throw new Error(`${label} vendor lock must use lockfileVersion 3.`);
  }
  const rootDependencies = validateDependencyRecord(
    lock.packages[""].dependencies,
    `${label} vendor lock root dependencies`
  );
  if (
    JSON.stringify(rootDependencies) !==
    JSON.stringify(
      validateDependencyRecord(dependencies, `${label} runtime dependencies`)
    )
  ) {
    throw new Error(
      `${label} vendor lock dependencies do not match the runtime manifest.`
    );
  }
  for (const packageName of Object.keys(rootDependencies)) {
    const directPath = lockPathForDirectPackage(packageName);
    if (!lock.packages[directPath]) {
      throw new Error(
        `${label} vendor lock is missing direct package entry: ${directPath}.`
      );
    }
  }
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) {
      continue;
    }
    packageNameFromLockPath(path);
    if (
      typeof entry?.version !== "string" ||
      entry.version.trim() === "" ||
      !isValidSha512Integrity(entry?.integrity) ||
      typeof entry?.resolved !== "string" ||
      !entry.resolved.startsWith("https://registry.npmjs.org/")
    ) {
      throw new Error(
        `${label} vendor lock has an unpinned package entry: ${path}.`
      );
    }
    for (const field of runtimeDependencyFields) {
      validateDependencyRecord(
        entry[field],
        `${label} vendor lock ${path} ${field}`
      );
    }
    validateLockedPackageUrl(path, entry, label);
  }
}

export function installLockedVendoredRuntime(input) {
  const invocation = resolveNpmInvocation(input.platform, process.env);
  execFileSync(
    invocation.executable,
    [
      ...invocation.argsPrefix,
      "ci",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts"
    ],
    {
      cwd: input.cwd,
      env: {
        ...process.env,
        ...(input.targetCPU ? { npm_config_cpu: input.targetCPU } : {}),
        ...(input.targetOS ? { npm_config_os: input.targetOS } : {})
      },
      stdio: "inherit"
    }
  );
  verifyVendoredRuntimeInstall(input.cwd);
}

export function verifyVendoredRuntimeInstall(cwd) {
  const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
  validateVendoredRuntimeLock(
    lock,
    lock.packages?.[""]?.dependencies ?? {},
    "Vendored runtime"
  );
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path) {
      continue;
    }
    const expectedName = packageNameFromLockPath(path);
    const packageDirectory = join(cwd, ...path.split("/"));
    if (!existsSync(packageDirectory)) {
      continue;
    }
    const packageJsonPath = join(packageDirectory, "package.json");
    if (!existsSync(packageJsonPath)) {
      if (directoryContainsFiles(packageDirectory)) {
        throw new Error(`Locked npm package is missing package.json: ${path}.`);
      }
      continue;
    }
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    if (manifest.name !== expectedName || manifest.version !== entry.version) {
      throw new Error(
        `Locked npm package identity does not match ${path}@${entry.version}.`
      );
    }
    for (const field of runtimeDependencyFields) {
      const manifestDependencies = validateDependencyRecord(
        manifest[field],
        `Installed npm package ${path} ${field}`
      );
      const lockedDependencies = validateDependencyRecord(
        entry[field],
        `Locked npm package ${path} ${field}`
      );
      if (
        JSON.stringify(manifestDependencies) !==
        JSON.stringify(lockedDependencies)
      ) {
        throw new Error(
          `Locked npm package ${field} do not match ${path}@${entry.version}.`
        );
      }
    }
  }
  for (const packageName of Object.keys(
    lock.packages?.[""]?.dependencies ?? {}
  )) {
    const directPath = lockPathForDirectPackage(packageName);
    const packageJsonPath = join(cwd, ...directPath.split("/"), "package.json");
    if (!existsSync(packageJsonPath)) {
      throw new Error(
        `Locked npm install omitted required runtime package: ${packageName}.`
      );
    }
  }
}

function validateLockedPackageUrl(path, entry, label) {
  const expectedName = packageNameFromLockPath(path);
  const packageBasename = expectedName.split("/").at(-1);
  const expectedPathname = `/${expectedName}/-/${packageBasename}-${entry.version}.tgz`;
  let resolved;
  try {
    resolved = new URL(entry.resolved);
  } catch {
    throw new Error(
      `${label} vendor lock has an invalid package URL: ${path}.`
    );
  }
  if (
    resolved.origin !== "https://registry.npmjs.org" ||
    resolved.username ||
    resolved.password ||
    resolved.search ||
    resolved.hash ||
    decodeURIComponent(resolved.pathname) !== expectedPathname
  ) {
    throw new Error(
      `${label} vendor lock package URL does not match ${path}@${entry.version}.`
    );
  }
}

function packageNameFromLockPath(path) {
  if (typeof path !== "string" || path === "" || path.includes("\\")) {
    throw new Error(`Vendor lock has an unsupported package path: ${path}.`);
  }
  const segments = path.split("/");
  let index = 0;
  let packageName = "";
  while (index < segments.length) {
    if (segments[index] !== "node_modules") {
      throw new Error(`Vendor lock has an unsupported package path: ${path}.`);
    }
    index += 1;
    const first = segments[index];
    if (first?.startsWith("@")) {
      const second = segments[index + 1];
      if (!isValidPackageScope(first) || !isValidPackageComponent(second)) {
        throw new Error(
          `Vendor lock has an unsupported package path: ${path}.`
        );
      }
      packageName = `${first}/${second}`;
      index += 2;
    } else {
      if (!isValidPackageComponent(first)) {
        throw new Error(
          `Vendor lock has an unsupported package path: ${path}.`
        );
      }
      packageName = first;
      index += 1;
    }
  }
  return packageName;
}

function lockPathForDirectPackage(packageName) {
  const segments = String(packageName).split("/");
  const valid = packageName.startsWith("@")
    ? segments.length === 2 &&
      isValidPackageScope(segments[0]) &&
      isValidPackageComponent(segments[1])
    : segments.length === 1 && isValidPackageComponent(segments[0]);
  if (!valid) {
    throw new Error(`Unsupported runtime package name: ${packageName}.`);
  }
  return `node_modules/${packageName}`;
}

function isValidPackageScope(value) {
  return typeof value === "string" && /^@[a-z0-9][a-z0-9._~-]*$/u.test(value);
}

function isValidPackageComponent(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._~-]*$/u.test(value);
}

function isValidSha512Integrity(value) {
  if (typeof value !== "string") {
    return false;
  }
  const match = value.match(/^sha512-([A-Za-z0-9+/]+={0,2})$/u);
  if (!match) {
    return false;
  }
  const digest = Buffer.from(match[1], "base64");
  return digest.byteLength === 64 && digest.toString("base64") === match[1];
}

const runtimeDependencyFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies"
];

function validateDependencyRecord(value, label) {
  if (value === undefined) {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a dependency record.`);
  }
  for (const [name, version] of Object.entries(value)) {
    lockPathForDirectPackage(name);
    if (typeof version !== "string" || version.trim() === "") {
      throw new Error(`${label} has an invalid dependency: ${name}.`);
    }
  }
  return sortRecord(value);
}

function directoryContainsFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (directoryContainsFiles(join(root, entry.name))) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

function sortRecord(value) {
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) =>
      left.localeCompare(right, "en")
    )
  );
}
