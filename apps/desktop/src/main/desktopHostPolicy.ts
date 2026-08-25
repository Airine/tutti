import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "../shared/contracts/runtime.ts";

export interface DesktopHostPolicy {
  allowAgent: boolean;
  allowBrowser: boolean;
  allowComputerUse: boolean;
  allowDeveloperLogs: boolean;
  allowDockPreviewCache: boolean;
  allowFileWorkspace: boolean;
  allowGit: boolean;
  allowLocalFiles: boolean;
  allowMergeRequest: boolean;
  allowNotifications: boolean;
  allowPreview: boolean;
  allowTerminal: boolean;
  allowWallpaper: boolean;
  allowWindowContentCapture: boolean;
  allowWorkspaceApps: boolean;
}

const localDesktopHostPolicy: DesktopHostPolicy = {
  allowAgent: true,
  allowBrowser: true,
  allowComputerUse: true,
  allowDeveloperLogs: true,
  allowDockPreviewCache: true,
  allowFileWorkspace: true,
  allowGit: true,
  allowLocalFiles: true,
  allowMergeRequest: true,
  allowNotifications: true,
  allowPreview: true,
  allowTerminal: true,
  allowWallpaper: true,
  allowWindowContentCapture: true,
  allowWorkspaceApps: true
};

const remoteDesktopHostPolicy: DesktopHostPolicy = {
  allowAgent: false,
  // Remote browser/localhost preview requires the authenticated preview
  // gateway adapter. Keep the existing local Browser Node path unavailable
  // until that adapter is supplied rather than falling back to direct access.
  allowBrowser: false,
  allowComputerUse: false,
  allowDeveloperLogs: false,
  allowDockPreviewCache: false,
  allowFileWorkspace: false,
  allowGit: false,
  allowLocalFiles: false,
  allowMergeRequest: false,
  allowNotifications: false,
  allowPreview: false,
  allowTerminal: false,
  allowWallpaper: false,
  allowWindowContentCapture: false,
  allowWorkspaceApps: false
};

export function resolveDesktopHostPolicy(
  mode: DesktopRuntimeMode,
  capabilities: readonly RemoteDesktopCapability[] = []
): DesktopHostPolicy {
  if (mode === "local") {
    return { ...localDesktopHostPolicy };
  }
  const granted = new Set(capabilities);
  return {
    ...remoteDesktopHostPolicy,
    allowAgent: granted.has("agent"),
    allowFileWorkspace: granted.has("files"),
    allowGit: granted.has("git"),
    allowMergeRequest: granted.has("merge-request"),
    allowPreview: granted.has("preview"),
    allowTerminal: granted.has("terminal")
  };
}

export function allowDesktopElectronDiagnosticSwitches(input: {
  hasInjectedBackendRuntime: boolean;
  isPackaged: boolean;
}): boolean {
  return !input.isPackaged && !input.hasInjectedBackendRuntime;
}

export function resolveDesktopDevelopmentRendererUrl(input: {
  environmentValue: string | undefined;
  isPackaged: boolean;
  runtimeMode: DesktopRuntimeMode;
}): string | undefined {
  if (input.isPackaged || input.runtimeMode === "remote") {
    return undefined;
  }

  return input.environmentValue?.trim() || undefined;
}
