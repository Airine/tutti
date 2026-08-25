import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  assertDirectory,
  assertMissing,
  assertNonEmptyFile,
  assertPathChainWithoutSymlinks,
  normalizeExpectedVersion,
  resolveRequiredPath
} from "./enterprise-package-layout-paths.mjs";
import {
  inspectWindowsPEFile,
  verifyWindowsAmd64PEFile
} from "./verify-windows-pe.mjs";
import { validateWindowsBlockmap } from "../../../tools/scripts/smoke-windows-desktop-package.mjs";

export const enterpriseWindowsExecutableName = "TuttiEnterprise";

export async function resolveEnterpriseWindowsPackageLayout(input) {
  const distDirectory = resolveRequiredPath(input?.distDirectory, "dist");
  const expectedVersion = normalizeExpectedVersion(input?.expectedVersion);
  await assertDirectory(distDirectory, "Enterprise dist directory");

  const packageRoot = join(distDirectory, "win-unpacked");
  const resourcesDirectory = join(packageRoot, "resources");
  const executablePath = join(
    packageRoot,
    `${enterpriseWindowsExecutableName}.exe`
  );
  const elevateExecutablePath = join(resourcesDirectory, "elevate.exe");
  const installerPattern = new RegExp(
    `^Tutti-Enterprise-${escapeRegExp(expectedVersion)}-win-x64\\.exe$`,
    "u"
  );
  const installers = (await readdir(distDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && installerPattern.test(entry.name))
    .map((entry) => join(distDirectory, entry.name));
  if (installers.length !== 1) {
    throw new Error(
      `Expected one Enterprise Windows installer, found ${installers.length}.`
    );
  }
  const installerPath = installers[0];
  const blockmapPath = `${installerPath}.blockmap`;
  await assertMissing(join(distDirectory, "latest.yml"));
  const asarPath = join(resourcesDirectory, "app.asar");
  const criticalPaths = Object.freeze([
    packageRoot,
    resourcesDirectory,
    executablePath,
    elevateExecutablePath,
    asarPath,
    installerPath,
    blockmapPath
  ]);
  for (const path of criticalPaths) {
    await assertPathChainWithoutSymlinks(distDirectory, path);
  }
  await assertDirectory(packageRoot, "Enterprise package root");
  await assertDirectory(resourcesDirectory, "Enterprise resources");
  await assertNonEmptyFile(executablePath, "Enterprise executable");
  await assertNonEmptyFile(
    elevateExecutablePath,
    "Enterprise Windows elevate helper"
  );
  await assertNonEmptyFile(asarPath, "Enterprise ASAR");
  await assertNonEmptyFile(installerPath, "Enterprise Windows installer");
  await assertNonEmptyFile(
    blockmapPath,
    "Enterprise Windows installer blockmap"
  );

  return Object.freeze({
    asarPath,
    blockmapPath,
    criticalPaths,
    elevateExecutablePath,
    executablePath,
    installerPath,
    packageRoot,
    resourcesDirectory,
    authenticodePaths: Object.freeze({
      elevate: elevateExecutablePath,
      installer: installerPath,
      main: executablePath
    })
  });
}

export async function validateEnterpriseWindowsPackage(layout) {
  await assertNonEmptyFile(
    layout.installerPath,
    "Enterprise Windows installer"
  );
  await assertNonEmptyFile(
    layout.blockmapPath,
    "Enterprise Windows installer blockmap"
  );
  const executablePE = verifyWindowsAmd64PEFile(layout.executablePath);
  const elevatePE = inspectWindowsBootstrapPE(
    layout.elevateExecutablePath,
    "Enterprise Windows elevate helper"
  );
  const installerPE = inspectWindowsBootstrapPE(
    layout.installerPath,
    "Enterprise Windows installer"
  );
  const blockmap = await validateWindowsBlockmap(
    layout.blockmapPath,
    layout.installerPath
  );
  return Object.freeze({ blockmap, elevatePE, executablePE, installerPE });
}

function inspectWindowsBootstrapPE(path, label) {
  let result;
  try {
    result = inspectWindowsPEFile(path);
  } catch {
    throw new Error(
      `${label} is not a supported i386 PE32 or AMD64 PE32+ image.`
    );
  }
  if (
    !(
      (result.architecture === "i386" && result.format === "PE32") ||
      (result.architecture === "amd64" && result.format === "PE32+")
    )
  ) {
    throw new Error(
      `${label} is not a supported i386 PE32 or AMD64 PE32+ image.`
    );
  }
  return result;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
