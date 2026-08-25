import type {
  TerminalTransport,
  TerminalWriteEncoding
} from "../contracts/index.ts";

export interface QueuedTerminalInput {
  data: string;
  encoding: TerminalWriteEncoding;
}

export interface BufferedTerminalInputQueue {
  enqueue(data: string, encoding?: TerminalWriteEncoding): void;
  flush(writer: (entry: QueuedTerminalInput) => Promise<void>): Promise<void>;
  hasPending(): boolean;
  reset(): void;
}

export function createBufferedTerminalInputQueue(): BufferedTerminalInputQueue {
  const entries: QueuedTerminalInput[] = [];

  return {
    enqueue(data, encoding = "utf8") {
      if (data.length === 0) {
        return;
      }
      entries.push({ data, encoding });
    },
    async flush(writer) {
      while (entries.length > 0) {
        const entry = entries[0];
        if (!entry) {
          return;
        }
        await writer(entry);
        entries.shift();
      }
    },
    hasPending() {
      return entries.length > 0;
    },
    reset() {
      entries.length = 0;
    }
  };
}

export async function writeQueuedTerminalInput(input: {
  queue: BufferedTerminalInputQueue;
  sessionId: string;
  transport: Pick<TerminalTransport, "write">;
}): Promise<void> {
  await input.queue.flush((entry) =>
    input.transport.write({
      data: entry.data,
      encoding: entry.encoding,
      provenance: "user",
      sessionId: input.sessionId
    })
  );
}
