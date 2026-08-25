import { BrowserWindow, session } from "electron";
import { clearRemoteWorkspaceSessionStorage } from "./remoteWorkspaceSessionCleanup.ts";
import { isBlockedRemoteWorkspaceInput } from "./workspaceWindowSecurity.ts";
import {
  createRemotePreviewWindowResponseHeaders,
  isRemotePreviewMainFrameNavigationAllowed,
  isRemotePreviewUrlBelowBase,
  isRemotePreviewWindowRequestAllowed,
  resolveRemotePreviewWindowPartition,
  resolveRemotePreviewWindowWebPreferences,
  type RemotePreviewWindowPolicy
} from "./remotePreviewWindowSecurity.ts";
import { getDesktopLogger } from "../logging.ts";
import { installRemoteSessionPermissionDenial } from "./remoteSessionPermissions.ts";

export interface ShowRemotePreviewWindowOptions {
  assertAuthorized: () => void;
  assignmentId: string;
  preloadPath: string;
  previewBaseUrl: string;
  previewUrl: string;
  remoteContentProtection?: boolean;
  title: string;
  watermarkText?: string;
}

const remotePreviewWindows = new Map<string, BrowserWindow>();
const remotePreviewCleanup = new Map<string, Promise<void>>();

export async function showRemotePreviewWindow(
  options: ShowRemotePreviewWindowOptions
): Promise<void> {
  options.assertAuthorized();
  const assignmentId = options.assignmentId.trim();
  if (!assignmentId) {
    throw new Error("Remote preview window requires an assignmentId.");
  }
  const policy = { previewBaseUrl: options.previewBaseUrl } as const;
  if (
    !isRemotePreviewUrlBelowBase(options.previewUrl, options.previewBaseUrl)
  ) {
    throw new Error(
      "Remote preview window URL must stay below the configured preview base."
    );
  }

  const existing = remotePreviewWindows.get(assignmentId);
  if (existing && !existing.isDestroyed()) {
    await loadRemotePreviewWindow(existing, options.previewUrl, policy);
    options.assertAuthorized();
    existing.show();
    existing.focus();
    return;
  }
  remotePreviewWindows.delete(assignmentId);
  await remotePreviewCleanup.get(assignmentId);
  options.assertAuthorized();

  const previewWindow = new BrowserWindow({
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    height: 760,
    minHeight: 480,
    minWidth: 640,
    show: false,
    title: options.title,
    webPreferences: resolveRemotePreviewWindowWebPreferences({
      assignmentId,
      preloadPath: options.preloadPath,
      watermarkText: options.watermarkText
    }),
    width: 1180
  });
  remotePreviewWindows.set(assignmentId, previewWindow);
  previewWindow.setContentProtection(options.remoteContentProtection !== false);
  previewWindow.setMenuBarVisibility(false);
  installRemotePreviewWindowRestrictions(previewWindow, policy);
  previewWindow.on("page-title-updated", (event) => event.preventDefault());
  previewWindow.webContents.on("render-process-gone", () => {
    if (!previewWindow.isDestroyed()) {
      previewWindow.destroy();
    }
  });
  previewWindow.on("unresponsive", () => {
    if (!previewWindow.isDestroyed()) {
      previewWindow.destroy();
    }
  });
  previewWindow.once("closed", () => {
    if (remotePreviewWindows.get(assignmentId) === previewWindow) {
      remotePreviewWindows.delete(assignmentId);
    }
    scheduleRemotePreviewSessionCleanup(assignmentId);
  });

  try {
    await loadRemotePreviewWindow(previewWindow, options.previewUrl, policy);
    options.assertAuthorized();
    previewWindow.show();
    previewWindow.focus();
  } catch {
    if (!previewWindow.isDestroyed()) {
      previewWindow.destroy();
    }
    throw new Error("Remote preview window failed to load.");
  }
}

export function destroyRemotePreviewWindows(assignmentId: string): void {
  const normalized = assignmentId.trim();
  const previewWindow = remotePreviewWindows.get(normalized);
  remotePreviewWindows.delete(normalized);
  if (previewWindow && !previewWindow.isDestroyed()) {
    previewWindow.destroy();
  }
}

export async function clearRemotePreviewSessionData(
  assignmentId: string
): Promise<void> {
  const normalized = assignmentId.trim();
  await remotePreviewCleanup.get(normalized);
  const previewSession = session.fromPartition(
    resolveRemotePreviewWindowPartition(normalized)
  );
  await clearRemoteWorkspaceSessionStorage(previewSession);
}

async function loadRemotePreviewWindow(
  previewWindow: BrowserWindow,
  previewUrl: string,
  policy: RemotePreviewWindowPolicy
): Promise<void> {
  if (
    previewWindow.isDestroyed() ||
    !isRemotePreviewMainFrameNavigationAllowed(previewUrl, policy)
  ) {
    throw new Error("Remote preview navigation is unavailable.");
  }
  await previewWindow.loadURL(previewUrl);
}

function installRemotePreviewWindowRestrictions(
  previewWindow: BrowserWindow,
  policy: RemotePreviewWindowPolicy
): void {
  const previewSession = previewWindow.webContents.session;
  const preventDownload = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const preventPreconnect = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const preventContextMenu = (event: Electron.Event): void => {
    event.preventDefault();
  };
  const destroyForChildFrame = (): void => {
    if (!previewWindow.isDestroyed()) {
      previewWindow.destroy();
    }
  };

  previewWindow.webContents.setWebRTCIPHandlingPolicy(
    "disable_non_proxied_udp"
  );
  installRemoteSessionPermissionDenial(previewSession);
  previewSession.webRequest.onBeforeRequest(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      callback({
        cancel: !isRemotePreviewWindowRequestAllowed(
          {
            method: details.method,
            resourceType: details.resourceType,
            url: details.url
          },
          policy
        )
      });
    }
  );
  previewSession.webRequest.onHeadersReceived(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      const responseHeaders = createRemotePreviewWindowResponseHeaders(
        {
          method: details.method,
          resourceType: details.resourceType,
          statusCode: details.statusCode,
          url: details.url
        },
        details.responseHeaders,
        policy
      );
      callback(responseHeaders ? { responseHeaders } : {});
    }
  );
  previewSession.on("preconnect", preventPreconnect);
  previewSession.on("will-download", preventDownload);
  previewWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  previewWindow.webContents.on("context-menu", preventContextMenu);
  previewWindow.webContents.on("frame-created", (_event, details) => {
    if (details.frame === null || details.frame.parent !== null) {
      destroyForChildFrame();
    }
  });
  previewWindow.webContents.on("will-frame-navigate", (details) => {
    if (!details.isMainFrame) {
      details.preventDefault();
      destroyForChildFrame();
    }
  });
  previewWindow.webContents.on("will-navigate", (event, url) => {
    if (!isRemotePreviewMainFrameNavigationAllowed(url, policy)) {
      event.preventDefault();
    }
  });
  previewWindow.webContents.on("will-redirect", (event, url) => {
    if (!isRemotePreviewMainFrameNavigationAllowed(url, policy)) {
      event.preventDefault();
    }
  });
  previewWindow.webContents.on("will-prevent-unload", (event) => {
    event.preventDefault();
  });
  previewWindow.webContents.on("before-input-event", (event, input) => {
    if (isBlockedRemoteWorkspaceInput(input)) {
      event.preventDefault();
    }
  });
  previewWindow.webContents.on("devtools-opened", () => {
    previewWindow.webContents.closeDevTools();
  });
  previewWindow.once("closed", () => {
    previewSession.removeListener("preconnect", preventPreconnect);
    previewSession.removeListener("will-download", preventDownload);
  });
}

function scheduleRemotePreviewSessionCleanup(assignmentId: string): void {
  const cleanup = clearRemotePreviewSessionData(assignmentId)
    .catch(() => {
      getDesktopLogger().warn("remote preview session cleanup failed");
    })
    .finally(() => {
      if (remotePreviewCleanup.get(assignmentId) === cleanup) {
        remotePreviewCleanup.delete(assignmentId);
      }
    });
  remotePreviewCleanup.set(assignmentId, cleanup);
}
