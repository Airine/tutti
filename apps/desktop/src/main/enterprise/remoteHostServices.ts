import {
  createDesktopHostPreferencesState,
  type DesktopHostPreferencesState
} from "../desktopHostPreferences.ts";
import type {
  CreateDesktopHostServicesOptions,
  DesktopHostServices
} from "../desktopHostServices.ts";
import { getDesktopThemeState } from "../desktopTheme.ts";
import {
  createWorkspaceLaunch,
  type WorkspaceLaunch
} from "../host/workspaceLaunch.ts";
import { createWorkspaceLaunchDesktopAdapters } from "../host/workspaceLaunchDesktopAdapters.ts";
import { createEnterpriseRemoteFileDialogAccess } from "./remoteFileDialogAccess.ts";

export async function createEnterpriseRemoteHostServices(
  options: CreateDesktopHostServicesOptions
): Promise<DesktopHostServices> {
  if (options.runtimeMode !== "remote") {
    throw new Error("Enterprise host services require Remote runtime mode.");
  }

  const preferences = await createDesktopHostPreferencesState({
    appVersion: options.appVersion,
    fallbackLocale: options.fallbackLocale,
    logger: options.logger,
    runtimeMode: "remote",
    tuttidClient: options.tuttidClient
  });
  return {
    fileDialogs: createEnterpriseRemoteFileDialogAccess(),
    preferences,
    workspaceLaunch: createEnterpriseRemoteWorkspaceLaunch(options, preferences)
  };
}

function createEnterpriseRemoteWorkspaceLaunch(
  options: CreateDesktopHostServicesOptions,
  preferences: DesktopHostPreferencesState
): WorkspaceLaunch {
  return createWorkspaceLaunch({
    adapters: createWorkspaceLaunchDesktopAdapters({
      assertAuthorized: options.assertWorkspaceLaunchAuthorized,
      consumeRemoteWebSocketTicketUrl: options.consumeRemoteWebSocketTicketUrl,
      enableDevelopmentReloadShortcut: false,
      getDockPlacement: () => preferences.getDockPlacement(),
      getLocale: () => preferences.getLocale(),
      getTheme: () => getDesktopThemeState(preferences.getThemeSource()),
      invalidateRemoteAuthorization: options.invalidateRemoteAuthorization,
      refreshRemoteAuthorization: options.refreshRemoteAuthorization,
      preloadPath: options.remotePreloadPath,
      remoteCapabilities: options.remoteCapabilities,
      remoteNetworkPolicy: options.remoteNetworkPolicy,
      remotePreloadPath: options.remotePreloadPath,
      remotePreviewPreloadPath: options.remotePreviewPreloadPath,
      remoteContentProtection: options.remoteContentProtection,
      remoteWatermarkText: options.remoteWatermarkText,
      runtimeMode: "remote"
    }),
    assertAuthorized: options.assertWorkspaceLaunchAuthorized,
    expectedWorkspaceID: options.expectedWorkspaceID,
    tuttidClient: options.tuttidClient
  });
}
