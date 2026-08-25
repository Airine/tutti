import { desktopIpcChannels } from "../../shared/contracts/ipc.ts";
import type { IpcMainInvokeEvent } from "electron";
import type { DesktopWindowAccess } from "../host/desktopWindowAccess.ts";
import type { WorkspaceLaunch } from "../host/workspaceLaunch.ts";
import type { WorkspaceLaunchOwnerWindow } from "../host/workspaceLaunch.ts";
import type { registerDesktopIpcHandler } from "./handle.ts";
import { normalizeDesktopAgentWindowInput } from "./hostWindowInput.ts";

export interface RemoteHostOwnerWindow extends WorkspaceLaunchOwnerWindow {
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  minimize(): void;
  setFullScreen(fullScreen: boolean): void;
}

export interface RemoteHostWindowIpcAdapters {
  registerHandler: typeof registerDesktopIpcHandler;
  resolveOwnerWindow(event: IpcMainInvokeEvent): RemoteHostOwnerWindow | null;
  windowAccess: DesktopWindowAccess;
}

export function registerRemoteHostWindowIpc(
  deps: {
    allowAgentWindows: boolean;
    workspaceLaunch: Pick<WorkspaceLaunch, "showAgentWindow">;
  },
  adapters: RemoteHostWindowIpcAdapters
): void {
  adapters.registerHandler(
    desktopIpcChannels.host.window.approveClose,
    (event) =>
      adapters.windowAccess.approveClose(adapters.resolveOwnerWindow(event))
  );
  adapters.registerHandler(
    desktopIpcChannels.host.window.capturePreview,
    () => null
  );
  if (deps.allowAgentWindows) {
    adapters.registerHandler(
      desktopIpcChannels.host.window.openAgentWindow,
      async (event, input) => {
        const ownerWindow = adapters.resolveOwnerWindow(event);
        await deps.workspaceLaunch.showAgentWindow(
          normalizeDesktopAgentWindowInput(input)
        );
        if (!ownerWindow || ownerWindow.isDestroyed()) {
          return;
        }
        ownerWindow.minimize();
      }
    );
  }
  adapters.registerHandler(desktopIpcChannels.host.window.minimize, (event) => {
    const ownerWindow = adapters.resolveOwnerWindow(event);
    if (!ownerWindow || ownerWindow.isDestroyed()) {
      return;
    }
    ownerWindow.minimize();
  });
  adapters.registerHandler(
    desktopIpcChannels.host.window.toggleMaximize,
    (event) => {
      const ownerWindow = adapters.resolveOwnerWindow(event);
      if (!ownerWindow || ownerWindow.isDestroyed()) {
        return;
      }
      ownerWindow.setFullScreen(!ownerWindow.isFullScreen());
    }
  );
}
