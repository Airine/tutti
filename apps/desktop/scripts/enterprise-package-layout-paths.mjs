import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export async function assertPathChainWithoutSymlinks(rootPath, targetPath) {
  const root = resolveRequiredPath(rootPath, "critical root");
  const target = resolveRequiredPath(targetPath, "critical target");
  const relativePath = relative(root, target);
  if (
    !relativePath ||
    isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`)
  ) {
    throw new Error(
      "Enterprise critical package path must be a child of the dist directory."
    );
  }

  const rootDetails = await lstat(root);
  if (rootDetails.isSymbolicLink()) {
    throw new Error("Enterprise critical package path contains a symlink.");
  }
  let currentPath = root;
  for (const segment of relativePath.split(sep)) {
    currentPath = join(currentPath, segment);
    const details = await lstat(currentPath);
    if (details.isSymbolicLink()) {
      throw new Error("Enterprise critical package path contains a symlink.");
    }
  }
}

export async function assertDirectory(path, label) {
  const details = await lstat(path);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory.`);
  }
}

export async function assertNonEmptyFile(path, label) {
  const details = await lstat(path);
  if (!details.isFile() || details.isSymbolicLink() || details.size === 0) {
    throw new Error(`${label} must be a non-empty regular file.`);
  }
}

export async function assertMissing(path) {
  try {
    await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error(`Enterprise package contains forbidden path ${path}.`);
}

export function resolveRequiredPath(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Enterprise package ${label} path is required.`);
  }
  return resolve(value);
}

export function normalizeExpectedVersion(value) {
  if (
    typeof value !== "string" ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/u.test(value)
  ) {
    throw new Error("Enterprise package expected version is invalid.");
  }
  return value;
}
