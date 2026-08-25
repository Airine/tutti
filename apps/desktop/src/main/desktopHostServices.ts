import type { DesktopLocale } from "../shared/i18n";
import {
  createDesktopHostPreferencesState,
  type DesktopHostPreferencesState
} from "./desktopHostPreferences";
import {
  createDesktopFileDialogAccess,
  type DesktopFileDialogAccess
} from "./host/desktopFileDialogAccess";
import {
  createWorkspaceLaunch,
  type WorkspaceLaunch
} from "./host/workspaceLaunch";
import { createWorkspaceLaunchDesktopAdapters } from "./host/workspaceLaunchDesktopAdapters";
import type { DesktopLogger } from "./logging";
import { getDesktopThemeState } from "./desktopTheme";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability,
  RemoteDesktopNetworkPolicy
} from "../shared/contracts/runtime.ts";
import { installLocalWorkspaceWindowGuestSecurity } from "./windows/workspaceWindowLocalGuests.ts";

export interface DesktopHostServices {
  fileDialogs: DesktopFileDialogAccess;
  preferences: DesktopHostPreferencesState;
  workspaceLaunch: WorkspaceLaunch;
}

export interface CreateDesktopHostServicesOptions {
  appVersion?: string;
  assertWorkspaceLaunchAuthorized?: () => void;
  browserNodeGuestPreloadPath?: string;
  consumeRemoteWebSocketTicketUrl?: (url: string) => boolean;
  enableDevelopmentReloadShortcut?: boolean;
  invalidateRemoteAuthorization?: () => boolean;
  refreshRemoteAuthorization?: () => Promise<void>;
  expectedWorkspaceID?: string;
  fallbackLocale: DesktopLocale;
  logger: DesktopLogger;
  tuttidClient: Pick<
    TuttidClient,
    "getDesktopPreferences" | "getStartupWorkspace" | "putDesktopPreferences"
  >;
  preloadPath: string;
  remotePreloadPath: string;
  remotePreviewPreloadPath?: string;
  remoteContentProtection?: boolean;
  remoteNetworkPolicy?: RemoteDesktopNetworkPolicy;
  remoteCapabilities?: readonly RemoteDesktopCapability[];
  remoteWatermarkText?: string;
  rendererUrl?: string;
  runtimeMode?: DesktopRuntimeMode;
  workspaceAppPreloadPath?: string;
}

export async function createDesktopHostServices(
  options: CreateDesktopHostServicesOptions
): Promise<DesktopHostServices> {
  const preferences = await createDesktopHostPreferencesState({
    appVersion: options.appVersion,
    fallbackLocale: options.fallbackLocale,
    logger: options.logger,
    runtimeMode: options.runtimeMode,
    tuttidClient: options.tuttidClient
  });
  const fileDialogs = createDesktopFileDialogAccess({
    getLocale: () => preferences.getLocale()
  });
  const workspaceLaunch = createWorkspaceLaunch({
    adapters: createWorkspaceLaunchDesktopAdapters({
      assertAuthorized: options.assertWorkspaceLaunchAuthorized,
      enableDevelopmentReloadShortcut:
        options.enableDevelopmentReloadShortcut === true,
      invalidateRemoteAuthorization: options.invalidateRemoteAuthorization,
      refreshRemoteAuthorization: options.refreshRemoteAuthorization,
      installLocalGuestSecurity: installLocalWorkspaceWindowGuestSecurity,
      browserNodeGuestPreloadPath: options.browserNodeGuestPreloadPath,
      consumeRemoteWebSocketTicketUrl: options.consumeRemoteWebSocketTicketUrl,
      getDockPlacement: () => preferences.getDockPlacement(),
      getLocale: () => preferences.getLocale(),
      getTheme: () => getDesktopThemeState(preferences.getThemeSource()),
      preloadPath: options.preloadPath,
      remotePreloadPath: options.remotePreloadPath,
      remotePreviewPreloadPath: options.remotePreviewPreloadPath,
      remoteContentProtection: options.remoteContentProtection,
      remoteNetworkPolicy: options.remoteNetworkPolicy,
      remoteCapabilities: options.remoteCapabilities,
      remoteWatermarkText: options.remoteWatermarkText,
      rendererUrl: options.rendererUrl,
      runtimeMode: options.runtimeMode,
      workspaceAppPreloadPath: options.workspaceAppPreloadPath
    }),
    assertAuthorized: options.assertWorkspaceLaunchAuthorized,
    expectedWorkspaceID: options.expectedWorkspaceID,
    tuttidClient: options.tuttidClient
  });

  return {
    fileDialogs,
    preferences,
    workspaceLaunch
  };
}
