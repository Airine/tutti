import assert from "node:assert/strict";
import test from "node:test";
import type { TerminalOutputChunk } from "../contracts/index.ts";
import { createTerminalSessionControllerStore } from "../core/sessionControllerStore.ts";
import {
  projectTerminalOutputWrites,
  resolveTerminalOutputWriteMode
} from "./terminalOutputWrites.ts";

test("terminal output keeps split UTF-8 frames as distinct xterm byte writes", () => {
  const store = createTerminalSessionControllerStore({
    maxScrollbackChars: 1_000
  });
  store.replaceRawOutput("", new Uint8Array());
  store.appendRawOutput("lossy-first", new Uint8Array([0xe4, 0xbd]));
  store.appendRawOutput("lossy-second", new Uint8Array([0xa0]));

  const state = store.getState();
  assert.equal(state.rawOutput, "你");
  assert.deepEqual(
    state.outputChunks.map((chunk) => chunk.data),
    ["", "你"]
  );

  const xtermWrites = projectTerminalOutputWrites({
    chunks: state.outputChunks,
    sessionId: "term-byte-split"
  });
  assert.equal(xtermWrites.length, 2);
  assert.ok(xtermWrites[0] instanceof Uint8Array);
  assert.ok(xtermWrites[1] instanceof Uint8Array);
  assert.deepEqual(Array.from(xtermWrites[0] as Uint8Array), [0xe4, 0xbd]);
  assert.deepEqual(Array.from(xtermWrites[1] as Uint8Array), [0xa0]);
});

test("terminal output preserves string transforms for byte-capable transports", () => {
  const chunks: TerminalOutputChunk[] = [
    {
      bytes: new Uint8Array([0x68, 0x69]),
      data: "hi",
      ordinal: 1
    }
  ];

  assert.deepEqual(
    projectTerminalOutputWrites({
      chunks,
      outputTransform({ data }) {
        return data.toUpperCase();
      },
      sessionId: "term-transform"
    }),
    ["HI"]
  );
});

test("terminal byte continuity reset drops pending decoder state and output", () => {
  const store = createTerminalSessionControllerStore({
    maxScrollbackChars: 1_000
  });
  store.appendRawOutput("", new Uint8Array([0xe4, 0xbd]));
  const beforeReset = store.getState().byteContinuityEpoch;

  store.resetByteContinuity();
  store.appendRawOutput("", new Uint8Array([0xa0]));

  const state = store.getState();
  assert.equal(state.byteContinuityEpoch, beforeReset + 1);
  assert.equal(state.rawOutput, "�");
  assert.equal(state.outputChunks.length, 1);
  assert.deepEqual(Array.from(state.outputChunks[0]?.bytes ?? []), [0xa0]);
});

test("authoritative snapshots replace matching screen caches and preserve a split UTF-8 tail", () => {
  const snapshotChunks: TerminalOutputChunk[] = [
    {
      bytes: new Uint8Array([0x41, 0xe4, 0xbd]),
      data: "A",
      ordinal: 1
    }
  ];
  assert.equal(
    resolveTerminalOutputWriteMode({
      chunks: snapshotChunks,
      chunksAreContiguous: true,
      epochChanged: true,
      hasOutputTransform: false,
      planReset: false,
      rawOutputEmpty: false
    }),
    "replace"
  );

  const decoder = new TextDecoder();
  const snapshotWrites = projectTerminalOutputWrites({
    chunks: snapshotChunks,
    sessionId: "term-snapshot-prefix"
  });
  const continuationWrites = projectTerminalOutputWrites({
    chunks: [
      {
        bytes: new Uint8Array([0xa0]),
        data: "你",
        ordinal: 2
      }
    ],
    sessionId: "term-snapshot-prefix"
  });
  assert.equal(
    [...snapshotWrites, ...continuationWrites]
      .map((write) =>
        typeof write === "string"
          ? write
          : decoder.decode(write, { stream: true })
      )
      .join(""),
    "A你"
  );
});
