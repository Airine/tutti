import type {
  TerminalOutputChunk,
  TerminalOutputTransform
} from "../contracts/index.ts";
import type { TerminalSurfaceDiagnostics } from "../core/sessionDiagnostics.ts";
import { resolveTerminalSurfaceOutputPlan } from "./terminalSurfaceOutputPlan.ts";
import {
  projectTerminalOutputWrites,
  resolveTerminalOutputWriteMode,
  type TerminalWriteData
} from "./terminalOutputWrites.ts";

type TerminalSurfaceOutputWriteMode = "append" | "cache" | "replace";
type WriteFlushHandle = number;

export interface TerminalSurfaceOutputWriter {
  reset(): void;
  write(data: TerminalWriteData, callback: () => void): void;
}

export interface TerminalSurfaceOutputCoordinator {
  clearPendingWrites(): void;
  getCommittedRawOutput(): string;
  hasPendingWrites(): boolean;
  seedCommittedRawOutput(rawOutput: string): void;
  syncOutput(
    rawOutput: string,
    contentEpoch: number,
    outputChunks: readonly TerminalOutputChunk[]
  ): void;
}

export function createTerminalSurfaceOutputCoordinator(input: {
  cancelWriteFlush?: (handle: WriteFlushHandle) => void;
  clearPendingReveal(): void;
  diagnostics: TerminalSurfaceDiagnostics;
  maxWriteBatchBytes: number;
  onReset(): void;
  onWriteQueued(
    mode: TerminalSurfaceOutputWriteMode,
    bytes: number,
    remainingChunkCount: number
  ): void;
  outputTransform?: TerminalOutputTransform;
  scheduleWriteFlush?: (callback: () => void) => WriteFlushHandle;
  sessionId: string;
  writer: TerminalSurfaceOutputWriter;
}): TerminalSurfaceOutputCoordinator {
  let contentEpoch = 0;
  let committedOutputOrdinal = 0;
  let committedRawOutput = "";
  let pendingWriteFrame: WriteFlushHandle | null = null;
  let pendingWriteChunks: TerminalWriteData[] = [];
  const scheduleWriteFlush =
    input.scheduleWriteFlush ?? scheduleTerminalOutputWriteFlush;
  const cancelWriteFlush =
    input.cancelWriteFlush ?? cancelTerminalOutputWriteFlush;

  return {
    clearPendingWrites,
    getCommittedRawOutput() {
      return committedRawOutput;
    },
    hasPendingWrites() {
      return pendingWriteFrame !== null || pendingWriteChunks.length > 0;
    },
    seedCommittedRawOutput(rawOutput) {
      committedRawOutput = rawOutput;
    },
    syncOutput(rawOutput, nextContentEpoch, outputChunks) {
      const plan = resolveTerminalSurfaceOutputPlan({
        committedRawOutput,
        contentEpoch,
        nextContentEpoch,
        rawOutput
      });
      const epochChanged = nextContentEpoch !== contentEpoch;
      const unseenChunks = epochChanged
        ? outputChunks
        : outputChunks.filter(
            (chunk) => chunk.ordinal > committedOutputOrdinal
          );
      const hasAuthoritativeUnseenBytes = unseenChunks.some(
        (chunk) => chunk.bytes && chunk.bytes.byteLength > 0
      );
      input.diagnostics.outputSync({
        contentEpoch: nextContentEpoch,
        nextCommittedBytes:
          plan?.nextCommittedRawOutput.length ?? committedRawOutput.length,
        plan:
          !plan && hasAuthoritativeUnseenBytes
            ? "append"
            : resolveOutputSyncPlan(plan),
        previousCommittedBytes: committedRawOutput.length,
        rawBytes: rawOutput.length,
        writeBytes:
          unseenChunks.length > 0
            ? terminalOutputChunksSize(unseenChunks)
            : (plan?.write?.length ?? 0)
      });
      if (!plan && !hasAuthoritativeUnseenBytes) {
        committedOutputOrdinal = lastTerminalOutputOrdinal(
          outputChunks,
          committedOutputOrdinal
        );
        return;
      }

      contentEpoch = nextContentEpoch;
      const chunksAreContiguous =
        unseenChunks.length > 0 &&
        (epochChanged ||
          unseenChunks[0]?.ordinal === committedOutputOrdinal + 1);
      const outputWriteMode = resolveTerminalOutputWriteMode({
        chunks: unseenChunks,
        chunksAreContiguous,
        epochChanged,
        hasOutputTransform: input.outputTransform !== undefined,
        planReset: plan?.reset ?? false,
        rawOutputEmpty: rawOutput.length === 0
      });
      if (outputWriteMode) {
        if (outputWriteMode === "replace") {
          replaceTerminalViewChunks(unseenChunks);
        } else {
          writeTerminalChunks(unseenChunks);
        }
      } else if (plan) {
        if (plan.reset && plan.write) {
          replaceTerminalView(plan.write);
        } else if (plan.reset) {
          resetTerminalView();
        }
        if (plan.write && !plan.reset) {
          writeToTerminal(plan.write);
        }
      }
      committedRawOutput = plan?.nextCommittedRawOutput ?? rawOutput;
      committedOutputOrdinal = lastTerminalOutputOrdinal(
        outputChunks,
        committedOutputOrdinal
      );
    }
  };

  function clearPendingWrites() {
    pendingWriteChunks = [];
    if (pendingWriteFrame === null) {
      return;
    }
    cancelWriteFlush(pendingWriteFrame);
    pendingWriteFrame = null;
  }

  function flushPendingWrites() {
    pendingWriteFrame = null;
    const batch = drainTerminalWriteData(
      pendingWriteChunks,
      input.maxWriteBatchBytes
    );
    pendingWriteChunks = batch.remainingChunks;
    if (!batch.nextWrite) {
      return;
    }

    const nextWrite = batch.nextWrite;
    input.writer.write(nextWrite, () => {
      input.onWriteQueued(
        "append",
        terminalWriteDataSize(nextWrite),
        pendingWriteChunks.length
      );
      if (pendingWriteChunks.length > 0) {
        requestWriteFlush();
      }
    });
  }

  function requestWriteFlush() {
    if (pendingWriteFrame !== null) {
      return;
    }
    pendingWriteFrame = scheduleWriteFlush(flushPendingWrites);
  }

  function resetTerminalView() {
    input.clearPendingReveal();
    clearPendingWrites();
    input.writer.reset();
    input.onReset();
  }

  function replaceTerminalView(data: string) {
    const transformed =
      input.outputTransform?.({ data, sessionId: input.sessionId }) ?? data;
    if (transformed == null || transformed === "") {
      return;
    }
    input.clearPendingReveal();
    clearPendingWrites();
    input.writer.reset();
    input.writer.write(transformed, () => {
      input.onWriteQueued("replace", transformed.length, 0);
    });
  }

  function replaceTerminalViewChunks(chunks: readonly TerminalOutputChunk[]) {
    input.clearPendingReveal();
    clearPendingWrites();
    input.writer.reset();
    writeTerminalChunks(chunks);
  }

  function scheduleTerminalWrite(data: TerminalWriteData) {
    pendingWriteChunks.push(data);
    requestWriteFlush();
  }

  function writeTerminalChunks(chunks: readonly TerminalOutputChunk[]) {
    const writes = projectTerminalOutputWrites({
      chunks,
      outputTransform: input.outputTransform,
      sessionId: input.sessionId
    });
    for (const write of writes) {
      scheduleTerminalWrite(write);
    }
  }

  function writeToTerminal(data: string) {
    const transformed =
      input.outputTransform?.({ data, sessionId: input.sessionId }) ?? data;
    if (transformed == null || transformed === "") {
      return;
    }
    scheduleTerminalWrite(transformed);
  }
}

function drainTerminalWriteData(
  chunks: TerminalWriteData[],
  maxBytes: number
): {
  nextWrite: TerminalWriteData | null;
  remainingChunks: TerminalWriteData[];
} {
  const [first, ...remainingChunks] = chunks;
  if (first === undefined) {
    return { nextWrite: null, remainingChunks };
  }
  const limit = Math.max(1, maxBytes);
  if (typeof first === "string") {
    if (first.length <= limit) {
      return { nextWrite: first, remainingChunks };
    }
    return {
      nextWrite: first.slice(0, limit),
      remainingChunks: [first.slice(limit), ...remainingChunks]
    };
  }
  if (first.byteLength <= limit) {
    return { nextWrite: first, remainingChunks };
  }
  return {
    nextWrite: first.slice(0, limit),
    remainingChunks: [first.slice(limit), ...remainingChunks]
  };
}

function terminalWriteDataSize(data: TerminalWriteData): number {
  return typeof data === "string" ? data.length : data.byteLength;
}

function terminalOutputChunksSize(
  chunks: readonly TerminalOutputChunk[]
): number {
  return chunks.reduce(
    (total, chunk) => total + (chunk.bytes?.byteLength ?? chunk.data.length),
    0
  );
}

function lastTerminalOutputOrdinal(
  chunks: readonly TerminalOutputChunk[],
  fallback: number
): number {
  return chunks.at(-1)?.ordinal ?? fallback;
}

function resolveOutputSyncPlan(
  plan: ReturnType<typeof resolveTerminalSurfaceOutputPlan>
): "append" | "replace" | "reset" | "skip" {
  if (!plan) {
    return "skip";
  }
  if (plan.reset && plan.write) {
    return "replace";
  }
  if (plan.reset) {
    return "reset";
  }
  return "append";
}

function scheduleTerminalOutputWriteFlush(
  callback: () => void
): WriteFlushHandle {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(callback);
  }
  return window.setTimeout(callback, 0);
}

function cancelTerminalOutputWriteFlush(handle: WriteFlushHandle): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(handle);
    return;
  }
  clearTimeout(handle);
}
