import type { DesktopLocale } from "../../shared/i18n";
import type { DesktopDockPlacement } from "../../shared/preferences/index.ts";
import type { DesktopThemeState } from "../../shared/theme/index.ts";
import {
  classifyDesktopErrorCode,
  formatErrorMessage
} from "../../shared/errors/desktopErrors.ts";
import { getDesktopLogger } from "../logging";
import type { WorkspaceLaunchAdapters } from "./workspaceLaunch";
import {
  createWorkspaceWindow,
  loadAgentWindowContent,
  loadWorkspaceWindowContent
} from "../windows/workspaceWindow";
import { awaitWorkspaceWindowReady } from "./workspaceWindowReady.ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability,
  RemoteDesktopNetworkPolicy
} from "../../shared/contracts/runtime.ts";
import type { InstallLocalWorkspaceWindowGuestSecurity } from "../windows/workspaceWindowLocalGuests.ts";
import { showRemotePreviewWindow } from "../windows/remotePreviewWindow.ts";
import { createTranslator } from "../../shared/i18n/index.ts";

export interface WorkspaceLaunchDesktopAdapterOptions {
  assertAuthorized?: () => void;
  browserNodeGuestPreloadPath?: string;
  consumeRemoteWebSocketTicketUrl?: (url: string) => boolean;
  enableDevelopmentReloadShortcut?: boolean;
  invalidateRemoteAuthorization?: () => boolean;
  refreshRemoteAuthorization?: () => Promise<void>;
  installLocalGuestSecurity?: InstallLocalWorkspaceWindowGuestSecurity;
  getDockPlacement: () => DesktopDockPlacement;
  getLocale: () => DesktopLocale;
  getTheme: () => DesktopThemeState;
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

export function createWorkspaceLaunchDesktopAdapters(
  options: WorkspaceLaunchDesktopAdapterOptions
): WorkspaceLaunchAdapters {
  return {
    async showAgentWindow(input) {
      const agentWindow = createWorkspaceWindow({
        assertAuthorized: options.assertAuthorized,
        browserNodeGuestPreloadPath: options.browserNodeGuestPreloadPath,
        consumeRemoteWebSocketTicketUrl:
          options.consumeRemoteWebSocketTicketUrl,
        enableDevelopmentReloadShortcut:
          options.enableDevelopmentReloadShortcut === true,
        invalidateRemoteAuthorization: options.invalidateRemoteAuthorization,
        refreshRemoteAuthorization: options.refreshRemoteAuthorization,
        installLocalGuestSecurity: options.installLocalGuestSecurity,
        locale: options.getLocale(),
        preloadPath: options.preloadPath,
        remotePreloadPath: options.remotePreloadPath,
        remoteContentProtection: options.remoteContentProtection,
        remoteNetworkPolicy: options.remoteNetworkPolicy,
        remoteCapabilities: options.remoteCapabilities,
        remoteWatermarkText: options.remoteWatermarkText,
        rendererUrl: options.rendererUrl,
        runtimeMode: options.runtimeMode,
        theme: options.getTheme(),
        windowKind: "agent",
        workspaceAppPreloadPath: options.workspaceAppPreloadPath,
        workspaceID: input.workspaceID
      });
      await awaitWorkspaceWindowReady(
        agentWindow,
        () => {
          loadAgentWindowContent(agentWindow, {
            agentSessionID: input.agentSessionID,
            agentTargetID: input.agentTargetID,
            dockPlacement: options.getDockPlacement(),
            locale: options.getLocale(),
            providerStatusSnapshot: input.providerStatusSnapshot,
            providerTargets: input.providerTargets,
            provider: input.provider,
            rendererUrl: options.rendererUrl,
            theme: options.getTheme(),
            workspaceID: input.workspaceID
          });
        },
        { maximizeOnShow: false }
      );
    },

    async showRemotePreviewWindow(input) {
      if (options.runtimeMode !== "remote") {
        throw new Error("Remote preview windows require Remote runtime mode.");
      }
      const previewBaseUrl = options.remoteNetworkPolicy?.previewBaseUrl;
      const preloadPath = options.remotePreviewPreloadPath?.trim();
      if (!previewBaseUrl || !preloadPath || !options.assertAuthorized) {
        throw new Error("Remote preview window policy is incomplete.");
      }
      await showRemotePreviewWindow({
        assertAuthorized: options.assertAuthorized,
        assignmentId: input.workspaceID,
        preloadPath,
        previewBaseUrl,
        previewUrl: input.previewUrl,
        remoteContentProtection: options.remoteContentProtection,
        title: createTranslator(options.getLocale()).t(
          "workspace.workbenchDesktop.remotePreview.title"
        ),
        watermarkText: options.remoteWatermarkText
      });
    },

    async showWorkspaceWindow(workspaceID) {
      const workspaceWindow = createWorkspaceWindow({
        assertAuthorized: options.assertAuthorized,
        browserNodeGuestPreloadPath: options.browserNodeGuestPreloadPath,
        consumeRemoteWebSocketTicketUrl:
          options.consumeRemoteWebSocketTicketUrl,
        enableDevelopmentReloadShortcut:
          options.enableDevelopmentReloadShortcut === true,
        invalidateRemoteAuthorization: options.invalidateRemoteAuthorization,
        refreshRemoteAuthorization: options.refreshRemoteAuthorization,
        installLocalGuestSecurity: options.installLocalGuestSecurity,
        locale: options.getLocale(),
        preloadPath: options.preloadPath,
        remotePreloadPath: options.remotePreloadPath,
        remoteContentProtection: options.remoteContentProtection,
        remoteNetworkPolicy: options.remoteNetworkPolicy,
        remoteCapabilities: options.remoteCapabilities,
        remoteWatermarkText: options.remoteWatermarkText,
        rendererUrl: options.rendererUrl,
        runtimeMode: options.runtimeMode,
        theme: options.getTheme(),
        workspaceAppPreloadPath: options.workspaceAppPreloadPath,
        workspaceID
      });
      await awaitWorkspaceWindowReady(workspaceWindow, () => {
        loadWorkspaceWindowContent(workspaceWindow, {
          dockPlacement: options.getDockPlacement(),
          locale: options.getLocale(),
          rendererUrl: options.rendererUrl,
          theme: options.getTheme(),
          workspaceID
        });
      });
    },

    warnStartupWindowResolutionFailure(error) {
      getDesktopLogger().warn("failed to resolve startup desktop window", {
        error: formatErrorMessage(error),
        error_code: classifyDesktopErrorCode(error)
      });
    }
  };
}
