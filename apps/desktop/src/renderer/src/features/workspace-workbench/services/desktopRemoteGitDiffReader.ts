import type {
  TuttidClient,
  WorkspaceGitDiffResponse
} from "@tutti-os/client-tuttid-ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "@shared/contracts/runtime";

const gitDiffResponseKeys = new Set([
  "root",
  "stagedPatch",
  "status",
  "unstagedPatch",
  "untrackedPaths"
]);
const gitDiffStatuses = new Set(["ready", "not-git-repo", "too-large"]);
const maxGitDiffPatchBytes = 1 << 20;
const maxGitDiffTotalPatchBytes = 2 << 20;
const maxGitDiffPathBytes = 4096;
const maxGitDiffUntrackedPaths = 1000;

export interface DesktopRemoteGitDiffReader {
  read(): Promise<WorkspaceGitDiffResponse>;
}

export function createDesktopRemoteGitDiffReader(input: {
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeMode: DesktopRuntimeMode;
  tuttidClient: Pick<TuttidClient, "readWorkspaceGitDiff">;
  workspaceId: string;
}): DesktopRemoteGitDiffReader {
  return {
    async read() {
      if (
        input.runtimeMode !== "remote" ||
        !input.remoteCapabilities.includes("git")
      ) {
        throw new DOMException("", "NotAllowedError");
      }
      return normalizeDesktopRemoteGitDiffResponse(
        await input.tuttidClient.readWorkspaceGitDiff(input.workspaceId)
      );
    }
  };
}

export function normalizeDesktopRemoteGitDiffResponse(
  value: unknown
): WorkspaceGitDiffResponse {
  if (!isPlainRecord(value) || hasUnsupportedKeys(value, gitDiffResponseKeys)) {
    throw invalidGitDiffResponse();
  }
  const status = value.status;
  const root = value.root;
  const stagedPatch = value.stagedPatch;
  const unstagedPatch = value.unstagedPatch;
  const untrackedPaths = value.untrackedPaths;
  if (
    typeof status !== "string" ||
    !gitDiffStatuses.has(status) ||
    !validPatch(stagedPatch) ||
    !validPatch(unstagedPatch) ||
    !utf8ValuesByteLengthAtMost(
      [stagedPatch, unstagedPatch],
      maxGitDiffTotalPatchBytes
    ) ||
    !Array.isArray(untrackedPaths) ||
    untrackedPaths.length > maxGitDiffUntrackedPaths
  ) {
    throw invalidGitDiffResponse();
  }

  const paths: string[] = [];
  const seen = new Set<string>();
  for (const path of untrackedPaths) {
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      !utf8ByteLengthAtMost(path, maxGitDiffPathBytes) ||
      hasUnsafeDisplayControl(path, false) ||
      !isCanonicalRelativeGitPath(path) ||
      seen.has(path)
    ) {
      throw invalidGitDiffResponse();
    }
    seen.add(path);
    paths.push(path);
  }

  if (status === "ready") {
    if (
      typeof root !== "string" ||
      root.length === 0 ||
      !utf8ByteLengthAtMost(root, maxGitDiffPathBytes) ||
      hasUnsafeDisplayControl(root, false) ||
      !isCanonicalAbsoluteGitRoot(root)
    ) {
      throw invalidGitDiffResponse();
    }
  } else if (
    root !== null ||
    stagedPatch !== "" ||
    unstagedPatch !== "" ||
    paths.length !== 0
  ) {
    throw invalidGitDiffResponse();
  }

  return {
    root: root as string | null,
    stagedPatch,
    status: status as WorkspaceGitDiffResponse["status"],
    unstagedPatch,
    untrackedPaths: paths
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasUnsupportedKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>
): boolean {
  const keys = Object.keys(value);
  return keys.length !== allowed.size || keys.some((key) => !allowed.has(key));
}

function validPatch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    utf8ByteLengthAtMost(value, maxGitDiffPatchBytes) &&
    !hasUnsafeDisplayControl(value, true) &&
    !hasGitBinaryPatchMarker(value)
  );
}

function utf8ByteLengthAtMost(value: string, maximum: number): boolean {
  return utf8ValuesByteLengthAtMost([value], maximum);
}

function utf8ValuesByteLengthAtMost(
  values: readonly string[],
  maximum: number
): boolean {
  let bytes = 0;
  for (const value of values) {
    for (let index = 0; index < value.length; index += 1) {
      const codeUnit = value.charCodeAt(index);
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (next < 0xdc00 || next > 0xdfff) {
          return false;
        }
        bytes += 4;
        index += 1;
      } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
        return false;
      } else if (codeUnit <= 0x7f) {
        bytes += 1;
      } else if (codeUnit <= 0x7ff) {
        bytes += 2;
      } else {
        bytes += 3;
      }
      if (bytes > maximum) {
        return false;
      }
    }
  }
  return true;
}

function hasGitBinaryPatchMarker(value: string): boolean {
  return (
    value.startsWith("GIT binary patch\n") ||
    value.includes("\nGIT binary patch\n")
  );
}

function isCanonicalAbsoluteGitRoot(value: string): boolean {
  return (
    value.startsWith("/") &&
    value !== "/" &&
    !value.startsWith("//") &&
    value.trim() === value &&
    !value.includes("\\") &&
    hasCanonicalGitPathSegments(value.slice(1))
  );
}

function isCanonicalRelativeGitPath(value: string): boolean {
  return (
    !value.startsWith("/") &&
    value.trim() === value &&
    !value.includes("\\") &&
    hasCanonicalGitPathSegments(value)
  );
}

function hasCanonicalGitPathSegments(value: string): boolean {
  return value
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function hasUnsafeDisplayControl(
  value: string,
  allowPatchWhitespace: boolean
): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      (codePoint <= 0x1f &&
        (!allowPatchWhitespace ||
          (codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d))) ||
      (codePoint >= 0x7f && codePoint <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

function invalidGitDiffResponse(): Error {
  return new Error("Remote Git diff response is invalid.");
}
