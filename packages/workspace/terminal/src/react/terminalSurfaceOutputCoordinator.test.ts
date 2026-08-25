import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalOutputChunk } from "../contracts/index.ts";
import type { TerminalSurfaceDiagnostics } from "../core/sessionDiagnostics.ts";
import type { TerminalWriteData } from "./terminalOutputWrites.ts";
import {
  createTerminalSurfaceOutputCoordinator,
  type TerminalSurfaceOutputWriter
} from "./terminalSurfaceOutputCoordinator.ts";

test("terminal surface output coordinator owns byte continuity and bounded writes", () => {
  const scheduler = createManualWriteScheduler();
  const writer = createRecordingOutputWriter();
  const syncs: Array<Parameters<TerminalSurfaceDiagnostics["outputSync"]>[0]> =
    [];
  const queued: Array<{
    bytes: number;
    mode: string;
    remainingChunkCount: number;
  }> = [];
  const coordinator = createTerminalSurfaceOutputCoordinator({
    cancelWriteFlush: scheduler.cancel,
    clearPendingReveal() {},
    diagnostics: createOutputDiagnostics(syncs),
    maxWriteBatchBytes: 2,
    onReset() {},
    onWriteQueued(mode, bytes, remainingChunkCount) {
      queued.push({ bytes, mode, remainingChunkCount });
    },
    scheduleWriteFlush: scheduler.schedule,
    sessionId: "term-byte-continuity",
    writer
  });
  const initialChunks: TerminalOutputChunk[] = [
    {
      bytes: new Uint8Array([0xe4, 0xbd]),
      data: "",
      ordinal: 1
    },
    {
      bytes: new Uint8Array([0xa0]),
      data: "你",
      ordinal: 2
    }
  ];

  coordinator.syncOutput("你", 1, initialChunks);
  assert.equal(writer.resetCalls, 1);
  assert.equal(coordinator.hasPendingWrites(), true);
  scheduler.flushAll();

  assert.deepEqual(writer.writes.map(copyWriteData), [
    new Uint8Array([0xe4, 0xbd]),
    new Uint8Array([0xa0])
  ]);
  assert.deepEqual(queued, [
    { bytes: 2, mode: "append", remainingChunkCount: 1 },
    { bytes: 1, mode: "append", remainingChunkCount: 0 }
  ]);
  assert.equal(coordinator.getCommittedRawOutput(), "你");
  assert.equal(coordinator.hasPendingWrites(), false);
  assert.equal(syncs[0]?.plan, "replace");
  assert.equal(syncs[0]?.writeBytes, 3);

  coordinator.syncOutput("你", 1, initialChunks);
  scheduler.flushAll();
  assert.equal(writer.writes.length, 2);
  assert.equal(syncs[1]?.plan, "skip");

  coordinator.syncOutput("你!", 1, [
    ...initialChunks,
    { bytes: new Uint8Array([0x21]), data: "!", ordinal: 3 }
  ]);
  scheduler.flushAll();
  assert.deepEqual(copyWriteData(writer.writes[2]), new Uint8Array([0x21]));
  assert.equal(writer.resetCalls, 1);
  assert.equal(coordinator.getCommittedRawOutput(), "你!");
});

test("terminal surface output coordinator cancels pending batches", () => {
  const scheduler = createManualWriteScheduler();
  const writer = createRecordingOutputWriter();
  const coordinator = createTerminalSurfaceOutputCoordinator({
    cancelWriteFlush: scheduler.cancel,
    clearPendingReveal() {},
    diagnostics: createOutputDiagnostics([]),
    maxWriteBatchBytes: 2,
    onReset() {},
    onWriteQueued() {},
    scheduleWriteFlush: scheduler.schedule,
    sessionId: "term-cancel-output",
    writer
  });

  coordinator.syncOutput("abcdef", 0, []);
  assert.equal(coordinator.hasPendingWrites(), true);
  coordinator.clearPendingWrites();
  scheduler.flushAll();

  assert.equal(coordinator.hasPendingWrites(), false);
  assert.deepEqual(writer.writes, []);
  assert.equal(scheduler.cancelCalls, 1);
});

function createManualWriteScheduler() {
  let nextHandle = 1;
  let cancelCalls = 0;
  const callbacks = new Map<number, () => void>();
  return {
    cancel(handle: number) {
      cancelCalls += 1;
      callbacks.delete(handle);
    },
    get cancelCalls() {
      return cancelCalls;
    },
    flushAll() {
      while (callbacks.size > 0) {
        const next = callbacks.entries().next().value as
          | [number, () => void]
          | undefined;
        if (!next) {
          return;
        }
        callbacks.delete(next[0]);
        next[1]();
      }
    },
    schedule(callback: () => void) {
      const handle = nextHandle;
      nextHandle += 1;
      callbacks.set(handle, callback);
      return handle;
    }
  };
}

function createRecordingOutputWriter(): TerminalSurfaceOutputWriter & {
  resetCalls: number;
  writes: TerminalWriteData[];
} {
  return {
    resetCalls: 0,
    writes: [],
    reset() {
      this.resetCalls += 1;
    },
    write(data, callback) {
      this.writes.push(copyWriteData(data));
      callback();
    }
  };
}

function createOutputDiagnostics(
  syncs: Array<Parameters<TerminalSurfaceDiagnostics["outputSync"]>[0]>
): TerminalSurfaceDiagnostics {
  return {
    dispose() {},
    mount() {},
    outputSync(input) {
      syncs.push(input);
    },
    outputWritten() {},
    resize() {}
  };
}

function copyWriteData(data: TerminalWriteData | undefined): TerminalWriteData {
  if (data === undefined) {
    throw new Error("Expected terminal write data.");
  }
  return typeof data === "string" ? data : data.slice();
}
