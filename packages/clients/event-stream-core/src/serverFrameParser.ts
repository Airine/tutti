import type { EventStreamServerFrame } from "./eventStreamClient.ts";

interface EventStreamServerFrameProtocol {
  assertValidServerFrame(frame: unknown): void;
  catalogRevision: string;
  protocolVersion: number;
}

type ParsedServerFrame<TServerEvent> =
  | { frame: EventStreamServerFrame<TServerEvent>; ok: true }
  | { error: Error; ok: false };

export function createEventStreamFrameError(frame: {
  code?: string;
  message?: string;
}): Error {
  return new Error(frame.message || frame.code || "Event stream error.");
}

export function parseEventStreamServerFrame<TServerEvent>(
  data: unknown,
  protocol: EventStreamServerFrameProtocol
): ParsedServerFrame<TServerEvent> {
  if (typeof data !== "string") {
    return {
      error: new Error(
        "Event stream received a non-text server frame during handshake."
      ),
      ok: false
    };
  }

  try {
    const frame = JSON.parse(data) as unknown;
    const readyMismatchError = getReadyCompatibilityError(frame, protocol);
    if (readyMismatchError) {
      return {
        error: readyMismatchError,
        ok: false
      };
    }

    protocol.assertValidServerFrame(frame);
    return {
      frame: frame as EventStreamServerFrame<TServerEvent>,
      ok: true
    };
  } catch (error) {
    // Preserve the validator's message: "unexpected property X on topic Y"
    // is the whole diagnosis when producer and schema drift apart.
    const cause = error instanceof Error ? error.message : String(error);
    return {
      error: new Error(
        `Event stream received an invalid server frame: ${cause}`
      ),
      ok: false
    };
  }
}

function getReadyCompatibilityError(
  frame: unknown,
  protocol: EventStreamServerFrameProtocol
): Error | null {
  if (!isRecord(frame) || frame.kind !== "ready") {
    return null;
  }

  if (frame.protocolVersion !== protocol.protocolVersion) {
    return new Error(
      `Event stream protocol version mismatch. Expected ${protocol.protocolVersion}, received ${String(frame.protocolVersion)}.`
    );
  }

  if (frame.catalogRevision !== protocol.catalogRevision) {
    return new Error(
      `Event stream catalog revision mismatch. Expected ${protocol.catalogRevision}, received ${String(frame.catalogRevision)}.`
    );
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
