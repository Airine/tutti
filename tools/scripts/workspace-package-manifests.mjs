import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const workspacePackageManifestGlobs = [
  "apps/*/package.json",
  "packages/*/*/package.json",
  "services/tuttid/builtin-apps/*/package.json",
  "tools/fixtures/*/package.json"
];

export function listWorkspacePackageManifestPaths(input) {
  const runGit = input.runGit ?? spawnSync;
  const pathExists = input.pathExists ?? existsSync;
  const result = runGit(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      ...workspacePackageManifestGlobs
    ],
    {
      cwd: input.workspaceRoot,
      encoding: "utf8"
    }
  );
  if (result.status !== 0 || typeof result.stdout !== "string") {
    return [];
  }
  return [...new Set(result.stdout.split("\n").map((line) => line.trim()))]
    .filter(Boolean)
    .filter((path) => pathExists(join(input.workspaceRoot, path)))
    .sort();
}
