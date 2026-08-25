#!/usr/bin/env node
// Vendors the Claude SDK sidecar source and production dependencies into
// apps/desktop/build/claude-sdk-sidecar so packaged desktop can launch it
// without relying on repository sources.
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  copyValidatedVendoredRuntimeLock,
  installLockedVendoredRuntime
} from "./install-locked-vendored-runtime.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = join(__dirname, "..");
const repoRoot = join(desktopDir, "..", "..");
const sidecarDir = join(repoRoot, "packages", "agent", "claude-sdk-sidecar");
const sourcePackage = JSON.parse(
  readFileSync(join(sidecarDir, "package.json"), "utf8")
);
const claudeSdkDependencyName = "@anthropic-ai/claude-agent-sdk";
const claudeSdkVersion = sourcePackage.dependencies?.[claudeSdkDependencyName];
const outDir = join(desktopDir, "build", "claude-sdk-sidecar");
const vendorLockPath = join(
  __dirname,
  "vendor-locks",
  "claude-sdk-sidecar",
  "package-lock.json"
);
const entryRelPath = join("src", "main.ts");

function log(msg) {
  process.stderr.write(`[vendor-claude-sdk-sidecar] ${msg}\n`);
}

export function resolveVendoredClaudeSidecarSourceFiles(files) {
  if (!Array.isArray(files)) {
    throw new Error("Claude SDK sidecar package files must be an array.");
  }

  const runtimeFiles = [
    ...new Set(
      files.filter(
        (file) =>
          typeof file === "string" &&
          /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ts$/u.test(file) &&
          !/\.(?:spec|test)\.ts$/u.test(file)
      )
    )
  ].sort();
  if (!runtimeFiles.includes("src/main.ts")) {
    throw new Error(
      "Claude SDK sidecar package files must include src/main.ts."
    );
  }
  return runtimeFiles;
}

export function resolveClaudeSdkPlatformPackageNames(targetOS, targetCPUs) {
  const normalizedOS = String(targetOS ?? "").trim();
  const supportedOS = new Set(["darwin", "linux", "win32"]);
  if (!supportedOS.has(normalizedOS)) {
    throw new Error(`Unsupported Claude SDK target OS: ${normalizedOS}`);
  }
  if (!Array.isArray(targetCPUs) || targetCPUs.length === 0) {
    throw new Error("Claude SDK target CPU list is required.");
  }
  const normalizedCPUs = [
    ...new Set(targetCPUs.map((value) => String(value).trim()))
  ];
  if (normalizedCPUs.some((value) => value !== "arm64" && value !== "x64")) {
    throw new Error("Unsupported Claude SDK target CPU.");
  }
  return normalizedCPUs
    .sort()
    .map((cpu) => `@anthropic-ai/claude-agent-sdk-${normalizedOS}-${cpu}`);
}

export function vendorClaudeSdkSidecar() {
  if (typeof claudeSdkVersion !== "string" || !claudeSdkVersion.trim()) {
    throw new Error("Claude SDK sidecar dependency version is required.");
  }
  const targetOS =
    process.env.TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS?.trim() || process.platform;
  const targetCPUs = (
    process.env.TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS?.split(",") ?? [
      process.arch
    ]
  ).filter((value) => value.trim());
  const platformPackages = resolveClaudeSdkPlatformPackageNames(
    targetOS,
    targetCPUs
  );
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const relativePath of resolveVendoredClaudeSidecarSourceFiles(
    sourcePackage.files
  )) {
    const source = join(sidecarDir, relativePath);
    const destination = join(outDir, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
  }

  writeRuntimeManifest(outDir);
  copyValidatedVendoredRuntimeLock({
    dependencies: sourcePackage.dependencies ?? {},
    destination: outDir,
    label: "Claude SDK sidecar",
    source: vendorLockPath
  });

  log(`installing locked production dependencies into ${outDir}`);
  const [primaryPlatformPackage, ...additionalPlatformPackages] =
    platformPackages;
  const primaryCPU = primaryPlatformPackage.slice(
    primaryPlatformPackage.lastIndexOf("-") + 1
  );
  installLockedVendoredRuntime({
    cwd: outDir,
    targetCPU: primaryCPU,
    targetOS
  });
  for (const platformPackage of additionalPlatformPackages) {
    const cpu = platformPackage.slice(platformPackage.lastIndexOf("-") + 1);
    const stagingDirectory = mkdtempSync(
      join(tmpdir(), "tutti-claude-sdk-platform-")
    );
    try {
      writeRuntimeManifest(stagingDirectory);
      copyValidatedVendoredRuntimeLock({
        dependencies: sourcePackage.dependencies ?? {},
        destination: stagingDirectory,
        label: "Claude SDK sidecar",
        source: vendorLockPath
      });
      installLockedVendoredRuntime({
        cwd: stagingDirectory,
        targetCPU: cpu,
        targetOS
      });
      const source = join(stagingDirectory, "node_modules", platformPackage);
      const destination = join(outDir, "node_modules", platformPackage);
      assertClaudePlatformPackageMaterialized(source, platformPackage);
      cpSync(source, destination, { recursive: true });
    } finally {
      rmSync(stagingDirectory, { force: true, recursive: true });
    }
  }

  const installedPlatformPackages = normalizeClaudeSdkPlatformPackages(
    join(outDir, "node_modules", "@anthropic-ai"),
    platformPackages
  );
  if (
    installedPlatformPackages.length !== platformPackages.length ||
    platformPackages.some(
      (packageName, index) => installedPlatformPackages[index] !== packageName
    )
  ) {
    throw new Error(
      `Claude SDK platform packages do not match ${targetOS}/${targetCPUs.join(",")}.`
    );
  }

  const entry = join(outDir, entryRelPath);
  if (!existsSync(entry)) {
    throw new Error(`Expected vendored sidecar entry not found: ${entry}`);
  }
  log(`OK: vendored entry at ${entry}`);
}

export function normalizeClaudeSdkPlatformPackages(
  platformRoot,
  expectedPlatformPackages
) {
  const expectedNames = new Set(
    expectedPlatformPackages.map((packageName) =>
      packageName.replace(/^@anthropic-ai\//u, "")
    )
  );
  for (const entry of readdirSync(platformRoot, { withFileTypes: true })) {
    if (!/^claude-agent-sdk-(?:darwin|linux|win32)-/u.test(entry.name)) {
      continue;
    }
    const path = join(platformRoot, entry.name);
    if (!entry.isDirectory()) {
      throw new Error(
        `Claude SDK platform package is not a directory: ${path}`
      );
    }
    if (expectedNames.has(entry.name)) {
      assertClaudePlatformPackageMaterialized(
        path,
        `@anthropic-ai/${entry.name}`
      );
      continue;
    }
    // npm may materialize incompatible optional packages as empty placeholders,
    // and Linux may install both glibc and musl variants. The package target is
    // explicit, so prune every other locked native package before packaging.
    rmSync(path, { force: true, recursive: true });
  }
  return readdirSync(platformRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^claude-agent-sdk-(?:darwin|linux|win32)-/u.test(entry.name)
    )
    .map((entry) => `@anthropic-ai/${entry.name}`)
    .sort();
}

function assertClaudePlatformPackageMaterialized(path, packageName) {
  const executableName = packageName.includes("-win32-")
    ? "claude.exe"
    : "claude";
  for (const requiredPath of ["package.json", executableName]) {
    const file = join(path, requiredPath);
    if (
      !existsSync(file) ||
      !statSync(file).isFile() ||
      statSync(file).size === 0
    ) {
      throw new Error(
        `Locked Claude SDK install did not materialize ${packageName}/${requiredPath}.`
      );
    }
  }
}

function writeRuntimeManifest(directory) {
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify(
      {
        name: "tutti-vendored-claude-sdk-sidecar",
        private: true,
        version: sourcePackage.version,
        type: "module",
        dependencies: sourcePackage.dependencies ?? {}
      },
      null,
      2
    ) + "\n"
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  vendorClaudeSdkSidecar();
}
