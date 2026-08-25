import assert from "node:assert/strict";
import test from "node:test";
import {
  isWorkspaceWorkbenchCapabilityEnabled,
  isWorkspaceWorkbenchContributionEnabled,
  isWorkspaceWorkbenchLocalFeatureEnabled,
  isWorkspaceWorkbenchSettingsSectionEnabled,
  resolveWorkspaceAgentGuiProviderRailMode
} from "./workspaceWorkbenchRuntimeAccess.ts";

test("local workbench access enables local and capability-backed contributions", () => {
  const access = {
    remoteCapabilities: [],
    runtimeMode: "local"
  } as const;

  assert.equal(isWorkspaceWorkbenchCapabilityEnabled(access, "agent"), true);
  assert.equal(isWorkspaceWorkbenchContributionEnabled(access, null), true);
  assert.equal(isWorkspaceWorkbenchLocalFeatureEnabled(access), true);
  assert.equal(resolveWorkspaceAgentGuiProviderRailMode(access), "catalog");
  assert.equal(
    isWorkspaceWorkbenchSettingsSectionEnabled(access, "developer"),
    true
  );
});

test("remote workbench access enables only explicitly granted contributions", () => {
  const access = {
    remoteCapabilities: ["agent", "files"],
    runtimeMode: "remote"
  } as const;

  assert.equal(isWorkspaceWorkbenchCapabilityEnabled(access, "agent"), true);
  assert.equal(
    isWorkspaceWorkbenchCapabilityEnabled(access, "terminal"),
    false
  );
  assert.equal(isWorkspaceWorkbenchContributionEnabled(access, "files"), true);
  assert.equal(isWorkspaceWorkbenchCapabilityEnabled(access, "git"), false);
  assert.equal(isWorkspaceWorkbenchCapabilityEnabled(access, "preview"), false);
  assert.equal(
    isWorkspaceWorkbenchContributionEnabled(access, "merge-request"),
    false
  );
  assert.equal(
    isWorkspaceWorkbenchContributionEnabled(access, "terminal"),
    false
  );
  assert.equal(isWorkspaceWorkbenchContributionEnabled(access, null), false);
  assert.equal(isWorkspaceWorkbenchLocalFeatureEnabled(access), false);
  assert.equal(resolveWorkspaceAgentGuiProviderRailMode(access), "exact");
  assert.equal(
    isWorkspaceWorkbenchSettingsSectionEnabled(access, "appearance"),
    true
  );
  assert.equal(
    isWorkspaceWorkbenchSettingsSectionEnabled(access, "agent"),
    false
  );
});
