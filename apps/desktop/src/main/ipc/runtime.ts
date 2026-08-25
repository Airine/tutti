import {
  desktopIpcChannels,
  type DesktopAgentEnvironmentIssueReport,
  type DesktopRendererDiagnosticPayload,
  type DesktopRuntimeLogLevel,
  type DesktopTerminalDiagnosticPayload
} from "../../shared/contracts/ipc";
import type { DesktopLogger } from "../logging";
import type { DesktopBackendRuntime } from "../desktopBackendRuntime.ts";
import type {
  AgentProviderProbeListInput,
  AgentProviderProbeListResult
} from "@tutti-os/agent-gui";
import type { DesktopRemotePreviewUrlRequest } from "../../shared/contracts/ipc.ts";
import { registerDesktopIpcHandler } from "./handle";

export interface RuntimeIpcRegistrationOptions {
  listLocalWorkspaceAgentProbes?: (
    input: AgentProviderProbeListInput
  ) => Promise<AgentProviderProbeListResult>;
  openRemotePreviewWindow?: (
    input: DesktopRemotePreviewUrlRequest & { previewUrl: string }
  ) => Promise<void>;
}

export function registerRuntimeIpc(
  backendRuntime: DesktopBackendRuntime,
  logger: DesktopLogger,
  options: RuntimeIpcRegistrationOptions = {}
): void {
  registerDesktopIpcHandler(desktopIpcChannels.runtime.getBackendConfig, () =>
    backendRuntime.getBackendConfig()
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.getBusinessEventStreamUrl,
    () => backendRuntime.getBusinessEventStreamUrl()
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.openRemotePreview,
    async (_event, input) => {
      if (backendRuntime.mode !== "remote") {
        throw new Error("Remote preview is unavailable in Local runtime mode.");
      }
      if (!options.openRemotePreviewWindow) {
        throw new Error("Remote preview window integration is unavailable.");
      }
      const previewUrl = await backendRuntime.resolvePreviewUrl(input);
      await options.openRemotePreviewWindow({ ...input, previewUrl });
    }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.ensureRemoteMergeRequest,
    (_event, input) => {
      if (backendRuntime.mode !== "remote") {
        throw new Error(
          "Remote merge-request mutation is unavailable in Local runtime mode."
        );
      }
      return backendRuntime.ensureMergeRequest(input);
    }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.getRemoteMergeRequestStatus,
    (_event, input) => {
      if (backendRuntime.mode !== "remote") {
        throw new Error(
          "Remote merge-request status is unavailable in Local runtime mode."
        );
      }
      return backendRuntime.getMergeRequestStatus(input);
    }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.listWorkspaceAgentProbes,
    (_event, input) =>
      backendRuntime.mode === "local"
        ? (options.listLocalWorkspaceAgentProbes?.(input) ?? {
            capturedAtUnixMs: Date.now(),
            providers: [],
            workspaceId: input.workspaceId
          })
        : {
            capturedAtUnixMs: Date.now(),
            providers: [],
            workspaceId: input.workspaceId
          }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.getTerminalStreamUrl,
    (_event, input) => backendRuntime.getTerminalStreamUrl(input)
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.reportAgentEnvironmentIssue,
    (_event, input: DesktopAgentEnvironmentIssueReport) => {
      if (backendRuntime.mode !== "remote") {
        return;
      }
      if (typeof backendRuntime.reportAgentEnvironmentIssue !== "function") {
        throw new Error(
          "Remote agent environment diagnostics are unavailable."
        );
      }
      return backendRuntime.reportAgentEnvironmentIssue(input);
    }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.logTerminalDiagnostic,
    (_event, input) => {
      if (backendRuntime.mode === "remote") {
        return;
      }
      logTerminalDiagnostic(logger, input);
    }
  );
  registerDesktopIpcHandler(
    desktopIpcChannels.runtime.logRendererDiagnostic,
    (_event, input) => {
      if (backendRuntime.mode === "remote") {
        return;
      }
      logRendererDiagnostic(logger, input);
    }
  );
}

function logTerminalDiagnostic(
  logger: DesktopLogger,
  input: DesktopTerminalDiagnosticPayload
): void {
  const log = resolveLogMethod(logger, input.level ?? "info");
  log("terminal diagnostic", {
    details: input.details ?? {},
    terminal_event: input.event,
    terminal_node_id: input.nodeId ?? null,
    terminal_session_id: input.sessionId ?? null,
    workspace_id: input.workspaceId ?? null
  });
}

function logRendererDiagnostic(
  logger: DesktopLogger,
  input: DesktopRendererDiagnosticPayload
): void {
  const log = resolveLogMethod(logger, input.level ?? "info");
  log("renderer diagnostic", {
    renderer_details: input.details ?? {},
    renderer_event: input.event,
    renderer_source: input.source,
    workspace_id: input.workspaceId ?? null
  });
}

function resolveLogMethod(
  logger: DesktopLogger,
  level: DesktopRuntimeLogLevel
): (message: string, fields?: Record<string, unknown>) => void {
  switch (level) {
    case "debug":
      return logger.debug.bind(logger);
    case "warn":
      return logger.warn.bind(logger);
    case "error":
      return logger.error.bind(logger);
    default:
      return logger.info.bind(logger);
  }
}
