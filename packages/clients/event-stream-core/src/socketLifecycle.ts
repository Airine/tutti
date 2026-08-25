import type { EventStreamSocket } from "./eventStreamClient.ts";

export interface EventStreamSocketListeners {
  close: (event: CloseEvent) => void;
  error: (event: Event) => void;
  message: (event: MessageEvent) => void;
}

export function defaultEventStreamSocketFactory(
  url: string
): EventStreamSocket {
  return new WebSocket(url);
}

export function detachEventStreamSocketListeners(
  socket: EventStreamSocket,
  listeners: EventStreamSocketListeners | null
): void {
  if (!listeners) {
    return;
  }

  socket.removeEventListener("message", listeners.message);
  socket.removeEventListener("error", listeners.error);
  socket.removeEventListener("close", listeners.close);
}

export function createEventStreamCloseError(event: CloseEvent): Error {
  const suffix = event.reason ? `: ${event.reason}` : "";
  return new Error(`Event stream closed (${event.code || 1006})${suffix}.`);
}
