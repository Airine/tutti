import type { DesktopRuntimeApi } from "@preload/types";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "@shared/contracts/runtime";

export interface DesktopRemotePreviewResolver {
  open(input: { path?: string; port: number }): Promise<void>;
}

export function createDesktopRemotePreviewResolver(input: {
  assignmentId: string;
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeApi: Pick<DesktopRuntimeApi, "openRemotePreview">;
  runtimeMode: DesktopRuntimeMode;
}): DesktopRemotePreviewResolver {
  return {
    open(request) {
      if (
        input.runtimeMode !== "remote" ||
        !input.remoteCapabilities.includes("preview") ||
        !input.runtimeApi.openRemotePreview
      ) {
        return Promise.reject(new DOMException("", "NotAllowedError"));
      }
      return input.runtimeApi.openRemotePreview({
        assignmentId: input.assignmentId,
        ...(request.path === undefined ? {} : { path: request.path }),
        port: request.port
      });
    }
  };
}
