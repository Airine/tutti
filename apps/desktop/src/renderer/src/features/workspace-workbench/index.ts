export { WorkspaceWorkbench } from "./ui/WorkspaceWorkbench";
export { registerWorkspaceWorkbenchServices } from "./services/registerWorkspaceWorkbenchServices";
export { createAgentProviderTerminalCommandRunner } from "./services/createAgentProviderTerminalCommandRunner";
export { createDesktopRemotePreviewResolver } from "./services/desktopRemotePreviewResolver.ts";
export type { DesktopRemotePreviewResolver } from "./services/desktopRemotePreviewResolver.ts";
export {
  createDesktopRemoteMergeRequestService,
  createDesktopRemoteMergeRequestStatusReader
} from "./services/desktopRemoteMergeRequestStatus.ts";
export type {
  DesktopRemoteMergeRequestService,
  DesktopRemoteMergeRequestStatusReader
} from "./services/desktopRemoteMergeRequestStatus.ts";
export { createWorkspaceAgentOutcomeNotificationController } from "./services/workspaceAgentOutcomeNotification";
export { createWorkspaceAgentOutcomeForegroundNotificationPresenter } from "./ui/WorkspaceAgentOutcomeNotificationToast";
export { IWorkspaceSettingsService } from "./services/workspaceSettingsService.interface";
export { shouldAllowActiveWorkspaceHtmlPreview } from "./services/workspaceFilePreviewPolicy.ts";
