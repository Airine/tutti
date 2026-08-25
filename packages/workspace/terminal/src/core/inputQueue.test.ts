import assert from "node:assert/strict";
import test from "node:test";
import {
  createBufferedTerminalInputQueue,
  writeQueuedTerminalInput
} from "./inputQueue.ts";

test("buffered terminal input queue preserves binary and utf8 ordering", async () => {
  const queue = createBufferedTerminalInputQueue();
  const writes: Array<{ data: string; encoding?: string }> = [];

  queue.enqueue("ls\n");
  queue.enqueue("\u0003", "binary");
  assert.equal(queue.hasPending(), true);

  await writeQueuedTerminalInput({
    queue,
    sessionId: "term-1",
    transport: {
      async write(input) {
        writes.push({
          data: input.data,
          encoding: input.encoding
        });
      }
    }
  });

  assert.deepEqual(writes, [
    {
      data: "ls\n",
      encoding: "utf8"
    },
    {
      data: "\u0003",
      encoding: "binary"
    }
  ]);
  assert.equal(queue.hasPending(), false);
});

test("buffered terminal input queue retains the failed entry and its suffix", async () => {
  const queue = createBufferedTerminalInputQueue();
  const writes: string[] = [];
  queue.enqueue("first");
  queue.enqueue("second");

  await assert.rejects(
    queue.flush(async () => {
      throw new Error("write failed");
    }),
    /write failed/
  );
  assert.equal(queue.hasPending(), true);
  await queue.flush(async (entry) => {
    writes.push(entry.data);
  });

  assert.deepEqual(writes, ["first", "second"]);
  assert.equal(queue.hasPending(), false);
});
