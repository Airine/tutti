import {
  compareDesktopVersions,
  parseDesktopVersion
} from "../update/prefixedDesktopReleaseResolver.ts";

export interface RequiredClientUpdateInput {
  currentVersion: string;
  minimumVersion: string;
}

export type RequiredClientUpdateHandler = (
  input: RequiredClientUpdateInput
) => Promise<void>;

export class DesktopMinimumClientVersionError extends Error {
  readonly currentVersion: string;
  readonly minimumVersion: string;

  constructor(input: RequiredClientUpdateInput) {
    super("Desktop client version does not satisfy the remote minimum.");
    this.name = "DesktopMinimumClientVersionError";
    this.currentVersion = input.currentVersion;
    this.minimumVersion = input.minimumVersion;
  }
}

export function desktopClientVersionSatisfiesMinimum(
  input: RequiredClientUpdateInput
): boolean {
  const current = parseDesktopVersion(input.currentVersion);
  const minimum = parseDesktopVersion(input.minimumVersion);
  if (!current || !minimum) {
    return false;
  }
  return compareDesktopVersions(current, minimum) >= 0;
}

export async function enforceDesktopMinimumClientVersion(
  input: RequiredClientUpdateInput & {
    handleRequiredUpdate?: RequiredClientUpdateHandler;
  }
): Promise<void> {
  if (desktopClientVersionSatisfiesMinimum(input)) {
    return;
  }
  const error = new DesktopMinimumClientVersionError(input);
  if (!input.handleRequiredUpdate) {
    throw error;
  }
  await input.handleRequiredUpdate({
    currentVersion: input.currentVersion,
    minimumVersion: input.minimumVersion
  });
  // An update cannot change the version of the current process. Even if the
  // handler has downloaded/installed and scheduled a restart, fail closed so
  // no assignment window opens in this obsolete process.
  throw error;
}
