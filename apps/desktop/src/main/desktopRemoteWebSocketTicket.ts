import { performance } from "node:perf_hooks";
import type { DesktopTerminalStreamUrlRequest } from "../shared/contracts/ipc.ts";
import {
  decodeAssignmentWebSocketTicketResult,
  type AssignmentWebSocketChannel,
  type AuditCorrelationInput
} from "@tutti-os/sandbox-assignment-contracts";
import type { DesktopRemoteAuthorizationLease } from "./desktopRemoteAuthorization.ts";

export interface DesktopRemoteWebSocketTicketContext {
  accessToken: string;
  assignmentId: string;
  correlation: AuditCorrelationInput;
  idempotencyKey: string;
  signal: AbortSignal;
  wsTicketUrl: string;
}

export interface DesktopRemoteWebSocketTicketClient {
  createBusinessEventStreamUrl(
    context: DesktopRemoteWebSocketTicketContext
  ): Promise<unknown>;
  createTerminalStreamUrl(
    input: DesktopRemoteWebSocketTicketContext & DesktopTerminalStreamUrlRequest
  ): Promise<unknown>;
}

export interface DesktopRemoteWebSocketTicketRegistry {
  clear(): void;
  consume(url: string): boolean;
  register(url: string): void;
}

const defaultTicketConsumptionWindowMs = 30_000;
const maximumRegisteredTickets = 256;

export function createDesktopRemoteWebSocketTicketRegistry(
  now: () => number = () => performance.now()
): DesktopRemoteWebSocketTicketRegistry {
  const tickets = new Map<string, { available: boolean; expiresAt: number }>();

  const prune = (currentTime: number): void => {
    for (const [url, ticket] of tickets) {
      if (ticket.expiresAt <= currentTime) {
        tickets.delete(url);
      }
    }
  };

  return {
    clear() {
      tickets.clear();
    },
    consume(value) {
      if (typeof value !== "string" || value.length > 8_192) {
        return false;
      }
      let url: string;
      try {
        url = new URL(value).toString();
      } catch {
        return false;
      }
      const currentTime = now();
      const ticket = tickets.get(url);
      if (!ticket || !ticket.available || ticket.expiresAt <= currentTime) {
        return false;
      }
      ticket.available = false;
      return true;
    },
    register(value) {
      const url = new URL(value).toString();
      const currentTime = now();
      prune(currentTime);
      if (tickets.has(url)) {
        throw new Error("Remote WebSocket ticket URL was reused.");
      }
      if (tickets.size >= maximumRegisteredTickets) {
        throw new Error("Remote WebSocket ticket registry is full.");
      }
      tickets.set(url, {
        available: true,
        expiresAt: currentTime + defaultTicketConsumptionWindowMs
      });
    }
  };
}

export async function requestDesktopRemoteWebSocketTicket(input: {
  accessToken: string;
  assignmentId: string;
  authorization: DesktopRemoteAuthorizationLease;
  afterSeq?: number;
  channel: AssignmentWebSocketChannel;
  epoch: number;
  idempotencyKey: string;
  register: (url: string) => void;
  request: (signal: AbortSignal) => Promise<unknown>;
  sessionId?: string;
  signal: AbortSignal;
  ticketEndpoint: string;
}): Promise<string> {
  input.authorization.assertCurrent(input.epoch);
  let value: unknown;
  try {
    value = await input.request(input.signal);
  } catch {
    // Authorization loss takes precedence over a late private-client failure.
    // While still active, never expose an injected HTTP/client error through
    // the main -> preload IPC boundary.
    input.authorization.assertCurrent(input.epoch);
    throw new Error("Remote WebSocket ticket request failed.");
  }
  input.authorization.assertCurrent(input.epoch);
  const streamUrl = normalizeDesktopRemoteWebSocketTicketResponse(
    value,
    input.assignmentId,
    input.channel,
    input.idempotencyKey,
    input.sessionId,
    input.afterSeq,
    input.ticketEndpoint,
    input.accessToken
  );
  input.authorization.assertCurrent(input.epoch);
  input.register(streamUrl);
  input.authorization.assertCurrent(input.epoch);
  return streamUrl;
}

export function normalizeDesktopRemoteWebSocketTicketResponse(
  value: unknown,
  expectedAssignmentId: string,
  expectedChannel: AssignmentWebSocketChannel,
  expectedIdempotencyKey: string,
  expectedSessionId: string | undefined,
  expectedAfterSeq: number | undefined,
  ticketEndpoint: string,
  mainOnlyAccessToken: string
): string {
  let result;
  try {
    result = decodeAssignmentWebSocketTicketResult(value);
  } catch {
    throw new Error("Remote WebSocket ticket response is invalid.");
  }
  if (
    result.receipt.assignmentId !== expectedAssignmentId ||
    result.receipt.idempotencyKey !== expectedIdempotencyKey ||
    result.ticket.assignmentId !== expectedAssignmentId ||
    result.ticket.channel !== expectedChannel ||
    result.ticket.sessionId !== expectedSessionId ||
    result.ticket.afterSeq !== expectedAfterSeq
  ) {
    throw new Error("Remote WebSocket ticket response scope does not match.");
  }
  return validateRemoteStreamUrl(
    result.ticket.url,
    ticketEndpoint,
    mainOnlyAccessToken
  );
}

function validateRemoteStreamUrl(
  value: string,
  ticketEndpoint: string,
  mainOnlyAccessToken: string
): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized !== value || value.length > 8_192) {
    throw new Error(
      "Remote WebSocket ticket must resolve to an absolute WSS URL."
    );
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(
      "Remote WebSocket ticket must resolve to an absolute WSS URL."
    );
  }
  if (
    url.protocol !== "wss:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "Remote WebSocket ticket must resolve to an absolute WSS URL."
    );
  }
  const expectedOrigin = new URL(ticketEndpoint);
  expectedOrigin.protocol = "wss:";
  if (url.origin !== expectedOrigin.origin) {
    throw new Error(
      "Remote WebSocket ticket must resolve to the configured Gateway origin."
    );
  }
  assertRemoteStreamUrlDoesNotExposeAccessToken(url, mainOnlyAccessToken);
  return url.toString();
}

function assertRemoteStreamUrlDoesNotExposeAccessToken(
  url: URL,
  accessToken: string
): void {
  const token = accessToken.trim();
  if (!token) {
    throw new Error("Remote WebSocket access token is unavailable.");
  }
  const route = `${url.hostname}${url.pathname}${url.search}`;
  const queryParts = [...url.searchParams.entries()].flat();
  const tokenRepresentations = [token];
  for (let index = 0; index < 4; index += 1) {
    const encoded = encodeURIComponent(tokenRepresentations.at(-1) ?? token);
    if (encoded === tokenRepresentations.at(-1)) {
      break;
    }
    tokenRepresentations.push(encoded);
  }
  if (
    tokenRepresentations.some(
      (candidate) =>
        route.includes(candidate) ||
        queryParts.some((part) => part.includes(candidate))
    )
  ) {
    throw new Error(
      "Remote WebSocket ticket URL must not expose the main access token."
    );
  }
}
