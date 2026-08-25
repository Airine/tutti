import type { DesktopFileDialogAccess } from "../host/desktopFileDialogAccess";
import type { DesktopWorkspaceAppPayload } from "../../shared/contracts/ipc";
import type { WorkspaceFileIconCacheStore } from "../host/workspaceFileIconCacheStore.ts";
import type { WorkspaceLaunch } from "../host/workspaceLaunch";
import { registerHostFilesIpc } from "./hostFiles";
import { registerHostNotificationsIpc } from "./hostNotifications";
import { registerHostWindowIpc } from "./hostWindow";
import { registerHostWorkspaceIpc } from "./hostWorkspace";

export interface HostIpcDependencies {
  allowAgentWindows: boolean;
  allowLocalFiles: boolean;
  allowNotifications: boolean;
  allowWindowContentCapture: boolean;
  fileDialogs: Pick<
    DesktopFileDialogAccess,
    | "selectAppArchive"
    | "selectAppArchiveExportPath"
    | "selectAppIconImage"
    | "selectDirectory"
    | "selectUploadFiles"
  >;
  openWorkspaceAppFolder?: (
    payload: DesktopWorkspaceAppPayload
  ) => Promise<void>;
  workspaceFileIconCache?: WorkspaceFileIconCacheStore;
  workspaceLaunch: Pick<
    WorkspaceLaunch,
    "openStartupWindow" | "showAgentWindow" | "showWorkspace"
  >;
}

export function registerHostIpc(deps: HostIpcDependencies): void {
  registerHostWindowIpc({
    allowAgentWindows: deps.allowAgentWindows,
    allowContentCapture: deps.allowWindowContentCapture,
    workspaceLaunch: deps.workspaceLaunch
  });
  if (deps.allowNotifications) {
    registerHostNotificationsIpc({
      workspaceLaunch: deps.workspaceLaunch
    });
  }
  registerHostWorkspaceIpc({
    openWorkspaceAppFolder: deps.openWorkspaceAppFolder,
    workspaceLaunch: deps.workspaceLaunch
  });
  if (deps.allowLocalFiles) {
    registerHostFilesIpc({
      fileDialogs: deps.fileDialogs,
      workspaceFileIconCache: deps.workspaceFileIconCache
    });
  }
}
