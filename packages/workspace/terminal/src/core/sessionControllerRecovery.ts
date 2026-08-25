import type { TerminalDataEvent } from "../contracts/index.ts";
import type { TerminalSessionRecoveryDiagnostics } from "./sessionDiagnostics.ts";
import type { TerminalSessionControllerStore } from "./sessionControllerStore.ts";
import type { TerminalSessionTransportRuntime } from "./sessionTransportRuntime.ts";

export interface TerminalSessionRecoveryHandle {
  dispose(): void;
  start(): Promise<boolean>;
}

export function createTerminalSessionRecovery(input: {
  diagnostics: TerminalSessionRecoveryDiagnostics;
  flushInputQueue: () => Promise<void>;
  onRecoverableDetach: () => void;
  onTerminalUnavailable: () => void;
  onWriteReadyChange: (ready: boolean) => void;
  replayGapMessage: string;
  sessionId: string;
  snapshotTruncatedMessage: string;
  store: TerminalSessionControllerStore;
  transportRuntime: TerminalSessionTransportRuntime;
}): TerminalSessionRecoveryHandle {
  let disposed = false;
  let generation = 0;
  let hydrationReady = false;
  let lastDataSeq: number | undefined;
  let terminalUnavailable = false;
  const hydrationReplayChunks: TerminalDataEvent[] = [];

  const invalidateHydration = () => {
    generation += 1;
    hydrationReady = false;
    hydrationReplayChunks.length = 0;
  };

  const isCurrentGeneration = (candidate: number) =>
    !disposed && !terminalUnavailable && generation === candidate;

  const appendDataEvent = (event: TerminalDataEvent) => {
    if (event.seq !== undefined) {
      if (lastDataSeq !== undefined && event.seq <= lastDataSeq) {
        return false;
      }
      lastDataSeq = event.seq;
    }
    input.store.appendRawOutput(event.data, event.bytes);
    return true;
  };

  const disposeData = input.transportRuntime.onData((event) => {
    if (disposed || event.sessionId !== input.sessionId) {
      return;
    }
    if (!hydrationReady) {
      hydrationReplayChunks.push(event);
      return;
    }
    appendDataEvent(event);
  });

  const disposeState = input.transportRuntime.onState((event) => {
    if (disposed || event.sessionId !== input.sessionId) {
      return;
    }
    if (
      typeof event.gapStartSeq === "number" &&
      typeof event.gapEndSeq === "number"
    ) {
      input.diagnostics.hydrationGap({
        fromSeq: event.gapStartSeq,
        toSeq: event.gapEndSeq
      });
      input.store.setSurfaceError(input.replayGapMessage);
      invalidateHydration();
      lastDataSeq = undefined;
      input.store.resetByteContinuity();
      input.onWriteReadyChange(false);
      input.store.setInputReady(false);
      input.onRecoverableDetach();
      return;
    }
    if (event.error) {
      input.store.setSurfaceError(event.error);
    }
    if (event.status === "detached") {
      invalidateHydration();
      input.onWriteReadyChange(false);
      input.store.setInputReady(false);
      input.onRecoverableDetach();
      return;
    }
    if (event.status === "exited" || event.status === "failed") {
      terminalUnavailable = true;
      invalidateHydration();
      input.onWriteReadyChange(false);
      input.store.setInputReady(false);
      input.onTerminalUnavailable();
    }
  });

  const disposeExit = input.transportRuntime.onExit((event) => {
    if (disposed || event.sessionId !== input.sessionId) {
      return;
    }
    terminalUnavailable = true;
    invalidateHydration();
    input.onWriteReadyChange(false);
    input.store.setInputReady(false);
    input.onTerminalUnavailable();
  });

  const disposeMetadata = input.transportRuntime.onMetadata(() => undefined);

  return {
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      invalidateHydration();
      disposeData();
      disposeState();
      disposeExit();
      disposeMetadata();
    },
    async start() {
      if (disposed || terminalUnavailable) {
        return false;
      }
      const startGeneration = generation + 1;
      generation = startGeneration;
      hydrationReady = false;
      hydrationReplayChunks.length = 0;
      input.diagnostics.hydrationStart();
      input.diagnostics.snapshotStart();

      try {
        const snapshot = await input.transportRuntime.snapshot();
        if (!isCurrentGeneration(startGeneration)) {
          return false;
        }
        lastDataSeq = snapshot.toSeq;
        input.store.replaceRawOutput(snapshot.data, snapshot.bytes);
        const snapshotState = input.store.getState();
        input.diagnostics.outputProjected({
          contentEpoch: snapshotState.contentEpoch,
          previewHead: previewTerminalOutput(snapshotState.rawOutput, "head"),
          previewTail: previewTerminalOutput(snapshotState.rawOutput, "tail"),
          rawBytes: snapshotState.rawOutput.length,
          source: "snapshot",
          writeBytes: snapshot.bytes?.byteLength ?? snapshot.data.length
        });
        if (snapshot.truncated) {
          input.store.setSurfaceError(input.snapshotTruncatedMessage);
        } else {
          input.store.setSurfaceError(null);
        }
        input.diagnostics.snapshotComplete({
          toSeq: snapshot.toSeq ?? null,
          truncated: snapshot.truncated ?? false
        });
        input.diagnostics.attachStart(snapshot.toSeq ?? null);
        await input.transportRuntime.attach(snapshot.toSeq);
        if (!isCurrentGeneration(startGeneration)) {
          return false;
        }
        hydrationReady = true;
        const replayChunks = hydrationReplayChunks.splice(0);
        const acceptedReplayChunks = replayChunks.filter(appendDataEvent);
        if (acceptedReplayChunks.length > 0) {
          const replayState = input.store.getState();
          input.diagnostics.outputProjected({
            contentEpoch: replayState.contentEpoch,
            previewHead: previewTerminalOutput(
              acceptedReplayChunks.map((chunk) => chunk.data).join(""),
              "head"
            ),
            previewTail: previewTerminalOutput(
              acceptedReplayChunks.map((chunk) => chunk.data).join(""),
              "tail"
            ),
            rawBytes: replayState.rawOutput.length,
            source: "replay",
            writeBytes: acceptedReplayChunks.reduce(
              (total, chunk) =>
                total + (chunk.bytes?.byteLength ?? chunk.data.length),
              0
            )
          });
        }
        await input.flushInputQueue();
        if (!isCurrentGeneration(startGeneration)) {
          return false;
        }
        input.onWriteReadyChange(true);
        input.store.setInputReady(true);
        input.diagnostics.attachComplete();
        input.diagnostics.hydrationComplete(acceptedReplayChunks.length);
        return true;
      } catch (error) {
        if (!isCurrentGeneration(startGeneration)) {
          return false;
        }
        hydrationReady = false;
        input.onWriteReadyChange(false);
        input.store.setInputReady(false);
        input.diagnostics.attachError();
        input.store.setSurfaceError(errorMessage(error));
        return false;
      }
    }
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function previewTerminalOutput(
  value: string,
  side: "head" | "tail",
  maxChars = 48
) {
  const slice =
    side === "head"
      ? value.slice(0, maxChars)
      : value.slice(Math.max(0, value.length - maxChars));
  return slice
    .replaceAll("\\", "\\\\")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n");
}
