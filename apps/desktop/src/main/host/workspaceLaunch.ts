import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type { AgentGUIProviderTarget } from "@tutti-os/agent-gui";
import type { DesktopAgentProviderStatusSnapshot } from "../../shared/contracts/ipc.ts";

export interface WorkspaceLaunchOwnerWindow {
  close(): void;
  destroy?(): void;
}

export interface WorkspaceLaunchAdapters {
  showAgentWindow(input: WorkspaceLaunchAgentWindowInput): Promise<void>;
  showRemotePreviewWindow?(
    input: WorkspaceLaunchRemotePreviewWindowInput
  ): Promise<void>;
  showWorkspaceWindow(workspaceID: string): Promise<void>;
  warnStartupWindowResolutionFailure(error: unknown): void;
}

export interface WorkspaceLaunchAgentWindowInput {
  agentSessionID?: string | null;
  agentTargetID?: string | null;
  providerStatusSnapshot?: DesktopAgentProviderStatusSnapshot | null;
  providerTargets?: readonly AgentGUIProviderTarget[];
  provider?: string | null;
  workspaceID: string;
}

export interface WorkspaceLaunchRemotePreviewWindowInput {
  previewUrl: string;
  workspaceID: string;
}

export interface WorkspaceLaunch {
  openStartupWindow(): Promise<void>;
  showAgentWindow(input: WorkspaceLaunchAgentWindowInput): Promise<void>;
  showRemotePreview(
    input: WorkspaceLaunchRemotePreviewWindowInput
  ): Promise<void>;
  showWorkspace(
    ownerWindow: WorkspaceLaunchOwnerWindow | null,
    workspaceID: string
  ): Promise<void>;
}

export interface WorkspaceLaunchDependencies {
  adapters: WorkspaceLaunchAdapters;
  assertAuthorized?: () => void;
  expectedWorkspaceID?: string;
  tuttidClient: Pick<TuttidClient, "getStartupWorkspace">;
}

export function createWorkspaceLaunch(
  deps: WorkspaceLaunchDependencies
): WorkspaceLaunch {
  return {
    async openStartupWindow() {
      try {
        assertAuthorized();
        const workspaceID = await resolveStartupWorkspaceID();
        assertAuthorized();
        await deps.adapters.showWorkspaceWindow(workspaceID);
        assertAuthorized();
      } catch (error) {
        deps.adapters.warnStartupWindowResolutionFailure(error);
        throw error;
      }
    },

    showAgentWindow(input) {
      assertAuthorized();
      return deps.adapters.showAgentWindow({
        ...input,
        workspaceID: resolveWorkspaceID(input.workspaceID)
      });
    },
    showRemotePreview(input) {
      assertAuthorized();
      if (!deps.adapters.showRemotePreviewWindow) {
        throw new Error("Remote preview window is unavailable.");
      }
      return deps.adapters.showRemotePreviewWindow({
        previewUrl: input.previewUrl,
        workspaceID: resolveWorkspaceID(input.workspaceID)
      });
    },
    showWorkspace
  };

  async function resolveStartupWorkspaceID(): Promise<string> {
    const workspaceToRestore = await deps.tuttidClient.getStartupWorkspace();
    assertAuthorized();
    if (!workspaceToRestore) {
      throw new Error("tuttid did not return a startup workspace");
    }
    return resolveWorkspaceID(workspaceToRestore.id);
  }

  async function showWorkspace(
    ownerWindow: WorkspaceLaunchOwnerWindow | null,
    workspaceID: string
  ): Promise<void> {
    assertAuthorized();
    const resolvedWorkspaceID = resolveWorkspaceID(workspaceID);
    await deps.adapters.showWorkspaceWindow(resolvedWorkspaceID);
    assertAuthorized();
    forceCloseWindow(ownerWindow);
  }

  function assertAuthorized(): void {
    deps.assertAuthorized?.();
  }

  function resolveWorkspaceID(workspaceID: string): string {
    const expectedWorkspaceID = deps.expectedWorkspaceID?.trim();
    if (expectedWorkspaceID && workspaceID !== expectedWorkspaceID) {
      throw new Error(
        "Workspace launch target does not match the authenticated assignment."
      );
    }
    return expectedWorkspaceID || workspaceID;
  }
}

function forceCloseWindow(
  ownerWindow: WorkspaceLaunchOwnerWindow | null
): void {
  if (!ownerWindow) {
    return;
  }

  if (typeof ownerWindow.destroy === "function") {
    ownerWindow.destroy();
    return;
  }

  ownerWindow.close();
}
