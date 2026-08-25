import type { DesktopRuntimeMode } from "@shared/contracts/runtime.ts";

export function shouldAllowActiveWorkspaceHtmlPreview(
  mode: DesktopRuntimeMode
): boolean {
  return mode === "local";
}
