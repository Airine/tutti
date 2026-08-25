import assert from "node:assert/strict";
import test from "node:test";
import type {
  TerminalDataEvent,
  TerminalSnapshot,
  TerminalStateEvent,
  TerminalTransport
} from "../contracts/index.ts";
import type { TerminalNodeFeature } from "./feature.ts";
import {
  createTerminalNodeFeature,
  defaultTerminalNodeLimits
} from "./feature.ts";
import { acquireTerminalSessionController } from "./sessionController.ts";

test("session controller owns snapshot and attach across remount churn", async () => {
  let attachCalls = 0;
  let snapshotCalls = 0;
  const dataListeners = new Set<(event: TerminalDataEvent) => void>();
  const transport = createTransport({
    async attach() {
      attachCalls += 1;
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    async snapshot() {
      snapshotCalls += 1;
      return {
        data: "hello",
        toSeq: 3
      };
    }
  });
  const feature = createFeature(transport);

  const first = acquireTerminalSessionController({
    feature,
    nodeId: "node-1",
    retainMs: 60,
    sessionId: "session-1"
  });
  first.retain();
  await waitFor(() => first.getState().inputReady);
  dataListeners.forEach((listener) =>
    listener({ data: " world", sessionId: "session-1" })
  );
  await waitFor(() => first.getState().rawOutput === "hello world");
  first.release();

  await waitForTimerTick(20);

  const second = acquireTerminalSessionController({
    feature,
    nodeId: "node-1",
    retainMs: 60,
    sessionId: "session-1"
  });
  second.retain();

  assert.equal(snapshotCalls, 1);
  assert.equal(attachCalls, 1);
  assert.equal(second.getState().rawOutput, "hello world");
  assert.equal(second.getState().inputReady, true);

  second.release();
  await waitForTimerTick(320);
});

test("session controller projects replay gaps into surface error state", async () => {
  let stateListener: ((event: TerminalStateEvent) => void) | null = null;
  const transport = createTransport({
    onState(listener) {
      stateListener = listener;
      return () => {
        if (stateListener === listener) {
          stateListener = null;
        }
      };
    },
    async snapshot() {
      return {
        data: "gap-test",
        toSeq: 7
      };
    }
  });
  const feature = createFeature(transport);
  const controller = acquireTerminalSessionController({
    feature,
    nodeId: "node-2",
    retainMs: 0,
    sessionId: "session-2"
  });
  controller.retain();

  await waitFor(() => controller.getState().inputReady);
  requireStateListener(stateListener)({
    gapEndSeq: 9,
    gapStartSeq: 8,
    sessionId: "session-2",
    status: "running"
  });

  assert.equal(
    controller.getState().surfaceError,
    "terminalNode.recovery.replayGap"
  );

  controller.release();
  await waitForTimerTick(260);
});

test("session controller delivers each sequenced byte frame once", async () => {
  const dataListeners = new Set<(event: TerminalDataEvent) => void>();
  const transport = createTransport({
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    async snapshot() {
      return {
        bytes: new Uint8Array(),
        data: "lossy-snapshot",
        toSeq: 3
      };
    }
  });
  const controller = acquireTerminalSessionController({
    feature: createFeature(transport),
    nodeId: "node-byte-dedup",
    retainMs: 0,
    sessionId: "session-byte-dedup"
  });
  controller.retain();
  await waitFor(() => controller.getState().inputReady);

  const frame = {
    bytes: new Uint8Array([0x68, 0x69]),
    data: "lossy-output",
    seq: 4,
    sessionId: "session-byte-dedup"
  };
  dataListeners.forEach((listener) => listener(frame));
  dataListeners.forEach((listener) => listener(frame));

  await waitFor(() => controller.getState().rawOutput === "hi");
  assert.equal(controller.getState().outputChunks.length, 1);
  assert.deepEqual(
    Array.from(controller.getState().outputChunks[0]?.bytes ?? []),
    [0x68, 0x69]
  );

  controller.release();
  await waitForTimerTick(260);
});

test("session controller disables input after a failed transport state", async () => {
  let attachCalls = 0;
  let stateListener: ((event: TerminalStateEvent) => void) | null = null;
  let writeCalls = 0;
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async attach() {
          attachCalls += 1;
        },
        onState(listener) {
          stateListener = listener;
          return () => {
            if (stateListener === listener) {
              stateListener = null;
            }
          };
        },
        async write() {
          writeCalls += 1;
        }
      })
    ),
    nodeId: "node-failed-state",
    retainMs: 0,
    sessionId: "session-failed-state"
  });
  controller.retain();
  await waitFor(() => controller.getState().inputReady);

  requireStateListener(stateListener)({
    error: null,
    sessionId: "session-failed-state",
    status: "failed"
  });
  assert.equal(controller.getState().inputReady, false);
  controller.write("must-not-recover");
  await waitForTimerTick(20);
  assert.equal(attachCalls, 1);
  assert.equal(writeCalls, 0);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller keeps queued input after recovery write failure", async () => {
  const reconnect = createManualReconnectScheduler();
  let writeAttempts = 0;
  const successfulWrites: string[] = [];
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async write(input) {
          writeAttempts += 1;
          if (writeAttempts <= 2) {
            throw new Error("transient terminal write failure");
          }
          successfulWrites.push(input.data);
        }
      })
    ),
    nodeId: "node-recovery-write-failure",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-recovery-write-failure"
  });
  controller.retain();
  await waitFor(() => controller.getState().inputReady);

  controller.write("first");
  await waitFor(() => writeAttempts === 1);
  await waitFor(() => reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => writeAttempts === 2);
  assert.equal(controller.getState().inputReady, false);

  await waitFor(() => reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => controller.getState().inputReady);
  controller.write("second");
  await waitFor(() => successfulWrites.length === 2);
  assert.deepEqual(successfulWrites, ["first", "second"]);
  assert.deepEqual(reconnect.delays, [10, 20]);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller preserves FIFO when the first ready write fails late", async () => {
  const reconnect = createManualReconnectScheduler();
  const firstWrite = createDeferred<void>();
  const attempts: string[] = [];
  const successfulWrites: string[] = [];
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async write(input) {
          attempts.push(input.data);
          if (attempts.length === 1) {
            await firstWrite.promise;
          }
          successfulWrites.push(input.data);
        }
      })
    ),
    nodeId: "node-ready-write-order",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-ready-write-order"
  });
  controller.retain();
  await waitFor(() => controller.getState().inputReady);

  controller.write("first");
  controller.write("second");
  await waitFor(() => attempts.length >= 1);
  const attemptsBeforeFailure = [...attempts];
  firstWrite.reject(new Error("late first-write failure"));
  await waitFor(() => reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => controller.getState().inputReady);

  assert.deepEqual(attemptsBeforeFailure, ["first"]);
  assert.deepEqual(attempts, ["first", "first", "second"]);
  assert.deepEqual(successfulWrites, ["first", "second"]);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller shares one input drain with recovery", async () => {
  const reconnect = createManualReconnectScheduler();
  const firstWrite = createDeferred<void>();
  const attempts: string[] = [];
  const successfulWrites: string[] = [];
  let activeWrites = 0;
  let attachCalls = 0;
  let maxActiveWrites = 0;
  let stateListener: ((event: TerminalStateEvent) => void) | null = null;
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async attach() {
          attachCalls += 1;
        },
        onState(listener) {
          stateListener = listener;
          return () => {
            if (stateListener === listener) {
              stateListener = null;
            }
          };
        },
        async write(input) {
          attempts.push(input.data);
          activeWrites += 1;
          maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
          try {
            if (attempts.length === 1) {
              await firstWrite.promise;
            }
            successfulWrites.push(input.data);
          } finally {
            activeWrites -= 1;
          }
        }
      })
    ),
    nodeId: "node-shared-input-drain",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-shared-input-drain"
  });
  controller.retain();
  await waitFor(() => controller.getState().inputReady);

  controller.write("first");
  await waitFor(() => activeWrites === 1);
  requireStateListener(stateListener)({
    error: null,
    sessionId: "session-shared-input-drain",
    status: "detached"
  });
  controller.write("second");
  reconnect.runNext();
  await waitFor(() => attachCalls === 2);
  await waitForTimerTick();
  const attemptsDuringRecovery = [...attempts];
  const readyDuringRecovery = controller.getState().inputReady;
  firstWrite.resolve();
  await waitFor(() => controller.getState().inputReady);
  await waitFor(() => successfulWrites.length === 2);

  assert.deepEqual(attemptsDuringRecovery, ["first"]);
  assert.equal(readyDuringRecovery, false);
  assert.equal(maxActiveWrites, 1);
  assert.deepEqual(attempts, ["first", "second"]);
  assert.deepEqual(successfulWrites, ["first", "second"]);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller retries transient attach failures with bounded backoff", async () => {
  const reconnect = createManualReconnectScheduler();
  let attachCalls = 0;
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async attach() {
          attachCalls += 1;
          if (attachCalls <= 3) {
            throw new Error(`ticket ${attachCalls} rejected`);
          }
        }
      })
    ),
    nodeId: "node-attach-retry",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 25,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-attach-retry"
  });
  controller.retain();

  await waitFor(() => attachCalls === 1 && reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => attachCalls === 2 && reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => attachCalls === 3 && reconnect.pendingCount() === 1);
  reconnect.runNext();
  await waitFor(() => controller.getState().inputReady);

  assert.equal(attachCalls, 4);
  assert.deepEqual(reconnect.delays, [10, 20, 25]);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller backs off rapid detaches and flushes queued input", async () => {
  const reconnect = createManualReconnectScheduler();
  let attachCalls = 0;
  let stateListener: ((event: TerminalStateEvent) => void) | null = null;
  const writes: string[] = [];
  const transport = createTransport({
    async attach() {
      attachCalls += 1;
    },
    onState(listener) {
      stateListener = listener;
      return () => {
        if (stateListener === listener) {
          stateListener = null;
        }
      };
    },
    async snapshot() {
      return {
        data: "ready",
        toSeq: 2
      };
    },
    async write(input) {
      writes.push(input.data);
    }
  });
  const feature = createFeature(transport);
  const controller = acquireTerminalSessionController({
    feature,
    nodeId: "node-3",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-3"
  });
  controller.retain();

  await waitFor(() => controller.getState().inputReady);
  requireStateListener(stateListener)({
    error: null,
    sessionId: "session-3",
    status: "detached"
  });
  controller.write("pwd\n");

  assert.equal(attachCalls, 1);
  assert.equal(reconnect.pendingCount(), 1);
  reconnect.runNext();
  await waitFor(() => attachCalls === 2);
  await waitFor(() => controller.getState().inputReady);
  await waitFor(() => writes.length === 1);
  assert.deepEqual(writes, ["pwd\n"]);

  requireStateListener(stateListener)({
    error: null,
    sessionId: "session-3",
    status: "detached"
  });
  assert.equal(attachCalls, 2);
  assert.equal(reconnect.pendingCount(), 1);
  assert.deepEqual(reconnect.delays, [10, 20]);
  reconnect.runNext();
  await waitFor(() => attachCalls === 3);
  await waitFor(() => controller.getState().inputReady);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller ignores a stale attach completion after detach", async () => {
  const reconnect = createManualReconnectScheduler();
  const firstAttach = createDeferred<void>();
  let attachCalls = 0;
  let stateListener: ((event: TerminalStateEvent) => void) | null = null;
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async attach() {
          attachCalls += 1;
          if (attachCalls === 1) {
            await firstAttach.promise;
          }
        },
        onState(listener) {
          stateListener = listener;
          return () => {
            if (stateListener === listener) {
              stateListener = null;
            }
          };
        }
      })
    ),
    nodeId: "node-stale-attach",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-stale-attach"
  });
  controller.retain();
  await waitFor(() => attachCalls === 1);

  requireStateListener(stateListener)({
    error: null,
    sessionId: "session-stale-attach",
    status: "detached"
  });
  firstAttach.resolve();

  await waitFor(() => reconnect.pendingCount() === 1);
  assert.equal(controller.getState().inputReady, false);
  reconnect.runNext();
  await waitFor(() => controller.getState().inputReady);
  assert.equal(attachCalls, 2);

  controller.release();
  await waitForTimerTick(260);
});

test("session controller cancels reconnect timers when released", async () => {
  const reconnect = createManualReconnectScheduler();
  let attachCalls = 0;
  const controller = acquireTerminalSessionController({
    feature: createFeature(
      createTransport({
        async attach() {
          attachCalls += 1;
          throw new Error("temporary ticket failure");
        }
      })
    ),
    nodeId: "node-retry-dispose",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40,
      schedule: reconnect.schedule
    },
    retainMs: 0,
    sessionId: "session-retry-dispose"
  });
  controller.retain();
  await waitFor(() => reconnect.pendingCount() === 1);

  controller.release();
  assert.equal(reconnect.cancelledCount(), 1);
  reconnect.runNext({ force: true });
  await waitForTimerTick();
  assert.equal(attachCalls, 1);

  await waitForTimerTick(260);
});

test("session controller cancels pending teardown when retained again", async () => {
  let attachCalls = 0;
  let detachCalls = 0;
  const transport = createTransport({
    async attach() {
      attachCalls += 1;
    },
    async detach() {
      detachCalls += 1;
    },
    async snapshot() {
      return {
        data: "stable",
        toSeq: 1
      };
    }
  });
  const feature = createFeature(transport);
  const controller = acquireTerminalSessionController({
    feature,
    nodeId: "node-4",
    retainMs: 40,
    sessionId: "session-4"
  });

  controller.retain();
  await waitFor(() => controller.getState().inputReady);
  controller.release();

  await waitForTimerTick(10);
  controller.retain();
  await waitForTimerTick(80);

  assert.equal(attachCalls, 1);
  assert.equal(detachCalls, 0);

  controller.release();
  await waitForTimerTick(320);
  assert.equal(detachCalls, 1);
});

function createFeature(transport: TerminalTransport): TerminalNodeFeature {
  return createTerminalNodeFeature({
    closeGuard: {
      async check() {
        return {
          reason: "unknown",
          requiresConfirmation: false,
          status: "running"
        };
      }
    },
    diagnostics: {
      log() {
        return undefined;
      }
    },
    i18n: {
      t(key: string) {
        return key;
      }
    } as TerminalNodeFeature["i18n"],
    launchService: {
      async create() {
        throw new Error("not implemented");
      },
      async terminate() {
        return undefined;
      }
    },
    limits: defaultTerminalNodeLimits,
    transport
  });
}

function createTransport(
  overrides: Partial<TerminalTransport> = {}
): TerminalTransport {
  return {
    async attach(input) {
      return overrides.attach?.(input);
    },
    async detach(input) {
      return overrides.detach?.(input);
    },
    onData(listener) {
      return overrides.onData?.(listener) ?? (() => undefined);
    },
    onExit(listener) {
      return overrides.onExit?.(listener) ?? (() => undefined);
    },
    onMetadata(listener) {
      return overrides.onMetadata?.(listener) ?? (() => undefined);
    },
    onState(listener) {
      return overrides.onState?.(listener) ?? (() => undefined);
    },
    async resize() {
      return undefined;
    },
    async snapshot(input) {
      return (await overrides.snapshot?.(input)) ?? emptySnapshot;
    },
    async write(input) {
      return overrides.write?.(input);
    }
  };
}

function createDeferred<T>() {
  let reject!: (error: unknown) => void;
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

function createManualReconnectScheduler() {
  const delays: number[] = [];
  const tasks: Array<{
    callback: () => void;
    cancelled: boolean;
  }> = [];

  return {
    cancelledCount() {
      return tasks.filter((task) => task.cancelled).length;
    },
    delays,
    pendingCount() {
      return tasks.filter((task) => !task.cancelled).length;
    },
    runNext(options: { force?: boolean } = {}) {
      const task = tasks.shift();
      assert.ok(task, "expected a reconnect task");
      if (!task.cancelled || options.force) {
        task.callback();
      }
    },
    schedule(callback: () => void, delayMs: number) {
      const task = { callback, cancelled: false };
      delays.push(delayMs);
      tasks.push(task);
      return () => {
        task.cancelled = true;
      };
    }
  };
}

const emptySnapshot: TerminalSnapshot = { data: "" };

async function waitFor(condition: () => boolean, timeoutMs = 200) {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      assert.fail("timed out waiting for condition");
    }
    await waitForTimerTick(5);
  }
}

function waitForTimerTick(delay = 0) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delay);
  });
}

function requireStateListener(
  listener: ((event: TerminalStateEvent) => void) | null
) {
  if (listener === null) {
    assert.fail("expected terminal state listener to be registered");
  }
  return listener;
}
