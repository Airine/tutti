import type { AppUpdateState } from "../../shared/contracts/ipc.ts";
import type { DesktopRemoteAuthorizationLease } from "../desktopRemoteAuthorization.ts";
import type { AppUpdateService } from "../update/appUpdateService.ts";

const readyRemoteUpdateStatuses = new Set<string>([
  "available",
  "downloaded",
  "downloading",
  "up_to_date"
]);
const configuredRemoteUpdateStatuses = new Set<string>([
  ...readyRemoteUpdateStatuses,
  "checking",
  "idle"
]);
const defaultInitialCheckTimeoutMs = 30_000;
const defaultCheckingTimeoutMs = 2 * 60_000;
const defaultFreshnessTimeoutMs = 4 * 60 * 60_000;
const maximumFutureClockSkewMs = 5 * 60_000;

interface EnterpriseDesktopUpdateClock {
  clearTimeout(handle: unknown): void;
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
}

export interface EnterpriseDesktopUpdateReadinessGuard {
  dispose(): void;
}

export interface EnterpriseDesktopUpdateReadinessLogger {
  warn(message: string): void;
}

export async function prepareEnterpriseDesktopUpdateReadiness(input: {
  initialCheckTimeoutMs?: number;
  updateService: Pick<AppUpdateService, "checkForUpdates" | "configure">;
}): Promise<AppUpdateState> {
  let configured: AppUpdateState;
  try {
    configured = await input.updateService.configure({
      channel: "stable",
      policy: "auto"
    });
  } catch {
    throw new Error("Enterprise desktop updater configuration failed.");
  }
  assertEnterpriseDesktopUpdateConfigured(configured);

  let checked: AppUpdateState;
  try {
    checked = await withTimeout(
      input.updateService.checkForUpdates(),
      input.initialCheckTimeoutMs ?? defaultInitialCheckTimeoutMs,
      "Enterprise desktop update check timed out."
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Enterprise desktop update check timed out."
    ) {
      throw error;
    }
    throw new Error("Enterprise desktop update check failed.");
  }
  assertEnterpriseDesktopUpdateReady(checked);
  return checked;
}

// Remote desktop content must never open behind a user-controlled or
// unavailable updater. The private updater may use its own signed feed and
// implementation, but its public state still has to prove that mandatory
// automatic updates are configured.
export function assertEnterpriseDesktopUpdateReady(
  state: Readonly<AppUpdateState>,
  options: { freshnessTimeoutMs?: number; now?: number } = {}
): void {
  assertEnterpriseDesktopUpdatePolicy(state);
  if (!readyRemoteUpdateStatuses.has(state.status)) {
    throw new Error(
      `Enterprise desktop updater is not ready (${state.status}).`
    );
  }
  assertCheckedAtFresh(
    state,
    options.now ?? Date.now(),
    options.freshnessTimeoutMs ?? defaultFreshnessTimeoutMs
  );
}

function assertEnterpriseDesktopUpdateConfigured(
  state: Readonly<AppUpdateState>
): void {
  assertEnterpriseDesktopUpdatePolicy(state);
  if (!configuredRemoteUpdateStatuses.has(state.status)) {
    throw new Error(
      `Enterprise desktop updater is not ready (${state.status}).`
    );
  }
}

function assertEnterpriseDesktopUpdatePolicy(
  state: Readonly<AppUpdateState>
): void {
  if (state.channel !== "stable") {
    throw new Error(
      "Enterprise desktop updater must remain on the stable channel."
    );
  }
  if (state.policy !== "auto") {
    throw new Error(
      "Enterprise desktop updater must enforce automatic updates."
    );
  }
}

export function createEnterpriseDesktopUpdateReadinessGuard(input: {
  authorization: Pick<DesktopRemoteAuthorizationLease, "invalidate">;
  checkingTimeoutMs?: number;
  clock?: EnterpriseDesktopUpdateClock;
  freshnessTimeoutMs?: number;
  logger: EnterpriseDesktopUpdateReadinessLogger;
  updateService: Pick<AppUpdateService, "getState" | "onStateChanged">;
}): EnterpriseDesktopUpdateReadinessGuard {
  let disposed = false;
  let failed = false;
  let unsubscribe: (() => void) | null = null;
  let checkingTimer: unknown = null;
  let freshnessTimer: unknown = null;
  const clock = input.clock ?? defaultClock;
  const checkingTimeoutMs = input.checkingTimeoutMs ?? defaultCheckingTimeoutMs;
  const freshnessTimeoutMs =
    input.freshnessTimeoutMs ?? defaultFreshnessTimeoutMs;

  const warn = (message: string): void => {
    try {
      input.logger.warn(message);
    } catch {
      // Diagnostics must never weaken the fail-closed authorization path.
    }
  };

  const releaseSubscription = (): void => {
    const release = unsubscribe;
    unsubscribe = null;
    try {
      release?.();
    } catch {
      warn("enterprise updater readiness subscription cleanup failed");
    }
  };

  const clearTimer = (timer: "checking" | "freshness"): void => {
    const handle = timer === "checking" ? checkingTimer : freshnessTimer;
    if (handle !== null) {
      clock.clearTimeout(handle);
    }
    if (timer === "checking") {
      checkingTimer = null;
    } else {
      freshnessTimer = null;
    }
  };

  const clearTimers = (): void => {
    clearTimer("checking");
    clearTimer("freshness");
  };

  const failClosed = (): void => {
    if (disposed || failed) {
      return;
    }
    failed = true;
    clearTimers();
    releaseSubscription();
    warn("enterprise updater lost mandatory readiness");
    try {
      input.authorization.invalidate("update_readiness_failed");
    } catch {
      // Authorization is marked inactive before cleanup listeners run. Keep an
      // updater callback failure from interrupting the updater's own state
      // emitter when one cleanup listener reports an error.
      warn("enterprise updater readiness cleanup failed");
    }
  };

  const scheduleFreshnessDeadline = (state: Readonly<AppUpdateState>): void => {
    clearTimer("freshness");
    const checkedAt = assertCheckedAtFresh(
      state,
      clock.now(),
      freshnessTimeoutMs
    );
    const delayMs = Math.max(1, checkedAt + freshnessTimeoutMs - clock.now());
    freshnessTimer = clock.setTimeout(failClosed, delayMs);
  };

  const inspect = (state: Readonly<AppUpdateState>): void => {
    if (disposed || failed) {
      return;
    }
    try {
      assertEnterpriseDesktopUpdatePolicy(state);
      if (state.status === "checking") {
        scheduleFreshnessDeadline(state);
        if (checkingTimer === null) {
          checkingTimer = clock.setTimeout(failClosed, checkingTimeoutMs);
        }
        return;
      }
      clearTimer("checking");
      assertEnterpriseDesktopUpdateReady(state, {
        freshnessTimeoutMs,
        now: clock.now()
      });
      scheduleFreshnessDeadline(state);
    } catch {
      failClosed();
    }
  };

  try {
    // Subscribe before taking the snapshot so a transition between those two
    // operations cannot leave Remote content open behind an invalid updater.
    const release = input.updateService.onStateChanged((state) => {
      inspect(state);
    });
    if (typeof release !== "function") {
      failClosed();
    } else {
      unsubscribe = release;
      if (failed || disposed) {
        releaseSubscription();
      } else {
        inspect(input.updateService.getState());
      }
    }
  } catch {
    releaseSubscription();
    failClosed();
  }

  return {
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      clearTimers();
      releaseSubscription();
    }
  };
}

function assertCheckedAtFresh(
  state: Readonly<AppUpdateState>,
  now: number,
  freshnessTimeoutMs: number
): number {
  const checkedAt = state.checkedAt ? Date.parse(state.checkedAt) : Number.NaN;
  if (
    !Number.isFinite(checkedAt) ||
    checkedAt > now + maximumFutureClockSkewMs ||
    now - checkedAt > freshnessTimeoutMs
  ) {
    throw new Error("Enterprise desktop updater check is not fresh.");
  }
  return checkedAt;
}

const defaultClock: EnterpriseDesktopUpdateClock = {
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  now: () => Date.now(),
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    handle.unref?.();
    return handle;
  }
};

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(message);
  }
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
