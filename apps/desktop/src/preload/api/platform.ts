import { webUtils } from "electron";
import { homedir } from "node:os";
import { statSync } from "node:fs";
import type { DesktopPlatformApi } from "../types";

export function createPlatformDesktopApi(options?: {
  allowLocalFiles?: boolean;
}): DesktopPlatformApi {
  const allowLocalFiles = options?.allowLocalFiles !== false;
  return {
    homeDirectory: allowLocalFiles ? homedir() : "",
    os: process.platform,
    resolveDroppedEntries(files: File[]) {
      if (!allowLocalFiles) {
        return [];
      }
      return files.map((file) => {
        const path = webUtils.getPathForFile(file);
        let kind: "file" | "folder" = "file";
        try {
          kind = statSync(path).isDirectory() ? "folder" : "file";
        } catch {
          kind = "file";
        }
        return { path, kind };
      });
    },
    resolveDroppedPaths(files: File[]): string[] {
      if (!allowLocalFiles) {
        return [];
      }
      return files.map((file) => webUtils.getPathForFile(file));
    }
  };
}
