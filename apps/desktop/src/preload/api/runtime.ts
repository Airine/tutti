import { desktopIpcChannels } from "../../shared/contracts/ipc";
import type { DesktopRuntimeApi } from "../types";
import type { RemoteDesktopCapability } from "../../shared/contracts/runtime.ts";
import { invokeDesktopApi } from "./invoke";

export function createRuntimeDesktopApi(options?: {
  remoteCapabilities?: readonly RemoteDesktopCapability[];
}): DesktopRuntimeApi {
  const remoteCapabilities = options?.remoteCapabilities;
  const requireCapability = (
    capability: RemoteDesktopCapability
  ): Promise<never> =>
    Promise.reject(
      new DOMException(
        `Remote desktop capability is not authorized: ${capability}`,
        "NotAllowedError"
      )
    );
  return {
    getBackendConfig() {
      return invokeDesktopApi(desktopIpcChannels.runtime.getBackendConfig);
    },
    getBusinessEventStreamUrl() {
      return invokeDesktopApi(
        desktopIpcChannels.runtime.getBusinessEventStreamUrl
      );
    },
    listWorkspaceAgentProbes(input) {
      return invokeDesktopApi(
        desktopIpcChannels.runtime.listWorkspaceAgentProbes,
        input
      );
    },
    reportAgentEnvironmentIssue(input) {
      return invokeDesktopApi(
        desktopIpcChannels.runtime.reportAgentEnvironmentIssue,
        input
      );
    },
    logRendererDiagnostic(input) {
      return invokeDesktopApi(
        desktopIpcChannels.runtime.logRendererDiagnostic,
        input
      );
    },
    logTerminalDiagnostic(input) {
      return invokeDesktopApi(
        desktopIpcChannels.runtime.logTerminalDiagnostic,
        input
      );
    },
    getTerminalStreamUrl(input) {
      if (remoteCapabilities && !remoteCapabilities.includes("terminal")) {
        return requireCapability("terminal");
      }
      return invokeDesktopApi(
        desktopIpcChannels.runtime.getTerminalStreamUrl,
        input
      );
    },
    ensureRemoteMergeRequest(input) {
      if (remoteCapabilities && !remoteCapabilities.includes("merge-request")) {
        return requireCapability("merge-request");
      }
      return invokeDesktopApi(
        desktopIpcChannels.runtime.ensureRemoteMergeRequest,
        input
      );
    },
    getRemoteMergeRequestStatus(input) {
      if (remoteCapabilities && !remoteCapabilities.includes("merge-request")) {
        return requireCapability("merge-request");
      }
      return invokeDesktopApi(
        desktopIpcChannels.runtime.getRemoteMergeRequestStatus,
        input
      );
    }
  };
}
