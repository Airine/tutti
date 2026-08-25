import { truncateTerminalScrollback } from "./scrollback.ts";
import type { TerminalOutputChunk } from "../contracts/index.ts";

export interface TerminalSessionControllerState {
  byteContinuityEpoch: number;
  contentEpoch: number;
  inputReady: boolean;
  outputChunks: readonly TerminalOutputChunk[];
  rawOutput: string;
  surfaceError: string | null;
}

export interface TerminalSessionControllerStore {
  appendRawOutput(data: string, bytes?: Uint8Array): void;
  clearListeners(): void;
  getState(): TerminalSessionControllerState;
  replaceRawOutput(rawOutput: string, bytes?: Uint8Array): void;
  resetByteContinuity(): void;
  setInputReady(inputReady: boolean): void;
  setSurfaceError(surfaceError: string | null): void;
  subscribe(listener: () => void): () => void;
}

const initialState: TerminalSessionControllerState = {
  byteContinuityEpoch: 0,
  contentEpoch: 0,
  inputReady: false,
  outputChunks: [],
  rawOutput: "",
  surfaceError: null
};

export function createTerminalSessionControllerStore(input: {
  maxScrollbackChars: number;
}): TerminalSessionControllerStore {
  let state = initialState;
  let nextOutputOrdinal = 0;
  let outputChunkBytes = 0;
  let utf8Decoder = new TextDecoder();
  const listeners = new Set<() => void>();
  const maxOutputChunkBytes = Math.max(input.maxScrollbackChars * 4, 1);

  return {
    appendRawOutput(data, bytes) {
      const projectedData = bytes
        ? utf8Decoder.decode(bytes, { stream: true })
        : data;
      const chunk = createOutputChunk({
        bytes,
        data: projectedData,
        ordinal: nextOutputOrdinal + 1
      });
      if (!chunk) {
        return;
      }
      nextOutputOrdinal = chunk.ordinal;
      const nextOutput = truncateTerminalScrollback(
        `${state.rawOutput}${chunk.data}`,
        {
          maxChars: input.maxScrollbackChars
        }
      );
      const nextChunks = [...state.outputChunks, chunk];
      outputChunkBytes += terminalOutputChunkSize(chunk);
      while (nextChunks.length > 1 && outputChunkBytes > maxOutputChunkBytes) {
        const removed = nextChunks.shift();
        if (removed) {
          outputChunkBytes -= terminalOutputChunkSize(removed);
        }
      }
      state = {
        ...state,
        outputChunks: nextChunks,
        rawOutput: nextOutput
      };
      emitState(listeners);
    },
    clearListeners() {
      listeners.clear();
    },
    getState() {
      return state;
    },
    replaceRawOutput(rawOutput, bytes) {
      utf8Decoder = new TextDecoder();
      const projectedOutput = bytes
        ? utf8Decoder.decode(bytes, { stream: true })
        : rawOutput;
      const chunk = createOutputChunk({
        bytes,
        data: projectedOutput,
        ordinal: nextOutputOrdinal + 1
      });
      if (chunk) {
        nextOutputOrdinal = chunk.ordinal;
      }
      outputChunkBytes = chunk ? terminalOutputChunkSize(chunk) : 0;
      state = {
        ...state,
        contentEpoch: state.contentEpoch + 1,
        outputChunks: chunk ? [chunk] : [],
        rawOutput: truncateTerminalScrollback(projectedOutput, {
          maxChars: input.maxScrollbackChars
        })
      };
      emitState(listeners);
    },
    resetByteContinuity() {
      utf8Decoder = new TextDecoder();
      outputChunkBytes = 0;
      state = {
        ...state,
        byteContinuityEpoch: state.byteContinuityEpoch + 1,
        contentEpoch: state.contentEpoch + 1,
        outputChunks: [],
        rawOutput: ""
      };
      emitState(listeners);
    },
    setInputReady(inputReady) {
      if (state.inputReady === inputReady) {
        return;
      }
      state = {
        ...state,
        inputReady
      };
      emitState(listeners);
    },
    setSurfaceError(surfaceError) {
      if (state.surfaceError === surfaceError) {
        return;
      }
      state = {
        ...state,
        surfaceError
      };
      emitState(listeners);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

function createOutputChunk(input: {
  bytes?: Uint8Array;
  data: string;
  ordinal: number;
}): TerminalOutputChunk | null {
  if (input.bytes) {
    if (input.bytes.byteLength === 0) {
      return null;
    }
    return {
      bytes: input.bytes.slice(),
      data: input.data,
      ordinal: input.ordinal
    };
  }
  if (!input.data) {
    return null;
  }
  return {
    data: input.data,
    ordinal: input.ordinal
  };
}

function terminalOutputChunkSize(chunk: TerminalOutputChunk): number {
  return chunk.bytes?.byteLength ?? chunk.data.length;
}

function emitState(listeners: Set<() => void>) {
  for (const listener of listeners) {
    listener();
  }
}
