import type { DesktopRuntimeApi } from "@preload/types";
import type {
  DesktopRemoteMergeRequestEnsureRequest,
  DesktopRemoteMergeRequestStatus,
  DesktopRemoteMergeRequestStatusRequest
} from "@shared/contracts/ipc";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "@shared/contracts/runtime";

export interface DesktopRemoteMergeRequestStatusReader {
  getStatus(): Promise<DesktopRemoteMergeRequestStatus>;
}

export interface DesktopRemoteMergeRequestService extends DesktopRemoteMergeRequestStatusReader {
  ensure(): Promise<DesktopRemoteMergeRequestStatus>;
}

interface DesktopRemoteMergeRequestServiceInput {
  assignmentId: string;
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeApi: Pick<
    DesktopRuntimeApi,
    "ensureRemoteMergeRequest" | "getRemoteMergeRequestStatus"
  >;
  runtimeMode: DesktopRuntimeMode;
}

export function createDesktopRemoteMergeRequestStatusReader(input: {
  assignmentId: string;
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeApi: Pick<DesktopRuntimeApi, "getRemoteMergeRequestStatus">;
  runtimeMode: DesktopRuntimeMode;
}): DesktopRemoteMergeRequestStatusReader {
  return {
    getStatus() {
      if (
        input.runtimeMode !== "remote" ||
        !input.remoteCapabilities.includes("merge-request") ||
        !input.runtimeApi.getRemoteMergeRequestStatus
      ) {
        return Promise.reject(new DOMException("", "NotAllowedError"));
      }
      const request: DesktopRemoteMergeRequestStatusRequest = {
        assignmentId: input.assignmentId
      };
      return input.runtimeApi.getRemoteMergeRequestStatus(request);
    }
  };
}

export function createDesktopRemoteMergeRequestService(
  input: DesktopRemoteMergeRequestServiceInput
): DesktopRemoteMergeRequestService {
  const reader = createDesktopRemoteMergeRequestStatusReader(input);
  return {
    ...reader,
    ensure() {
      if (
        input.runtimeMode !== "remote" ||
        !input.remoteCapabilities.includes("merge-request") ||
        !input.runtimeApi.ensureRemoteMergeRequest
      ) {
        return Promise.reject(new DOMException("", "NotAllowedError"));
      }
      const request: DesktopRemoteMergeRequestEnsureRequest = {
        assignmentId: input.assignmentId
      };
      return input.runtimeApi.ensureRemoteMergeRequest(request);
    }
  };
}
