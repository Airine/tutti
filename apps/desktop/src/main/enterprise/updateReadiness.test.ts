import assert from "node:assert/strict";
import test from "node:test";
import type { AppUpdateState } from "../../shared/contracts/ipc.ts";
import { createDesktopRemoteAuthorizationLease } from "../desktopRemoteAuthorization.ts";
import type { AppUpdateService } from "../update/appUpdateService.ts";
import { createRemoteAuthorizationCleanupController } from "./remoteAuthorizationCleanup.ts";
import {
  assertEnterpriseDesktopUpdateReady,
  createEnterpriseDesktopUpdateReadinessGuard,
  prepareEnterpriseDesktopUpdateReadiness
} from "./updateReadiness.ts";

test("enterprise updater accepts every settled mandatory update state", () => {
  for (const status of [
    "available",
    "downloading",
    "downloaded",
    "up_to_date"
  ] as const) {
    assert.doesNotThrow(() =>
      assertEnterpriseDesktopUpdateReady(createUpdateState({ status }))
    );
  }
});

test("enterprise updater requires stable automatic updates", () => {
  assert.throws(
    () =>
      assertEnterpriseDesktopUpdateReady(createUpdateState({ channel: "rc" })),
    /must remain on the stable channel/u
  );
  for (const policy of ["off", "prompt"] as const) {
    assert.throws(
      () => assertEnterpriseDesktopUpdateReady(createUpdateState({ policy })),
      /must enforce automatic updates/u
    );
  }
});

test("enterprise updater rejects unavailable and failed states", () => {
  for (const status of [
    "idle",
    "checking",
    "disabled",
    "unsupported",
    "error"
  ] as const) {
    assert.throws(
      () => assertEnterpriseDesktopUpdateReady(createUpdateState({ status })),
      new RegExp(`not ready \\(${status}\\)`, "u")
    );
  }
  assert.throws(
    () =>
      assertEnterpriseDesktopUpdateReady(
        createUpdateState({
          status: "future-status" as AppUpdateState["status"]
        })
      ),
    /not ready \(future-status\)/u
  );
});

test("enterprise updater requires a fresh completed check", () => {
  const now = Date.now();
  assert.throws(
    () =>
      assertEnterpriseDesktopUpdateReady(
        createUpdateState({ checkedAt: null }),
        { now }
      ),
    /check is not fresh/u
  );
  assert.throws(
    () =>
      assertEnterpriseDesktopUpdateReady(
        createUpdateState({
          checkedAt: new Date(now - 1_001).toISOString()
        }),
        { freshnessTimeoutMs: 1_000, now }
      ),
    /check is not fresh/u
  );
});

test("enterprise updater performs and awaits a settled startup check", async () => {
  const events: string[] = [];
  const state = await prepareEnterpriseDesktopUpdateReadiness({
    updateService: {
      async configure(input) {
        events.push(`configure:${input.channel}:${input.policy}`);
        return createUpdateState({ checkedAt: null, status: "idle" });
      },
      async checkForUpdates() {
        events.push("check");
        return createUpdateState({ status: "up_to_date" });
      }
    }
  });

  assert.equal(state.status, "up_to_date");
  assert.deepEqual(events, ["configure:stable:auto", "check"]);
});

test("enterprise updater startup check rejects hangs and unresolved states", async () => {
  await assert.rejects(
    prepareEnterpriseDesktopUpdateReadiness({
      initialCheckTimeoutMs: 5,
      updateService: {
        async configure() {
          return createUpdateState({ checkedAt: null, status: "idle" });
        },
        async checkForUpdates() {
          return new Promise<AppUpdateState>(() => undefined);
        }
      }
    }),
    /update check timed out/u
  );
  await assert.rejects(
    prepareEnterpriseDesktopUpdateReadiness({
      updateService: {
        async configure() {
          return createUpdateState({ checkedAt: null, status: "idle" });
        },
        async checkForUpdates() {
          return createUpdateState({ checkedAt: null, status: "idle" });
        }
      }
    }),
    /not ready \(idle\)/u
  );
});

test("enterprise updater startup failure hides private driver errors", async () => {
  const canary = "private-update-token";
  await assert.rejects(
    prepareEnterpriseDesktopUpdateReadiness({
      updateService: {
        async configure() {
          return createUpdateState({ checkedAt: null, status: "idle" });
        },
        async checkForUpdates() {
          throw new Error(canary);
        }
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Enterprise desktop update check failed.");
      assert.doesNotMatch(error.message, new RegExp(canary, "u"));
      return true;
    }
  );
});

test("enterprise update guard invalidates through existing Remote cleanup synchronously", () => {
  const updateService = createMutableUpdateService();
  const authorization = createDesktopRemoteAuthorizationLease();
  const events: string[] = [];
  const cleanup = createRemoteAuthorizationCleanupController({
    authorization,
    async clearSessionData() {
      events.push("session:clear");
    },
    destroyWindows() {
      events.push("windows:destroy");
    },
    logger: { warn() {} }
  });
  cleanup.register({
    dispose() {
      events.push("stream:dispose");
    }
  });
  const warnings: string[] = [];
  const guard = createEnterpriseDesktopUpdateReadinessGuard({
    authorization,
    logger: {
      warn(message) {
        warnings.push(message);
      }
    },
    updateService
  });
  cleanup.register(guard);

  updateService.emit(createUpdateState({ status: "error" }));

  assert.deepEqual(authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "update_readiness_failed"
  });
  assert.deepEqual(events, [
    "stream:dispose",
    "windows:destroy",
    "session:clear"
  ]);
  assert.deepEqual(warnings, ["enterprise updater lost mandatory readiness"]);
  assert.equal(updateService.listenerCount(), 0);

  guard.dispose();
  guard.dispose();
  updateService.emit(createUpdateState({ policy: "off" }));
  assert.equal(authorization.snapshot().epoch, 1);
});

test("enterprise update guard subscribes before reading the current state", () => {
  const events: string[] = [];
  let invalidations = 0;
  let unsubscribes = 0;
  const guard = createEnterpriseDesktopUpdateReadinessGuard({
    authorization: {
      invalidate(reason) {
        events.push(`invalidate:${reason}`);
        invalidations += 1;
        return true;
      }
    },
    logger: { warn() {} },
    updateService: {
      getState() {
        events.push("snapshot");
        return createUpdateState();
      },
      onStateChanged(listener) {
        events.push("subscribe");
        listener(createUpdateState({ policy: "prompt" }), createUpdateState());
        return () => {
          unsubscribes += 1;
        };
      }
    }
  });

  assert.deepEqual(events, ["subscribe", "invalidate:update_readiness_failed"]);
  assert.equal(invalidations, 1);
  assert.equal(unsubscribes, 1);
  guard.dispose();
  assert.equal(unsubscribes, 1);
});

test("enterprise update guard disposal prevents later invalidation", () => {
  const updateService = createMutableUpdateService();
  let invalidations = 0;
  const guard = createEnterpriseDesktopUpdateReadinessGuard({
    authorization: {
      invalidate() {
        invalidations += 1;
        return true;
      }
    },
    logger: { warn() {} },
    updateService
  });

  guard.dispose();
  updateService.emit(createUpdateState({ channel: "rc" }));

  assert.equal(invalidations, 0);
  assert.equal(updateService.listenerCount(), 0);
});

test("enterprise update guard keeps every allowlisted transition active", () => {
  const updateService = createMutableUpdateService();
  const authorization = createDesktopRemoteAuthorizationLease();
  const guard = createEnterpriseDesktopUpdateReadinessGuard({
    authorization,
    logger: { warn() {} },
    updateService
  });

  for (const status of [
    "checking",
    "available",
    "downloading",
    "downloaded",
    "up_to_date"
  ] as const) {
    updateService.emit(createUpdateState({ status }));
  }

  assert.deepEqual(authorization.snapshot(), {
    active: true,
    epoch: 0,
    reason: null
  });
  assert.equal(updateService.listenerCount(), 1);
  guard.dispose();
});

test("enterprise update guard fails closed for every readiness dimension", () => {
  for (const invalidState of [
    createUpdateState({ channel: "rc" }),
    createUpdateState({ policy: "prompt" }),
    createUpdateState({ policy: "off" }),
    createUpdateState({ checkedAt: null, status: "idle" }),
    createUpdateState({ status: "error" }),
    createUpdateState({
      status: "future-status" as AppUpdateState["status"]
    })
  ]) {
    const updateService = createMutableUpdateService();
    const authorization = createDesktopRemoteAuthorizationLease();
    createEnterpriseDesktopUpdateReadinessGuard({
      authorization,
      logger: { warn() {} },
      updateService
    });

    updateService.emit(invalidState);

    assert.deepEqual(authorization.snapshot(), {
      active: false,
      epoch: 1,
      reason: "update_readiness_failed"
    });
    assert.equal(updateService.listenerCount(), 0);
  }
});

test("enterprise update guard bounds checking and freshness", () => {
  const clock = createTestClock(Date.now());
  const updateService = createMutableUpdateService(
    createUpdateState({ checkedAt: new Date(clock.now()).toISOString() })
  );
  const authorization = createDesktopRemoteAuthorizationLease();
  createEnterpriseDesktopUpdateReadinessGuard({
    authorization,
    checkingTimeoutMs: 100,
    clock,
    freshnessTimeoutMs: 1_000,
    logger: { warn() {} },
    updateService
  });

  updateService.emit(
    createUpdateState({
      checkedAt: new Date(clock.now()).toISOString(),
      status: "checking"
    })
  );
  clock.advance(99);
  assert.equal(authorization.snapshot().active, true);
  clock.advance(1);
  assert.deepEqual(authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "update_readiness_failed"
  });

  const freshnessClock = createTestClock(Date.now());
  const freshUpdateService = createMutableUpdateService(
    createUpdateState({
      checkedAt: new Date(freshnessClock.now()).toISOString()
    })
  );
  const freshAuthorization = createDesktopRemoteAuthorizationLease();
  createEnterpriseDesktopUpdateReadinessGuard({
    authorization: freshAuthorization,
    clock: freshnessClock,
    freshnessTimeoutMs: 100,
    logger: { warn() {} },
    updateService: freshUpdateService
  });
  freshnessClock.advance(100);
  assert.equal(freshAuthorization.snapshot().active, false);
});

test("enterprise update guard cannot be held open by cleanup or logging failures", () => {
  let listener: Parameters<AppUpdateService["onStateChanged"]>[0] | undefined;
  let invalidations = 0;
  const guard = createEnterpriseDesktopUpdateReadinessGuard({
    authorization: {
      invalidate(reason) {
        assert.equal(reason, "update_readiness_failed");
        invalidations += 1;
        return true;
      }
    },
    logger: {
      warn() {
        throw new Error("logger unavailable");
      }
    },
    updateService: {
      getState: () => createUpdateState(),
      onStateChanged(nextListener) {
        listener = nextListener;
        return () => {
          throw new Error("unsubscribe failed");
        };
      }
    }
  });

  assert.doesNotThrow(() =>
    listener?.(createUpdateState({ status: "error" }), createUpdateState())
  );
  assert.equal(invalidations, 1);
  assert.doesNotThrow(() => guard.dispose());
  assert.doesNotThrow(() => guard.dispose());
});

test("enterprise update guard leaves the real lease inactive when cleanup throws", () => {
  const updateService = createMutableUpdateService();
  const authorization = createDesktopRemoteAuthorizationLease();
  authorization.subscribe(() => {
    throw new Error("cleanup failed");
  });
  createEnterpriseDesktopUpdateReadinessGuard({
    authorization,
    logger: { warn() {} },
    updateService
  });

  assert.doesNotThrow(() =>
    updateService.emit(createUpdateState({ channel: "rc" }))
  );
  assert.deepEqual(authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "update_readiness_failed"
  });
});

function createUpdateState(
  overrides: Partial<AppUpdateState> = {}
): AppUpdateState {
  return {
    channel: "stable",
    checkedAt: new Date().toISOString(),
    currentVersion: "1.2.3",
    downloadedBytes: null,
    downloadPercent: null,
    latestVersion: null,
    message: null,
    policy: "auto",
    releaseDate: null,
    releaseName: null,
    releaseNotesUrl: null,
    status: "up_to_date",
    totalBytes: null,
    ...overrides
  };
}

function createMutableUpdateService(
  initialState: AppUpdateState = createUpdateState()
): Pick<AppUpdateService, "getState" | "onStateChanged"> & {
  emit(state: AppUpdateState): void;
  listenerCount(): number;
} {
  let state = initialState;
  const listeners = new Set<
    Parameters<AppUpdateService["onStateChanged"]>[0]
  >();
  return {
    emit(nextState) {
      const previousState = state;
      state = nextState;
      for (const listener of [...listeners]) {
        listener(nextState, previousState);
      }
    },
    getState() {
      return state;
    },
    listenerCount() {
      return listeners.size;
    },
    onStateChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

function createTestClock(initialNow: number): EnterpriseTestClock {
  let now = initialNow;
  let nextID = 1;
  const timers = new Map<number, { callback: () => void; deadline: number }>();
  return {
    advance(milliseconds) {
      now += milliseconds;
      let due: Array<[number, { callback: () => void; deadline: number }]>;
      do {
        due = [...timers.entries()]
          .filter(([, timer]) => timer.deadline <= now)
          .sort((left, right) => left[1].deadline - right[1].deadline);
        for (const [id, timer] of due) {
          timers.delete(id);
          timer.callback();
        }
      } while (due.length > 0);
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    now: () => now,
    setTimeout(callback, delayMs) {
      const id = nextID++;
      timers.set(id, { callback, deadline: now + delayMs });
      return id;
    }
  };
}

interface EnterpriseTestClock {
  advance(milliseconds: number): void;
  clearTimeout(handle: unknown): void;
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
}
