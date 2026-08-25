import {
  getTuttidProtocolErrorCode,
  normalizeTuttidError,
  type TuttidClient
} from "@tutti-os/client-tuttid-ts";
import type { TerminalSessionDescriptor } from "@tutti-os/workspace-terminal/contracts";

export function isMissingTerminalError(error: unknown): boolean {
  const normalizedError = normalizeTuttidError(error);
  const code = normalizedError?.code ?? getTuttidProtocolErrorCode(error);
  const reason = normalizedError?.reason ?? null;
  return (
    code === "workspace_terminal_not_found" ||
    (code === "invalid_request" && reason === "workspace_terminal_not_running")
  );
}

export function toTerminalSessionDescriptor(
  session: Awaited<ReturnType<TuttidClient["createWorkspaceTerminal"]>>
): TerminalSessionDescriptor {
  return {
    cwd: session.cwd,
    profileId: session.profileId,
    runtimeKind: session.runtimeKind,
    sessionId: session.id,
    status: session.status,
    title: session.title
  };
}

export function shellQuoteTerminalDropPath(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
