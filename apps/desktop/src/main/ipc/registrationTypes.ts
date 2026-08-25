import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type { DesktopWorkspaceAppPayload } from "../../shared/contracts/ipc.ts";
import type { DesktopBackendConfig } from "../../shared/contracts/runtime.ts";
import type { DesktopBackendRuntime } from "../desktopBackendRuntime.ts";
import type { DesktopHostPreferencesState } from "../desktopHostPreferences.ts";
import type { DesktopFileDialogAccess } from "../host/desktopFileDialogAccess.ts";
import type { WorkspaceFileIconCacheStore } from "../host/workspaceFileIconCacheStore.ts";
import type { WorkspaceLaunch } from "../host/workspaceLaunch.ts";
import type { DesktopLogger } from "../logging.ts";
import type { AppUpdateService } from "../update/appUpdateService.ts";

export interface IpcRegistrationDependencies {
  backendConfig: DesktopBackendConfig;
  backendRuntime: DesktopBackendRuntime;
  fileDialogs: Pick<
    DesktopFileDialogAccess,
    | "selectAppArchive"
    | "selectAppArchiveExportPath"
    | "selectAppIconImage"
    | "selectDirectory"
    | "selectUploadFiles"
  >;
  logger: DesktopLogger;
  tuttidClient: Pick<
    TuttidClient,
    | "listWorkspaceAgentSessionMessages"
    | "listWorkspaceAgentSessions"
    | "listWorkspaceAppFactoryJobs"
    | "listWorkspaceApps"
    | "listWorkspaces"
  >;
  openWorkspaceAppFolder?: (
    payload: DesktopWorkspaceAppPayload
  ) => Promise<void>;
  preferences: DesktopHostPreferencesState;
  workspaceFileIconCache?: WorkspaceFileIconCacheStore;
  updateService: AppUpdateService;
  workspaceLaunch: Pick<
    WorkspaceLaunch,
    | "openStartupWindow"
    | "showAgentWindow"
    | "showRemotePreview"
    | "showWorkspace"
  >;
}
