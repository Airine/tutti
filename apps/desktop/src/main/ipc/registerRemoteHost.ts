import { desktopIpcChannels } from "../../shared/contracts/ipc.ts";
import type { WorkspaceLaunch } from "../host/workspaceLaunch.ts";
import {
  registerRemoteHostWindowIpc,
  type RemoteHostWindowIpcAdapters
} from "./registerRemoteHostWindow.ts";

export interface RemoteHostIpcDependencies {
  allowAgentWindows: boolean;
  workspaceLaunch: Pick<WorkspaceLaunch, "showAgentWindow" | "showWorkspace">;
}

export function registerRemoteHostIpc(
  deps: RemoteHostIpcDependencies,
  adapters: RemoteHostWindowIpcAdapters
): void {
  registerRemoteHostWindowIpc(
    {
      allowAgentWindows: deps.allowAgentWindows,
      workspaceLaunch: deps.workspaceLaunch
    },
    adapters
  );
  adapters.registerHandler(
    desktopIpcChannels.host.workspace.showWorkspace,
    (event, workspaceID) =>
      deps.workspaceLaunch.showWorkspace(
        adapters.resolveOwnerWindow(event),
        workspaceID
      )
  );
}
