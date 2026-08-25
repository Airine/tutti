import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export function resolveWindowsSmokeOutputDirectoryWithin(allowedRoot, value) {
  const outputDirectory = resolve(value);
  const relativePath = relative(allowedRoot, outputDirectory);
  if (
    !relativePath ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath) ||
    dirname(relativePath) !== "."
  ) {
    throw new Error(
      "Windows desktop package smoke evidence must stay under the workspace .tmp directory."
    );
  }
  return outputDirectory;
}

export async function assertWindowsSmokeOutputDirectorySafe(outputDirectory) {
  const allowedRoot = dirname(outputDirectory);
  await mkdir(allowedRoot, { recursive: true });
  const rootDetails = await lstat(allowedRoot);
  if (!rootDetails.isDirectory() || rootDetails.isSymbolicLink()) {
    throw new Error("Windows desktop package smoke .tmp root is not safe.");
  }
  try {
    const outputDetails = await lstat(outputDirectory);
    if (!outputDetails.isDirectory() || outputDetails.isSymbolicLink()) {
      throw new Error(
        "Windows desktop package smoke evidence path is not a regular directory."
      );
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
}

export async function assertWindowsPackagePathsSafe(
  distDirectory,
  installerPath
) {
  if (dirname(installerPath) !== distDirectory) {
    throw new Error(
      "Windows x64 installer must be a direct child of the validated dist directory."
    );
  }
  const [distDetails, installerDetails, canonicalDist, canonicalInstaller] =
    await Promise.all([
      lstat(distDirectory),
      lstat(installerPath),
      realpath(distDirectory),
      realpath(installerPath)
    ]);
  if (
    !distDetails.isDirectory() ||
    distDetails.isSymbolicLink() ||
    !installerDetails.isFile() ||
    installerDetails.isSymbolicLink() ||
    dirname(canonicalInstaller) !== canonicalDist
  ) {
    throw new Error(
      "Windows package dist and installer must be regular paths without symbolic links."
    );
  }
}

function isMissingPathError(error) {
  return (
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
