import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  DesktopHostWindowLayoutPayload,
  DesktopHostWindowMinimizeStatePayload,
  DesktopInvokeChannel,
  DesktopInvokePayloadByChannel,
  DesktopInvokeResultByChannel,
  DesktopIpcResult
} from "../shared/contracts/ipc.ts";
import type { RemoteDesktopCapability } from "../shared/contracts/runtime.ts";
import type { DesktopApi } from "./types.ts";

type DesktopIpcChannels =
  (typeof import("../shared/contracts/ipc.ts"))["desktopIpcChannels"];

// A sandboxed Electron preload cannot load arbitrary relative CommonJS
// modules. Keep the Remote entry self-contained and use this type-checked
// literal projection so channel drift fails the desktop typecheck without
// introducing a runtime dependency on the shared contracts module.
const remoteDesktopIpcChannels = {
  appContext: {
    agentStatusBroadcast: "workspace-app-context:agent-status-broadcast",
    openFeatureRequested: "workspace-app-feature:open-requested",
    openFileRequested: "workspace-app-files:open-requested"
  },
  host: {
    window: {
      approveClose: "host:window:approveClose",
      capturePreview: "host:window:capturePreview",
      closeRequest: "host:window:closeRequest",
      closeRequestResolved: "host:window:closeRequestResolved",
      layout: "host:window:layout",
      minimize: "host:window:minimize",
      minimizeState: "host:window:minimizeState",
      openAgentWindow: "host:window:openAgentWindow",
      quitShortcutToast: "host:window:quitShortcutToast",
      toggleMaximize: "host:window:toggleMaximize"
    },
    workspace: {
      openWorkspaceAppFolder: "host:workspace:openWorkspaceAppFolder",
      showWorkspace: "host:workspace:showWorkspace"
    }
  },
  runtime: {
    getBackendConfig: "runtime:getBackendConfig",
    getBusinessEventStreamUrl: "runtime:getBusinessEventStreamUrl",
    openRemotePreview: "runtime:openRemotePreview",
    ensureRemoteMergeRequest: "runtime:ensureRemoteMergeRequest",
    getRemoteMergeRequestStatus: "runtime:getRemoteMergeRequestStatus",
    getTerminalStreamUrl: "runtime:getTerminalStreamUrl",
    listWorkspaceAgentProbes: "runtime:listWorkspaceAgentProbes",
    reportAgentEnvironmentIssue: "runtime:reportAgentEnvironmentIssue",
    logRendererDiagnostic: "runtime:logRendererDiagnostic",
    logTerminalDiagnostic: "runtime:logTerminalDiagnostic"
  },
  update: {
    check: "update:check",
    download: "update:download",
    getState: "update:getState",
    install: "update:install",
    state: "update:state"
  }
} as const satisfies {
  appContext: Pick<
    DesktopIpcChannels["appContext"],
    "agentStatusBroadcast" | "openFeatureRequested" | "openFileRequested"
  >;
  host: {
    window: DesktopIpcChannels["host"]["window"];
    workspace: DesktopIpcChannels["host"]["workspace"];
  };
  runtime: DesktopIpcChannels["runtime"];
  update: Omit<DesktopIpcChannels["update"], "configure">;
};

class RemoteDesktopApiError extends Error {
  readonly code: string;
  readonly reason?: string;
  readonly params?: Record<string, unknown>;
  readonly retryable?: boolean;
  readonly developerMessage?: string;
  readonly correlationId?: string;

  constructor(details: {
    code: string;
    correlationId?: string;
    developerMessage?: string;
    message: string;
    params?: Record<string, unknown>;
    reason?: string;
    retryable?: boolean;
  }) {
    super(details.message);
    this.name = "RemoteDesktopApiError";
    this.code = details.code;
    this.reason = details.reason;
    this.params = details.params;
    this.retryable = details.retryable;
    this.developerMessage = details.developerMessage;
    this.correlationId = details.correlationId;
  }
}

function invokeRemoteDesktopApi<TChannel extends DesktopInvokeChannel>(
  channel: TChannel,
  ...args: DesktopInvokePayloadByChannel[TChannel] extends undefined
    ? []
    : [payload: DesktopInvokePayloadByChannel[TChannel]]
): Promise<DesktopInvokeResultByChannel[TChannel]> {
  return ipcRenderer.invoke(channel, args[0]).then((result) => {
    const typedResult = result as DesktopIpcResult<
      DesktopInvokeResultByChannel[TChannel]
    >;
    if (typedResult.ok) {
      return typedResult.data;
    }
    throw new RemoteDesktopApiError(typedResult.error);
  });
}

function denyRemoteHostAccess(): Promise<never> {
  return Promise.reject(new DOMException("", "NotAllowedError"));
}

export function createRemoteDesktopApi(
  remoteCapabilities: readonly RemoteDesktopCapability[]
): DesktopApi {
  const granted = new Set(remoteCapabilities);
  return {
    computerUse: {
      checkStatus: denyRemoteHostAccess,
      getPermissionGrantStatus: denyRemoteHostAccess,
      grantPermissions: denyRemoteHostAccess,
      install: denyRemoteHostAccess,
      openPermissionSettings: denyRemoteHostAccess,
      restartDriver: denyRemoteHostAccess,
      startPermissionGrant: denyRemoteHostAccess,
      uninstall: denyRemoteHostAccess
    },
    developer: {
      clearLogs: denyRemoteHostAccess,
      exportLogs: denyRemoteHostAccess,
      getLogsState: denyRemoteHostAccess,
      openLogDirectory: denyRemoteHostAccess,
      openLogFile: denyRemoteHostAccess
    },
    dockPreviewCache: {
      read: async () => null,
      write: async () => undefined
    },
    host: {
      files: {
        archiveAgentPromptFile: denyRemoteHostAccess,
        copyFilesToClipboard: denyRemoteHostAccess,
        copyImageToClipboard: denyRemoteHostAccess,
        createUserDocumentsProjectDirectory: denyRemoteHostAccess,
        listOpenWithApplications: denyRemoteHostAccess,
        openExternal: denyRemoteHostAccess,
        openFile: denyRemoteHostAccess,
        openFileInBrowser: denyRemoteHostAccess,
        openFileWithApplication: denyRemoteHostAccess,
        openFileWithOtherApplication: denyRemoteHostAccess,
        openTerminalLink: denyRemoteHostAccess,
        readLocalFileText: denyRemoteHostAccess,
        readLocalPreviewFile: denyRemoteHostAccess,
        readPreviewFile: denyRemoteHostAccess,
        resolveEntryIcon: denyRemoteHostAccess,
        resolveWorkspaceFileFileUrl: denyRemoteHostAccess,
        revealInFolder: denyRemoteHostAccess,
        revealWorkspaceFile: denyRemoteHostAccess,
        selectAppArchive: denyRemoteHostAccess,
        selectAppArchiveExportPath: denyRemoteHostAccess,
        selectAppIconImage: denyRemoteHostAccess,
        selectDirectory: denyRemoteHostAccess,
        selectUploadFiles: denyRemoteHostAccess
      },
      notifications: {
        onNavigate(listener) {
          const handler = (_event: IpcRendererEvent, payload: unknown) =>
            listener(payload as Parameters<typeof listener>[0]);
          ipcRenderer.on("host:notifications:navigate", handler);
          return () => {
            ipcRenderer.removeListener("host:notifications:navigate", handler);
          };
        },
        show: denyRemoteHostAccess
      },
      window: {
        approveClose() {
          return invokeRemoteDesktopApi(
            remoteDesktopIpcChannels.host.window.approveClose
          );
        },
        async capturePreview() {
          return null;
        },
        minimize() {
          return invokeRemoteDesktopApi(
            remoteDesktopIpcChannels.host.window.minimize
          );
        },
        openAgentWindow(input) {
          if (!granted.has("agent")) {
            return denyRemoteHostAccess();
          }
          return invokeRemoteDesktopApi(
            remoteDesktopIpcChannels.host.window.openAgentWindow,
            input
          );
        },
        onCloseRequest(listener) {
          const handler = (
            _event: IpcRendererEvent,
            payload?: { reason?: unknown; requestId?: unknown }
          ) =>
            listener({
              requestId:
                typeof payload?.requestId === "string"
                  ? payload.requestId
                  : undefined,
              reason: payload?.reason === "quit" ? "quit" : "window-close"
            });
          ipcRenderer.on(
            remoteDesktopIpcChannels.host.window.closeRequest,
            handler
          );
          return () => {
            ipcRenderer.removeListener(
              remoteDesktopIpcChannels.host.window.closeRequest,
              handler
            );
          };
        },
        onQuitShortcutToast(listener) {
          const handler = () => listener();
          ipcRenderer.on(
            remoteDesktopIpcChannels.host.window.quitShortcutToast,
            handler
          );
          return () => {
            ipcRenderer.removeListener(
              remoteDesktopIpcChannels.host.window.quitShortcutToast,
              handler
            );
          };
        },
        resolveCloseRequest(payload) {
          ipcRenderer.send(
            remoteDesktopIpcChannels.host.window.closeRequestResolved,
            payload
          );
        },
        toggleMaximize() {
          return invokeRemoteDesktopApi(
            remoteDesktopIpcChannels.host.window.toggleMaximize
          );
        }
      },
      workspace: {
        broadcastAgentStatus() {},
        onOpenFeatureRequest(listener) {
          const handler = (_event: IpcRendererEvent, payload: unknown) =>
            listener(payload as Parameters<typeof listener>[0]);
          ipcRenderer.on(
            remoteDesktopIpcChannels.appContext.openFeatureRequested,
            handler
          );
          return () => {
            ipcRenderer.removeListener(
              remoteDesktopIpcChannels.appContext.openFeatureRequested,
              handler
            );
          };
        },
        onOpenFileRequest(listener) {
          const handler = (_event: IpcRendererEvent, payload: unknown) =>
            listener(payload as Parameters<typeof listener>[0]);
          ipcRenderer.on(
            remoteDesktopIpcChannels.appContext.openFileRequested,
            handler
          );
          return () => {
            ipcRenderer.removeListener(
              remoteDesktopIpcChannels.appContext.openFileRequested,
              handler
            );
          };
        },
        openWorkspaceAppFolder: denyRemoteHostAccess,
        showWorkspace(workspaceID) {
          return invokeRemoteDesktopApi(
            remoteDesktopIpcChannels.host.workspace.showWorkspace,
            workspaceID
          );
        }
      }
    },
    platform: {
      homeDirectory: "",
      os: process.platform,
      resolveDroppedEntries: () => [],
      resolveDroppedPaths: () => []
    },
    remoteCapabilities: [...remoteCapabilities],
    runtime: {
      getBackendConfig() {
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.getBackendConfig
        );
      },
      getBusinessEventStreamUrl() {
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.getBusinessEventStreamUrl
        );
      },
      openRemotePreview(input) {
        if (!granted.has("preview")) {
          return denyRemoteHostAccess();
        }
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.openRemotePreview,
          input
        );
      },
      getRemoteMergeRequestStatus(input) {
        if (!granted.has("merge-request")) {
          return denyRemoteHostAccess();
        }
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.getRemoteMergeRequestStatus,
          input
        );
      },
      ensureRemoteMergeRequest(input) {
        if (!granted.has("merge-request")) {
          return denyRemoteHostAccess();
        }
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.ensureRemoteMergeRequest,
          input
        );
      },
      getTerminalStreamUrl(input) {
        if (!granted.has("terminal")) {
          return denyRemoteHostAccess();
        }
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.getTerminalStreamUrl,
          input
        );
      },
      listWorkspaceAgentProbes(input) {
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.listWorkspaceAgentProbes,
          input
        );
      },
      reportAgentEnvironmentIssue(input) {
        return invokeRemoteDesktopApi(
          remoteDesktopIpcChannels.runtime.reportAgentEnvironmentIssue,
          input
        );
      },
      async logRendererDiagnostic() {},
      async logTerminalDiagnostic() {}
    },
    runtimeMode: "remote",
    update: {
      checkForUpdates() {
        return invokeRemoteDesktopApi(remoteDesktopIpcChannels.update.check);
      },
      configure: denyRemoteHostAccess,
      downloadUpdate() {
        return invokeRemoteDesktopApi(remoteDesktopIpcChannels.update.download);
      },
      getState() {
        return invokeRemoteDesktopApi(remoteDesktopIpcChannels.update.getState);
      },
      installUpdate() {
        return invokeRemoteDesktopApi(remoteDesktopIpcChannels.update.install);
      },
      onState(listener) {
        const handler = (_event: IpcRendererEvent, payload: unknown) =>
          listener(payload as Parameters<typeof listener>[0]);
        ipcRenderer.on(remoteDesktopIpcChannels.update.state, handler);
        return () => {
          ipcRenderer.removeListener(
            remoteDesktopIpcChannels.update.state,
            handler
          );
        };
      }
    },
    wallpaper: {
      clearCustom: denyRemoteHostAccess,
      async getCustom() {
        return null;
      },
      setCustom: denyRemoteHostAccess
    }
  };
}

export function installRemoteHostWindowStateEvents(): void {
  ipcRenderer.on(
    remoteDesktopIpcChannels.host.window.layout,
    (_event, payload: DesktopHostWindowLayoutPayload) => {
      if (payload.compactTitlebar) {
        document.documentElement.dataset.tuttiCompactTitlebar = "true";
      } else {
        delete document.documentElement.dataset.tuttiCompactTitlebar;
      }
      if (payload.maximized) {
        document.documentElement.dataset.tuttiWindowMaximized = "true";
      } else {
        delete document.documentElement.dataset.tuttiWindowMaximized;
      }
      window.dispatchEvent(
        new CustomEvent<DesktopHostWindowLayoutPayload>(
          "tutti-host-window-layout",
          { detail: payload }
        )
      );
    }
  );

  ipcRenderer.on(
    remoteDesktopIpcChannels.host.window.minimizeState,
    (_event, payload: DesktopHostWindowMinimizeStatePayload) => {
      window.dispatchEvent(
        new CustomEvent<DesktopHostWindowMinimizeStatePayload>(
          "tutti-host-window-minimize",
          { detail: payload }
        )
      );
    }
  );
}
