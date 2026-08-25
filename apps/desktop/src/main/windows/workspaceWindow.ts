import { dirname } from "node:path";
import { BrowserWindow, app, screen, session } from "electron";
import type { AgentGUIProviderTarget } from "@tutti-os/agent-gui";
import type { DesktopAgentProviderStatusSnapshot } from "../../shared/contracts/ipc";
import { registerTuttiAssetProtocolForSession } from "../host/tuttiAssetProtocol.ts";
import { resolveDesktopWindowBackgroundColor } from "../desktopTheme";
import { getDesktopLogger } from "../logging";
import type { DesktopLocale } from "../../shared/i18n";
import type { DesktopDockPlacement } from "../../shared/preferences/index.ts";
import type { DesktopThemeState } from "../../shared/theme/index.ts";
import {
  applyDesktopWindowIntent,
  createAgentWindowIntent,
  createWorkspaceWindowIntent,
  encodeDesktopWindowIntent
} from "../../shared/contracts/windowIntent";
import {
  desktopIpcChannels,
  type DesktopHostWindowCloseRequestPayload
} from "../../shared/contracts/ipc";
import { installWorkspaceWindowDevelopmentReloadShortcut } from "./workspaceWindowReload.ts";
import { resolvePackagedWorkspaceRendererIndexPath } from "./workspaceWindowPaths.ts";
import { resolveCenteredWindowBounds } from "./workspaceWindowBounds.ts";
import { clearRemoteWorkspaceSessionStorage } from "./remoteWorkspaceSessionCleanup.ts";
import {
  clearRemotePreviewSessionData,
  destroyRemotePreviewWindows
} from "./remotePreviewWindow.ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability,
  RemoteDesktopNetworkPolicy
} from "../../shared/contracts/runtime.ts";
import {
  assertRemoteWorkspaceAuthorizationInvalidator,
  assertWorkspaceWindowAuthorized,
  createRemoteWorkspaceSecurityResponseHeaders,
  invalidateRemoteWorkspaceAuthorizationForResponse,
  isBlockedRemoteWorkspaceInput,
  isRemoteWorkspaceRequestAllowed,
  resolveRemoteWorkspacePartition,
  selectRemoteWorkspaceRequestDetails,
  selectRemoteWorkspaceResponseDetails,
  resolveWorkspaceWindowWebPreferences,
  shouldDestroyRemoteWorkspaceForCreatedFrame,
  shouldDestroyRemoteWorkspaceForFrameNavigation
} from "./workspaceWindowSecurity.ts";
import { isAuthoritativeRemoteWorkspaceApiUnauthorizedResponse } from "./remoteWorkspaceHttpPolicy.ts";
import type { InstallLocalWorkspaceWindowGuestSecurity } from "./workspaceWindowLocalGuests.ts";
import { installRemoteSessionPermissionDenial } from "./remoteSessionPermissions.ts";

export interface CreateWorkspaceWindowOptions {
  assertAuthorized?: () => void;
  browserNodeGuestPreloadPath?: string;
  consumeRemoteWebSocketTicketUrl?: (url: string) => boolean;
  enableDevelopmentReloadShortcut?: boolean;
  invalidateRemoteAuthorization?: () => boolean;
  refreshRemoteAuthorization?: () => Promise<void>;
  installLocalGuestSecurity?: InstallLocalWorkspaceWindowGuestSecurity;
  locale: DesktopLocale;
  preloadPath: string;
  remotePreloadPath: string;
  remoteContentProtection?: boolean;
  remoteNetworkPolicy?: RemoteDesktopNetworkPolicy;
  remoteCapabilities?: readonly RemoteDesktopCapability[];
  remoteWatermarkText?: string;
  rendererUrl?: string;
  runtimeMode?: DesktopRuntimeMode;
  theme: DesktopThemeState;
  windowKind?: "agent" | "workspace";
  workspaceAppPreloadPath?: string;
  workspaceID: string;
}

const workspaceWindows = new Map<
  BrowserWindow,
  { runtimeMode: DesktopRuntimeMode; workspaceID: string }
>();
const workspaceWindowHeaderHeightPx = 52;
const workspaceWindowMacTrafficLightInsetPx = 16;
const workspaceWindowMacTrafficLightSizePx = 12;
const workspaceWindowMacTrafficLightPositionY =
  (workspaceWindowHeaderHeightPx - workspaceWindowMacTrafficLightSizePx) / 2;
const agentWindowDefaultWidthPx = 1340;
const agentWindowDefaultHeightPx = 830;
const agentWindowMinWidthPx = 760;
const agentWindowMinHeightPx = 520;
const agentWindowWorkAreaMarginPx = 48;

export function createWorkspaceWindow(
  options: CreateWorkspaceWindowOptions
): BrowserWindow {
  const runtimeMode = options.runtimeMode ?? "local";
  assertWorkspaceWindowAuthorized(runtimeMode, options.assertAuthorized);
  assertRemoteWorkspaceAuthorizationInvalidator(
    runtimeMode,
    options.invalidateRemoteAuthorization
  );
  if (runtimeMode === "remote" && options.rendererUrl !== undefined) {
    throw new Error(
      "Remote workspace windows do not support a development renderer URL."
    );
  }
  const logger = getDesktopLogger();
  const windowKind = options.windowKind ?? "workspace";
  const agentWindowBounds =
    windowKind === "agent"
      ? resolveCenteredWindowBounds({
          defaultHeight: agentWindowDefaultHeightPx,
          defaultWidth: agentWindowDefaultWidthPx,
          margin: agentWindowWorkAreaMarginPx,
          minHeight: agentWindowMinHeightPx,
          minWidth: agentWindowMinWidthPx,
          workArea: screen.getPrimaryDisplay().workArea
        })
      : null;
  const workspaceWindow = new BrowserWindow({
    backgroundColor: resolveDesktopWindowBackgroundColor(),
    frame: windowKind === "agent" ? false : undefined,
    // The agent window's green control is a native fullscreen toggle, and its
    // frameless chrome draws custom traffic lights. Disabling native zoom stops
    // macOS double-click-title-bar from zooming into an ambiguous "maximized"
    // state that the custom restore icon can't reliably track.
    ...(windowKind === "agent" ? { maximizable: false } : {}),
    width: agentWindowBounds?.width ?? 1280,
    height: agentWindowBounds?.height ?? 840,
    minWidth: windowKind === "agent" ? agentWindowMinWidthPx : 960,
    minHeight: windowKind === "agent" ? agentWindowMinHeightPx : 640,
    ...(agentWindowBounds
      ? {
          x: agentWindowBounds.x,
          y: agentWindowBounds.y
        }
      : {}),
    show: false,
    ...(process.platform === "darwin" && windowKind === "workspace"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: {
            x: workspaceWindowMacTrafficLightInsetPx,
            y: workspaceWindowMacTrafficLightPositionY
          }
        }
      : {}),
    webPreferences: resolveWorkspaceWindowWebPreferences({
      assignmentId: options.workspaceID,
      capabilities: options.remoteCapabilities,
      mode: runtimeMode,
      preloadPath: options.preloadPath,
      remotePreloadPath: options.remotePreloadPath,
      watermarkText: options.remoteWatermarkText
    })
  });

  if (runtimeMode === "remote") {
    workspaceWindow.setContentProtection(
      options.remoteContentProtection !== false
    );
    registerTuttiAssetProtocolForSession(workspaceWindow.webContents.session);
    installRemoteWorkspaceWindowRestrictions(workspaceWindow, {
      apiBaseUrl: options.remoteNetworkPolicy?.apiBaseUrl ?? "",
      assignmentId: options.remoteNetworkPolicy?.assignmentId ?? "",
      capabilities: options.remoteNetworkPolicy?.capabilities ?? [],
      allowedWebSocketOrigins:
        options.remoteNetworkPolicy?.allowedWebSocketOrigins ?? [],
      consumeWebSocketTicketUrl: options.consumeRemoteWebSocketTicketUrl,
      invalidateAuthorization: options.invalidateRemoteAuthorization!,
      refreshAuthorization: options.refreshRemoteAuthorization,
      packagedRendererRoot: dirname(
        resolvePackagedWorkspaceRendererIndexPath(app.getAppPath())
      ),
      ...(options.remoteNetworkPolicy?.previewBaseUrl
        ? { previewBaseUrl: options.remoteNetworkPolicy.previewBaseUrl }
        : {})
    });
  }

  if (runtimeMode === "local") {
    if (!options.installLocalGuestSecurity) {
      throw new Error("Local workspace window requires guest security.");
    }
    options.installLocalGuestSecurity({
      browserNodeGuestPreloadPath: options.browserNodeGuestPreloadPath,
      logger,
      workspaceAppPreloadPath: options.workspaceAppPreloadPath,
      workspaceWindow
    });
  }

  installWorkspaceWindowDevelopmentReloadShortcut(workspaceWindow, {
    enabled: options.enableDevelopmentReloadShortcut === true
  });
  workspaceWindows.set(workspaceWindow, {
    runtimeMode,
    workspaceID: options.workspaceID
  });
  workspaceWindow.once("closed", () => {
    workspaceWindows.delete(workspaceWindow);
  });

  if (process.platform === "darwin") {
    let resizeLayoutTimer: ReturnType<typeof setTimeout> | null = null;
    const sendHostWindowLayout = () => {
      if (
        workspaceWindow.isDestroyed() ||
        workspaceWindow.webContents.isDestroyed()
      ) {
        return;
      }

      workspaceWindow.webContents.send(desktopIpcChannels.host.window.layout, {
        compactTitlebar: workspaceWindow.isFullScreen(),
        maximized:
          workspaceWindow.isMaximized() || workspaceWindow.isFullScreen()
      });
    };
    const scheduleHostWindowLayout = () => {
      if (resizeLayoutTimer !== null) {
        clearTimeout(resizeLayoutTimer);
      }

      resizeLayoutTimer = setTimeout(() => {
        resizeLayoutTimer = null;
        sendHostWindowLayout();
      }, 50);
    };

    workspaceWindow.on("maximize", sendHostWindowLayout);
    workspaceWindow.on("unmaximize", sendHostWindowLayout);
    workspaceWindow.on("enter-full-screen", sendHostWindowLayout);
    workspaceWindow.on("leave-full-screen", sendHostWindowLayout);
    workspaceWindow.on("resize", scheduleHostWindowLayout);
    workspaceWindow.webContents.on("did-finish-load", sendHostWindowLayout);

    const sendHostWindowMinimizeState = (minimized: boolean) => {
      if (
        workspaceWindow.isDestroyed() ||
        workspaceWindow.webContents.isDestroyed()
      ) {
        return;
      }

      workspaceWindow.webContents.send(
        desktopIpcChannels.host.window.minimizeState,
        { minimized }
      );
    };

    workspaceWindow.on("minimize", () => sendHostWindowMinimizeState(true));
    workspaceWindow.on("restore", () => sendHostWindowMinimizeState(false));

    // The renderer's first handling of this IPC message pays a one-time
    // cold-start cost (lazy JS compilation, style recalculation, etc.),
    // which is slow enough to miss the start of the real minimize
    // animation. Replay it once, harmlessly, shortly after load so that
    // path is already warm by the time the user actually minimizes.
    workspaceWindow.webContents.once("did-finish-load", () => {
      setTimeout(() => {
        sendHostWindowMinimizeState(true);
        setTimeout(() => sendHostWindowMinimizeState(false), 32);
      }, 1_000);
    });
  }

  return workspaceWindow;
}

export function destroyRemoteWorkspaceWindows(workspaceID: string): void {
  const expectedWorkspaceID = workspaceID.trim();
  destroyRemotePreviewWindows(expectedWorkspaceID);
  for (const [workspaceWindow, metadata] of [...workspaceWindows]) {
    if (
      metadata.runtimeMode !== "remote" ||
      metadata.workspaceID !== expectedWorkspaceID
    ) {
      continue;
    }
    workspaceWindows.delete(workspaceWindow);
    if (!workspaceWindow.isDestroyed()) {
      workspaceWindow.destroy();
    }
  }
}

export async function clearRemoteWorkspaceSessionData(
  assignmentId: string
): Promise<void> {
  const remoteSession = session.fromPartition(
    resolveRemoteWorkspacePartition(assignmentId)
  );
  await Promise.all([
    clearRemoteWorkspaceSessionStorage(remoteSession),
    clearRemotePreviewSessionData(assignmentId)
  ]);
}

function installRemoteWorkspaceWindowRestrictions(
  workspaceWindow: BrowserWindow,
  networkPolicy: {
    apiBaseUrl: string;
    assignmentId: string;
    capabilities: readonly RemoteDesktopCapability[];
    allowedWebSocketOrigins: readonly string[];
    consumeWebSocketTicketUrl?: (url: string) => boolean;
    invalidateAuthorization: () => boolean;
    packagedRendererRoot?: string;
    previewBaseUrl?: string;
    refreshAuthorization?: () => Promise<void>;
  }
): void {
  const logger = getDesktopLogger();
  const downloadSession = workspaceWindow.webContents.session;
  const preventDownload = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const preventPreconnect = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const preventNavigation = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const preventContextMenu = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const destroyForChildFrame = (reason: string): void => {
    logger.warn("blocked remote workspace child frame", { reason });
    if (!workspaceWindow.isDestroyed()) {
      workspaceWindow.destroy();
    }
  };
  const preventChildFrameNavigation = (
    details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>
  ): void => {
    if (!shouldDestroyRemoteWorkspaceForFrameNavigation(details)) {
      return;
    }
    details.preventDefault();
    destroyForChildFrame("navigation");
  };
  const destroyOnChildFrameCreation = (
    _event: Electron.Event,
    details: Electron.FrameCreatedDetails
  ): void => {
    if (!shouldDestroyRemoteWorkspaceForCreatedFrame(details.frame)) {
      return;
    }
    destroyForChildFrame("creation");
  };
  workspaceWindow.webContents.setWebRTCIPHandlingPolicy(
    "disable_non_proxied_udp"
  );
  installRemoteSessionPermissionDenial(downloadSession);
  downloadSession.webRequest.onBeforeRequest(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      callback({
        cancel: !isRemoteWorkspaceRequestAllowed(
          selectRemoteWorkspaceRequestDetails(details),
          networkPolicy
        )
      });
    }
  );
  downloadSession.webRequest.onHeadersReceived(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      let cancel = false;
      const response = selectRemoteWorkspaceResponseDetails(details);
      try {
        if (
          isAuthoritativeRemoteWorkspaceApiUnauthorizedResponse(
            response,
            networkPolicy
          ) &&
          networkPolicy.refreshAuthorization
        ) {
          callback({ cancel: true });
          void networkPolicy.refreshAuthorization().catch(() => {
            networkPolicy.invalidateAuthorization();
          });
          return;
        }
        cancel = invalidateRemoteWorkspaceAuthorizationForResponse(
          response,
          networkPolicy,
          networkPolicy.invalidateAuthorization
        );
      } catch (error) {
        // The lease flips before its cleanup listeners run. Even if one listener
        // reports a cleanup failure, never deliver the authoritative 401 body to
        // the renderer or keep the request alive.
        cancel = true;
        logger.warn("remote authorization response cleanup failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }
      if (cancel) {
        callback({ cancel: true });
        return;
      }
      const responseHeaders = createRemoteWorkspaceSecurityResponseHeaders(
        response,
        details.responseHeaders,
        networkPolicy
      );
      callback(responseHeaders ? { responseHeaders } : {});
    }
  );
  downloadSession.on("preconnect", preventPreconnect);
  downloadSession.on("will-download", preventDownload);
  workspaceWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  workspaceWindow.webContents.on("context-menu", preventContextMenu);
  workspaceWindow.webContents.on("frame-created", destroyOnChildFrameCreation);
  workspaceWindow.webContents.on(
    "will-frame-navigate",
    preventChildFrameNavigation
  );
  workspaceWindow.webContents.on("will-navigate", preventNavigation);
  workspaceWindow.webContents.on("will-redirect", preventNavigation);
  workspaceWindow.webContents.on("before-input-event", (event, input) => {
    if (isBlockedRemoteWorkspaceInput(input)) {
      event.preventDefault();
    }
  });
  workspaceWindow.webContents.on("devtools-opened", () => {
    workspaceWindow.webContents.closeDevTools();
  });
  workspaceWindow.once("closed", () => {
    downloadSession.removeListener("preconnect", preventPreconnect);
    downloadSession.removeListener("will-download", preventDownload);
  });
}

export function loadAgentWindowContent(
  agentWindow: BrowserWindow,
  options: Pick<
    CreateWorkspaceWindowOptions,
    "locale" | "rendererUrl" | "workspaceID"
  > & {
    agentSessionID?: string | null;
    agentTargetID?: string | null;
    dockPlacement: DesktopDockPlacement;
    providerStatusSnapshot?: DesktopAgentProviderStatusSnapshot | null;
    providerTargets?: readonly AgentGUIProviderTarget[];
    provider?: string | null;
    theme: DesktopThemeState;
  }
): void {
  const windowIntentSearchOptions = {
    dockPlacement: options.dockPlacement,
    locale: options.locale,
    themeAppearance: options.theme.appearance,
    themeSource: options.theme.source
  };
  const intent = createAgentWindowIntent({
    agentSessionID: options.agentSessionID,
    agentTargetID: options.agentTargetID,
    providerStatusSnapshot: options.providerStatusSnapshot,
    providerTargets: options.providerTargets,
    provider: options.provider,
    workspaceID: options.workspaceID
  });
  if (options.rendererUrl) {
    void agentWindow.loadURL(
      applyDesktopWindowIntent(
        options.rendererUrl,
        intent,
        windowIntentSearchOptions
      )
    );
    return;
  }

  void agentWindow.loadFile(
    resolvePackagedWorkspaceRendererIndexPath(app.getAppPath()),
    {
      search: encodeDesktopWindowIntent(intent, windowIntentSearchOptions)
    }
  );
}

export function loadWorkspaceWindowContent(
  workspaceWindow: BrowserWindow,
  options: Pick<
    CreateWorkspaceWindowOptions,
    "locale" | "rendererUrl" | "workspaceID"
  > & {
    dockPlacement: DesktopDockPlacement;
    theme: DesktopThemeState;
  }
): void {
  const windowIntentSearchOptions = {
    dockPlacement: options.dockPlacement,
    locale: options.locale,
    themeAppearance: options.theme.appearance,
    themeSource: options.theme.source
  };
  if (options.rendererUrl) {
    void workspaceWindow.loadURL(
      applyDesktopWindowIntent(
        options.rendererUrl,
        createWorkspaceWindowIntent(options.workspaceID),
        windowIntentSearchOptions
      )
    );
    return;
  }

  void workspaceWindow.loadFile(
    resolvePackagedWorkspaceRendererIndexPath(app.getAppPath()),
    {
      search: encodeDesktopWindowIntent(
        createWorkspaceWindowIntent(options.workspaceID),
        windowIntentSearchOptions
      )
    }
  );
}

export function requestWorkspaceWindowCloseFromCommandShortcut(
  workspaceWindow: BrowserWindow
): void {
  sendWorkspaceWindowCloseRequest(workspaceWindow, { reason: "window-close" });
}

function sendWorkspaceWindowCloseRequest(
  workspaceWindow: BrowserWindow,
  payload: DesktopHostWindowCloseRequestPayload
): void {
  if (
    workspaceWindow.isDestroyed() ||
    workspaceWindow.webContents.isDestroyed()
  ) {
    return;
  }

  workspaceWindow.webContents.send(
    desktopIpcChannels.host.window.closeRequest,
    payload
  );
}
