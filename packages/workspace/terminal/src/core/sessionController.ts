import type {
  TerminalNodeLimits,
  TerminalWriteEncoding
} from "../contracts/index.ts";
import type { TerminalNodeFeature } from "./feature.ts";
import {
  createBufferedTerminalInputQueue,
  type BufferedTerminalInputQueue,
  writeQueuedTerminalInput
} from "./inputQueue.ts";
import {
  createTerminalSessionRecovery,
  type TerminalSessionRecoveryHandle
} from "./sessionControllerRecovery.ts";
import { createTerminalSessionRecoveryDiagnostics } from "./sessionDiagnostics.ts";
import {
  createTerminalSessionControllerStore,
  type TerminalSessionControllerState,
  type TerminalSessionControllerStore
} from "./sessionControllerStore.ts";
import {
  acquireTerminalSessionTransportRuntime,
  type TerminalSessionTransportRuntime
} from "./sessionTransportRuntime.ts";

export type { TerminalSessionControllerState } from "./sessionControllerStore.ts";

export interface TerminalSessionController {
  getState(): TerminalSessionControllerState;
  retain(): void;
  release(): void;
  resize(input: { cols: number; rows: number }): Promise<void>;
  subscribe(listener: () => void): () => void;
  write(data: string, encoding?: TerminalWriteEncoding): void;
}

export interface TerminalSessionReconnectOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

interface TerminalSessionReconnectPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  schedule(callback: () => void, delayMs: number): () => void;
}

interface TerminalSessionControllerEntry {
  context: TerminalSessionControllerContext;
  disposed: boolean;
  inputDrainPromise: Promise<void> | null;
  inputQueue: BufferedTerminalInputQueue;
  recovery: TerminalSessionRecoveryHandle;
  recoveryAttempt: number;
  recoveryReadyAt: number | null;
  recoveryRequested: boolean;
  recoveryTimerCancel: (() => void) | null;
  recoveryTimerGeneration: number;
  reconnect: TerminalSessionReconnectPolicy;
  refCount: number;
  release(): void;
  retainTimer: ReturnType<typeof setTimeout> | null;
  runtimeWriteReady: boolean;
  startPromise: Promise<boolean> | null;
  store: TerminalSessionControllerStore;
  terminalWritable: boolean;
  teardown(): void;
  transportRuntime: TerminalSessionTransportRuntime;
}

interface TerminalSessionControllerContext {
  feature: TerminalNodeFeature;
  nodeId: string;
  sessionId: string;
}

const defaultControllerRetainMs = 5_000;
const defaultReconnectInitialDelayMs = 250;
const defaultReconnectMaxDelayMs = 10_000;
const reconnectStableResetMs = 30_000;
const controllerRegistry = new Map<string, TerminalSessionControllerEntry>();

export function acquireTerminalSessionController(input: {
  feature: TerminalNodeFeature;
  nodeId: string;
  reconnect?: TerminalSessionReconnectOptions;
  retainMs?: number;
  sessionId: string;
}): TerminalSessionController {
  const entry =
    controllerRegistry.get(input.sessionId) ??
    createTerminalSessionControllerEntry({
      feature: input.feature,
      nodeId: input.nodeId,
      reconnect: input.reconnect,
      retainMs: input.retainMs ?? defaultControllerRetainMs,
      sessionId: input.sessionId
    });
  if (!controllerRegistry.has(input.sessionId)) {
    controllerRegistry.set(input.sessionId, entry);
  }

  entry.context = {
    feature: input.feature,
    nodeId: input.nodeId,
    sessionId: input.sessionId
  };

  return {
    getState() {
      return entry.store.getState();
    },
    retain() {
      entry.refCount += 1;
      if (entry.retainTimer !== null) {
        clearTimeout(entry.retainTimer);
        entry.retainTimer = null;
      }
      ensureRecoveryStarted(entry);
    },
    release() {
      entry.release();
    },
    resize({ cols, rows }) {
      return entry.context.feature.transport.resize({
        cols,
        rows,
        sessionId: entry.context.sessionId
      });
    },
    subscribe(listener) {
      return entry.store.subscribe(listener);
    },
    write(data, encoding = "utf8") {
      if (!entry.terminalWritable) {
        return;
      }
      entry.inputQueue.enqueue(data, encoding);
      if (!entry.runtimeWriteReady) {
        ensureRecoveryStarted(entry);
        return;
      }
      drainReadyTerminalInput(entry);
    }
  };
}

function createTerminalSessionControllerEntry(input: {
  feature: TerminalNodeFeature;
  nodeId: string;
  reconnect?: TerminalSessionReconnectOptions;
  retainMs: number;
  sessionId: string;
}) {
  const transportRuntime = acquireTerminalSessionTransportRuntime({
    sessionId: input.sessionId,
    transport: input.feature.transport
  });
  const inputQueue = createBufferedTerminalInputQueue();
  const store = createTerminalSessionControllerStore({
    maxScrollbackChars: resolveMaxScrollbackChars(input.feature.limits)
  });

  const entry = {
    context: {
      feature: input.feature,
      nodeId: input.nodeId,
      sessionId: input.sessionId
    },
    disposed: false,
    inputDrainPromise: null,
    inputQueue,
    recovery: null as unknown as TerminalSessionRecoveryHandle,
    recoveryAttempt: 0,
    recoveryReadyAt: null,
    recoveryRequested: false,
    recoveryTimerCancel: null,
    recoveryTimerGeneration: 0,
    reconnect: resolveReconnectPolicy(input.reconnect),
    refCount: 0,
    release: () => undefined,
    retainTimer: null,
    runtimeWriteReady: false,
    startPromise: null,
    store,
    terminalWritable: true,
    teardown: () => undefined,
    transportRuntime
  } as TerminalSessionControllerEntry;

  entry.release = () => {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0 || entry.retainTimer !== null) {
      return;
    }
    cancelRecoveryRetry(entry);
    entry.retainTimer = setTimeout(() => {
      entry.retainTimer = null;
      if (entry.refCount > 0) {
        return;
      }
      entry.teardown();
      controllerRegistry.delete(entry.context.sessionId);
    }, input.retainMs);
  };

  entry.teardown = () => {
    if (entry.disposed) {
      return;
    }
    entry.disposed = true;
    cancelRecoveryRetry(entry);
    inputQueue.reset();
    entry.runtimeWriteReady = false;
    entry.recovery.dispose();
    transportRuntime.release();
    store.clearListeners();
  };

  entry.recovery = createTerminalSessionRecovery({
    diagnostics: createTerminalSessionRecoveryDiagnostics({
      diagnostics: input.feature.diagnostics,
      nodeId: input.nodeId,
      sessionId: input.sessionId
    }),
    flushInputQueue() {
      return flushTerminalInput(entry);
    },
    onRecoverableDetach() {
      requestRecovery(entry);
    },
    onTerminalUnavailable() {
      entry.terminalWritable = false;
      entry.runtimeWriteReady = false;
      entry.recoveryReadyAt = null;
      entry.recoveryRequested = false;
      cancelRecoveryRetry(entry);
      inputQueue.reset();
    },
    onWriteReadyChange(ready) {
      if (entry.disposed) {
        return;
      }
      entry.runtimeWriteReady = ready;
      if (ready && inputQueue.hasPending()) {
        drainReadyTerminalInput(entry);
      }
    },
    replayGapMessage: input.feature.i18n.t("recovery.replayGap"),
    sessionId: input.sessionId,
    snapshotTruncatedMessage: input.feature.i18n.t(
      "recovery.snapshotTruncated"
    ),
    store,
    transportRuntime
  });

  return entry;
}

function ensureRecoveryStarted(entry: TerminalSessionControllerEntry) {
  if (
    entry.disposed ||
    entry.refCount === 0 ||
    !entry.terminalWritable ||
    entry.startPromise !== null ||
    entry.recoveryTimerCancel !== null ||
    entry.runtimeWriteReady
  ) {
    return;
  }
  startRecovery(entry);
}

function requestRecovery(entry: TerminalSessionControllerEntry) {
  if (entry.disposed || entry.refCount === 0 || !entry.terminalWritable) {
    return;
  }
  if (
    entry.recoveryReadyAt !== null &&
    Date.now() - entry.recoveryReadyAt >= reconnectStableResetMs
  ) {
    entry.recoveryAttempt = 0;
  }
  entry.recoveryReadyAt = null;
  entry.recoveryRequested = true;
  if (entry.startPromise === null) {
    scheduleRecoveryRetry(entry);
  }
}

function startRecovery(entry: TerminalSessionControllerEntry) {
  if (
    entry.disposed ||
    entry.refCount === 0 ||
    !entry.terminalWritable ||
    entry.startPromise !== null ||
    entry.runtimeWriteReady
  ) {
    return;
  }
  entry.recoveryRequested = false;
  const startPromise = entry.recovery.start();
  entry.startPromise = startPromise;
  void startPromise.then(
    (ready) => completeRecoveryAttempt(entry, startPromise, ready),
    () => completeRecoveryAttempt(entry, startPromise, false)
  );
}

function completeRecoveryAttempt(
  entry: TerminalSessionControllerEntry,
  startPromise: Promise<boolean>,
  ready: boolean
) {
  if (entry.startPromise !== startPromise) {
    return;
  }
  entry.startPromise = null;
  if (ready && !entry.recoveryRequested) {
    entry.recoveryReadyAt = Date.now();
    return;
  }
  scheduleRecoveryRetry(entry);
}

function scheduleRecoveryRetry(entry: TerminalSessionControllerEntry) {
  if (
    entry.disposed ||
    entry.refCount === 0 ||
    !entry.terminalWritable ||
    entry.startPromise !== null ||
    entry.recoveryTimerCancel !== null
  ) {
    return;
  }
  const delayMs = Math.min(
    entry.reconnect.maxDelayMs,
    entry.reconnect.initialDelayMs * 2 ** Math.min(entry.recoveryAttempt, 30)
  );
  entry.recoveryAttempt += 1;
  const timerGeneration = entry.recoveryTimerGeneration + 1;
  entry.recoveryTimerGeneration = timerGeneration;
  let timerActive = true;
  const cancelScheduled = entry.reconnect.schedule(() => {
    if (!timerActive) {
      return;
    }
    timerActive = false;
    if (entry.recoveryTimerGeneration !== timerGeneration) {
      return;
    }
    entry.recoveryTimerCancel = null;
    startRecovery(entry);
  }, delayMs);
  if (timerActive) {
    entry.recoveryTimerCancel = () => {
      timerActive = false;
      cancelScheduled();
    };
  }
}

function cancelRecoveryRetry(entry: TerminalSessionControllerEntry) {
  entry.recoveryTimerGeneration += 1;
  entry.recoveryTimerCancel?.();
  entry.recoveryTimerCancel = null;
}

function resolveReconnectPolicy(
  input: TerminalSessionReconnectOptions | undefined
): TerminalSessionReconnectPolicy {
  const initialDelayMs = normalizeDelay(
    input?.initialDelayMs,
    defaultReconnectInitialDelayMs
  );
  return {
    initialDelayMs,
    maxDelayMs: Math.max(
      initialDelayMs,
      normalizeDelay(input?.maxDelayMs, defaultReconnectMaxDelayMs)
    ),
    schedule: input?.schedule ?? scheduleTimeout
  };
}

function normalizeDelay(value: number | undefined, fallback: number) {
  return Number.isFinite(value) && value !== undefined
    ? Math.max(0, Math.floor(value))
    : fallback;
}

function scheduleTimeout(callback: () => void, delayMs: number) {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function resolveMaxScrollbackChars(limits: TerminalNodeLimits) {
  return Math.max(limits.maxScrollbackLines * 160, 400_000);
}

function drainReadyTerminalInput(entry: TerminalSessionControllerEntry) {
  if (entry.inputDrainPromise !== null) {
    return;
  }
  void flushTerminalInput(entry);
}

function flushTerminalInput(entry: TerminalSessionControllerEntry) {
  if (entry.inputDrainPromise !== null) {
    return entry.inputDrainPromise;
  }
  const drainPromise = writeQueuedTerminalInput({
    queue: entry.inputQueue,
    sessionId: entry.context.sessionId,
    transport: entry.context.feature.transport
  });
  entry.inputDrainPromise = drainPromise;
  void drainPromise.then(
    () => {
      clearInputDrain(entry, drainPromise);
      if (
        !entry.disposed &&
        entry.terminalWritable &&
        entry.runtimeWriteReady &&
        entry.inputQueue.hasPending()
      ) {
        drainReadyTerminalInput(entry);
      }
    },
    (error: unknown) => {
      handleTerminalInputFailure(entry, error);
      clearInputDrain(entry, drainPromise);
    }
  );
  return drainPromise;
}

function handleTerminalInputFailure(
  entry: TerminalSessionControllerEntry,
  error: unknown
) {
  if (entry.disposed || !entry.terminalWritable) {
    return;
  }
  entry.runtimeWriteReady = false;
  entry.store.setInputReady(false);
  requestRecovery(entry);
  entry.context.feature.diagnostics.log("write-error", {
    nodeId: entry.context.nodeId,
    sessionId: entry.context.sessionId
  });
  entry.store.setSurfaceError(errorMessage(error));
}

function clearInputDrain(
  entry: TerminalSessionControllerEntry,
  drainPromise: Promise<void>
) {
  if (entry.inputDrainPromise === drainPromise) {
    entry.inputDrainPromise = null;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
