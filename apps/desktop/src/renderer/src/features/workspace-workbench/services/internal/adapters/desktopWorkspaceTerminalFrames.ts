import type {
  TerminalMetadataEvent,
  TerminalStateEvent
} from "@tutti-os/workspace-terminal/contracts";

export interface TerminalWebSocketFrame {
  bytesBase64?: unknown;
  code?: number | null;
  cwd?: string | null;
  data?: string;
  error?: string | null;
  fromSeq?: number | null;
  profileId?: string | null;
  runtimeKind?: TerminalMetadataEvent["runtimeKind"];
  seq?: number;
  sessionId: string;
  signal?: string | null;
  status?: TerminalStateEvent["status"];
  title?: string | null;
  toSeq?: number | null;
  type: "error" | "exit" | "gap" | "metadata" | "output" | "state";
}

interface TerminalBytesBase64Carrier {
  bytesBase64?: unknown;
}

export function decodeTerminalBytesBase64(
  value: TerminalBytesBase64Carrier
): { bytes?: Uint8Array } | null {
  if (!Object.prototype.hasOwnProperty.call(value, "bytesBase64")) {
    return {};
  }
  if (typeof value.bytesBase64 !== "string") {
    return null;
  }
  const encoded = value.bytesBase64;
  if (
    encoded.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      encoded
    )
  ) {
    return null;
  }
  try {
    const binary = globalThis.atob(encoded);
    if (globalThis.btoa(binary) !== encoded) {
      return null;
    }
    return {
      bytes: Uint8Array.from(binary, (character) => character.charCodeAt(0))
    };
  } catch {
    return null;
  }
}

export function parseTerminalWebSocketFrame(
  data: unknown
): TerminalWebSocketFrame | null {
  if (typeof data !== "string") {
    return null;
  }
  try {
    const parsed = JSON.parse(data) as Partial<TerminalWebSocketFrame>;
    return typeof parsed.type === "string" &&
      typeof parsed.sessionId === "string"
      ? (parsed as TerminalWebSocketFrame)
      : null;
  } catch {
    return null;
  }
}
