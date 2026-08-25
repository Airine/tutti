import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "@shared/contracts/runtime";
import type { WorkspaceSettingsSectionID } from "./workspaceSettingsTypes.ts";

const remoteWorkspaceSettingsSections = new Set<WorkspaceSettingsSectionID>([
  "appearance",
  "general"
]);

export type WorkspaceWorkbenchRemoteContributionCapability = Extract<
  RemoteDesktopCapability,
  "agent" | "files" | "git" | "merge-request" | "preview" | "terminal"
>;

export interface WorkspaceWorkbenchRuntimeAccess {
  readonly remoteCapabilities: readonly RemoteDesktopCapability[];
  readonly runtimeMode: DesktopRuntimeMode;
}

export type WorkspaceAgentGuiProviderRailMode = "catalog" | "exact";

export function resolveWorkspaceAgentGuiProviderRailMode(
  access: WorkspaceWorkbenchRuntimeAccess
): WorkspaceAgentGuiProviderRailMode {
  return access.runtimeMode === "remote" ? "exact" : "catalog";
}

export function isWorkspaceWorkbenchCapabilityEnabled(
  access: WorkspaceWorkbenchRuntimeAccess,
  capability: WorkspaceWorkbenchRemoteContributionCapability
): boolean {
  return (
    access.runtimeMode === "local" ||
    access.remoteCapabilities.includes(capability)
  );
}

export function isWorkspaceWorkbenchContributionEnabled(
  access: WorkspaceWorkbenchRuntimeAccess,
  requiredRemoteCapability: WorkspaceWorkbenchRemoteContributionCapability | null
): boolean {
  if (access.runtimeMode === "local") {
    return true;
  }
  return (
    requiredRemoteCapability !== null &&
    access.remoteCapabilities.includes(requiredRemoteCapability)
  );
}

export function isWorkspaceWorkbenchLocalFeatureEnabled(
  access: WorkspaceWorkbenchRuntimeAccess
): boolean {
  return access.runtimeMode === "local";
}

export function isWorkspaceWorkbenchSettingsSectionEnabled(
  access: WorkspaceWorkbenchRuntimeAccess,
  sectionID: WorkspaceSettingsSectionID
): boolean {
  return (
    isWorkspaceWorkbenchLocalFeatureEnabled(access) ||
    remoteWorkspaceSettingsSections.has(sectionID)
  );
}
