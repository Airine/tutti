import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  assertDirectory,
  assertNonEmptyFile,
  assertPathChainWithoutSymlinks,
  normalizeExpectedVersion,
  resolveRequiredPath
} from "./enterprise-package-layout-paths.mjs";

const enterpriseLinuxExecutableName = "TuttiEnterprise";
const elfIdentityBytes = 20;
const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const elfMachineX86_64 = 62;

export async function resolveEnterpriseLinuxPackageLayout(input) {
  const distDirectory = resolveRequiredPath(input?.distDirectory, "dist");
  const expectedVersion = normalizeExpectedVersion(input?.expectedVersion);
  await assertDirectory(distDirectory, "Enterprise dist directory");

  const expectedAppImageName = `Tutti-Enterprise-${expectedVersion}-linux-x86_64.AppImage`;
  const appImageEntries = (
    await readdir(distDirectory, { withFileTypes: true })
  )
    .filter((entry) => entry.name.endsWith(".AppImage"))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (
    appImageEntries.length !== 1 ||
    appImageEntries[0].name !== expectedAppImageName
  ) {
    throw new Error(
      `Expected one Enterprise Linux AppImage named ${expectedAppImageName}, found ${appImageEntries.length}.`
    );
  }

  const appImagePath = join(distDirectory, expectedAppImageName);
  const packageRoot = join(distDirectory, "linux-unpacked");
  const resourcesDirectory = join(packageRoot, "resources");
  const executablePath = join(packageRoot, enterpriseLinuxExecutableName);
  const asarPath = join(resourcesDirectory, "app.asar");
  const criticalPaths = Object.freeze([
    appImagePath,
    packageRoot,
    resourcesDirectory,
    executablePath,
    asarPath
  ]);

  for (const path of criticalPaths) {
    await assertPathChainWithoutSymlinks(distDirectory, path);
  }
  await assertDirectory(packageRoot, "Enterprise package root");
  await assertDirectory(resourcesDirectory, "Enterprise resources");
  await assertNonEmptyFile(appImagePath, "Enterprise Linux AppImage");
  await assertNonEmptyFile(executablePath, "Enterprise executable");
  await assertNonEmptyFile(asarPath, "Enterprise ASAR");

  return Object.freeze({
    appImagePath,
    asarPath,
    criticalPaths,
    executablePath,
    packageRoot,
    resourcesDirectory
  });
}

export async function validateEnterpriseLinuxPackage(layout) {
  const [appImageElf, executableElf] = await Promise.all([
    inspectLinuxX64ElfFile(layout.appImagePath, "Enterprise Linux AppImage"),
    inspectLinuxX64ElfFile(layout.executablePath, "Enterprise executable")
  ]);
  return Object.freeze({ appImageElf, executableElf });
}

export async function inspectLinuxX64ElfFile(path, label) {
  await assertNonEmptyFile(path, label);
  const details = await lstat(path);
  if ((details.mode & 0o111) === 0) {
    throw new Error(`${label} must be executable.`);
  }

  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(elfIdentityBytes);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const elfType = header.readUInt16LE(16);
    if (
      bytesRead !== header.length ||
      !header.subarray(0, elfMagic.length).equals(elfMagic) ||
      header[4] !== 2 ||
      header[5] !== 1 ||
      header[6] !== 1 ||
      (elfType !== 2 && elfType !== 3) ||
      header.readUInt16LE(18) !== elfMachineX86_64
    ) {
      throw new Error(`${label} must be an ELF64 little-endian x86-64 image.`);
    }
    return Object.freeze({
      architecture: "x86_64",
      class: "ELF64",
      endianness: "little",
      type: elfType === 2 ? "executable" : "shared-object"
    });
  } finally {
    await handle.close();
  }
}
