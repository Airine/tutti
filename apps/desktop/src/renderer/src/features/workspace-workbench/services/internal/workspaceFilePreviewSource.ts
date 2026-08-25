import type { DesktopRuntimeMode } from "@shared/contracts/runtime.ts";

export function shouldReadWorkspacePreviewFromHost(
  path: string,
  mode: DesktopRuntimeMode
): boolean {
  return mode === "local" && isAbsoluteFilesystemPath(path);
}

function isAbsoluteFilesystemPath(path: string): boolean {
  const normalized = path.trim();
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/u.test(normalized)
  );
}
