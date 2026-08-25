import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  type Dirent
} from "node:fs";
import { join, resolve } from "node:path";

export const enterpriseCrashDirectoryPrefix = "tutti-enterprise-crash-";
export const enterpriseCrashReporterDisabledMessage =
  "Enterprise crash reporting is disabled.";

export interface EnterpriseCrashDataApp {
  getPath(name: "temp"): string;
  once(event: "will-quit", listener: () => void): void;
  setPath(name: "crashDumps", path: string): void;
}

export interface EnterpriseCrashReporterStartSurface {
  readonly start: unknown;
}

export interface EnterpriseCrashDataPolicy {
  crashDumpsPath: string;
  dispose(): void;
}

export interface InstallEnterpriseCrashDataPolicyInput {
  app: EnterpriseCrashDataApp;
  crashReporter: EnterpriseCrashReporterStartSurface;
  isProcessAlive?(processId: number): boolean;
  processId?: number;
  processCrashReporter?: EnterpriseCrashReporterStartSurface;
  registerProcessExitListener(listener: () => void): void;
}

const crashDirectorySuffixPattern = /^(?<processId>[1-9]\d*)-[A-Za-z0-9]{6}$/u;

/**
 * Installs the public Enterprise product's fixed crash-data boundary before
 * the private composition module is imported. Remote assignment memory must
 * never be copied into a minidump or uploaded by an accidental product hook.
 */
export function installEnterpriseCrashDataPolicy(
  input: InstallEnterpriseCrashDataPolicyInput
): EnterpriseCrashDataPolicy {
  const tempRoot = resolve(input.app.getPath("temp"));
  const processId = input.processId ?? process.pid;
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    throw new Error("Enterprise crash-data process identity is invalid.");
  }
  removeStaleEnterpriseCrashDirectories(
    tempRoot,
    input.isProcessAlive ?? isProcessAlive
  );

  const crashDumpsPath = mkdtempSync(
    join(tempRoot, `${enterpriseCrashDirectoryPrefix}${processId}-`)
  );
  let disposed = false;
  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    rmSync(crashDumpsPath, { force: true, recursive: true });
  };

  try {
    chmodSync(crashDumpsPath, 0o700);
    input.app.setPath("crashDumps", crashDumpsPath);
    disableCrashReporterStart(input.crashReporter);
    if (
      input.processCrashReporter &&
      input.processCrashReporter !== input.crashReporter
    ) {
      disableCrashReporterStart(input.processCrashReporter);
    }
    input.app.once("will-quit", dispose);
    input.registerProcessExitListener(dispose);
  } catch (error) {
    dispose();
    throw error;
  }

  return Object.freeze({ crashDumpsPath, dispose });
}

function disableCrashReporterStart(
  crashReporter: EnterpriseCrashReporterStartSurface
): void {
  if (!crashReporter || typeof crashReporter.start !== "function") {
    throw new Error(enterpriseCrashReporterDisabledMessage);
  }
  Object.defineProperty(crashReporter, "start", {
    configurable: false,
    enumerable: false,
    value: () => {
      throw new Error(enterpriseCrashReporterDisabledMessage);
    },
    writable: false
  });
}

function removeStaleEnterpriseCrashDirectories(
  tempRoot: string,
  ownerIsAlive: (processId: number) => boolean
): void {
  for (const entry of readdirSync(tempRoot, { withFileTypes: true })) {
    const ownerProcessId = resolveEnterpriseCrashDirectoryOwner(entry);
    if (ownerProcessId === null || ownerIsAlive(ownerProcessId)) {
      continue;
    }
    rmSync(join(tempRoot, entry.name), { force: true, recursive: true });
  }
}

function resolveEnterpriseCrashDirectoryOwner(entry: Dirent): number | null {
  if (!entry.isDirectory()) {
    return null;
  }
  if (!entry.name.startsWith(enterpriseCrashDirectoryPrefix)) {
    return null;
  }
  const match = crashDirectorySuffixPattern.exec(
    entry.name.slice(enterpriseCrashDirectoryPrefix.length)
  );
  const processId = Number(match?.groups?.processId);
  return Number.isSafeInteger(processId) && processId > 0 ? processId : null;
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    // ESRCH is the only authoritative "no such process" result. Permission or
    // platform-specific failures preserve the directory rather than risking
    // deletion of another live Enterprise instance's state.
    return !(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}
