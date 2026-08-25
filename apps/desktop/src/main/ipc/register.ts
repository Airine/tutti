import { registerDeveloperIpc } from "./developer";
import { registerWallpaperIpc } from "./wallpaper";
import { registerWorkspaceAppContextIpc } from "./workspaceAppContext";
import { registerBrowserIpc } from "./browser";
import { registerComputerUseIpc } from "./computerUse";
import { registerDockPreviewCacheIpc } from "./dockPreviewCache";
import { getDesktopLogSessionID } from "../logging";
import { resolveDesktopDefaultsFromEnv } from "../defaults";
import { resolveDesktopHostPolicy } from "../desktopHostPolicy.ts";
import type { IpcRegistrationDependencies } from "./registrationTypes.ts";
import { registerRemoteIpcHandlers } from "./registerRemote.ts";
import { registerHostIpc } from "./host.ts";
import { registerRuntimeIpc } from "./runtime.ts";
import { registerUpdateIpc } from "./update.ts";
import { listDesktopWorkspaceAgentProbes } from "../agentProviderUsageProbe.ts";

export type { IpcRegistrationDependencies } from "./registrationTypes.ts";

export function registerIpcHandlers(deps: IpcRegistrationDependencies): void {
  if (
    deps.backendRuntime.mode !== "local" ||
    deps.backendConfig.mode !== "local"
  ) {
    registerRemoteIpcHandlers(deps);
    return;
  }
  const hostPolicy = resolveDesktopHostPolicy("local");

  if (hostPolicy.allowWorkspaceApps && deps.backendRuntime.mode === "local") {
    registerWorkspaceAppContextIpc(
      deps.backendRuntime.daemonEndpoint,
      deps.preferences,
      {
        logger: deps.logger,
        sessionID: getDesktopLogSessionID(),
        stateRootDir: resolveDesktopDefaultsFromEnv().state.rootDir
      }
    );
  }
  if (hostPolicy.allowBrowser) {
    registerBrowserIpc(deps.preferences);
  }
  if (hostPolicy.allowComputerUse) {
    registerComputerUseIpc();
  }
  if (hostPolicy.allowDockPreviewCache) {
    registerDockPreviewCacheIpc();
  }
  if (hostPolicy.allowDeveloperLogs) {
    registerDeveloperIpc(deps.preferences, deps.tuttidClient);
  }
  if (hostPolicy.allowWallpaper) {
    registerWallpaperIpc();
  }
  registerRuntimeIpc(deps.backendRuntime, deps.logger, {
    listLocalWorkspaceAgentProbes: listDesktopWorkspaceAgentProbes
  });
  registerUpdateIpc(deps.updateService, {
    allowRendererConfiguration: true
  });
  registerHostIpc({
    allowAgentWindows: hostPolicy.allowAgent,
    allowLocalFiles: hostPolicy.allowLocalFiles,
    allowNotifications: hostPolicy.allowNotifications,
    allowWindowContentCapture: hostPolicy.allowWindowContentCapture,
    fileDialogs: deps.fileDialogs,
    openWorkspaceAppFolder: hostPolicy.allowWorkspaceApps
      ? deps.openWorkspaceAppFolder
      : undefined,
    workspaceFileIconCache: deps.workspaceFileIconCache,
    workspaceLaunch: deps.workspaceLaunch
  });
}
