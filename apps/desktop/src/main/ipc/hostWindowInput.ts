import type { DesktopHostOpenAgentWindowInput } from "../../shared/contracts/ipc.ts";

export function normalizeDesktopAgentWindowInput(
  input: DesktopHostOpenAgentWindowInput
) {
  const workspaceID = input.workspaceId.trim();
  if (!workspaceID) {
    throw new Error("workspaceId is required to open an agent window");
  }
  return {
    agentSessionID: input.agentSessionId?.trim() || null,
    agentTargetID: input.agentTargetId?.trim() || null,
    providerStatusSnapshot: input.providerStatusSnapshot ?? null,
    providerTargets: input.providerTargets,
    provider: input.provider?.trim() || null,
    workspaceID
  };
}
