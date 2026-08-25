import assert from "node:assert/strict";
import test from "node:test";
import { isValidElement } from "react";
import type { WorkspaceWorkbenchDesktopI18nRuntime } from "@shared/i18n";
import type { WorkspaceGitDiffController } from "../workspaceGitDiffController.ts";
import {
  createWorkspaceGitDiffContribution,
  isWorkspaceGitDiffContributionEnabled,
  workspaceGitDiffNodeID
} from "./workspaceGitDiffContribution.ts";

test("workspace Git diff contribution exposes one docked single-instance node", () => {
  const controller = createController();
  const contribution = createWorkspaceGitDiffContribution({
    controller,
    icon: "diff",
    i18n: createI18n(),
    renderTrafficLights: () => null
  });

  assert.equal(contribution.id, workspaceGitDiffNodeID);
  assert.equal(contribution.dockEntries?.[0]?.order, 34);
  assert.equal(contribution.nodes?.[0]?.instance?.mode, "single");
  assert.equal(readInjectedController(contribution), controller);
  assert.deepEqual(
    contribution.onLaunchRequest?.({
      layoutConstraints: {
        minHeight: 240,
        minWidth: 320,
        safeArea: { bottom: 0, left: 0, right: 0, top: 0 },
        surfacePadding: 0
      },
      reason: "dock",
      surfaceSize: { height: 900, width: 1200 },
      typeId: workspaceGitDiffNodeID,
      workspaceId: "assignment-1"
    }),
    {
      defaultFrame: { height: 620, width: 900, x: 180, y: 100 },
      dockEntryId: workspaceGitDiffNodeID,
      framePolicy: "cascade",
      instanceId: workspaceGitDiffNodeID,
      title: "Workspace changes",
      typeId: workspaceGitDiffNodeID
    }
  );
  contribution.dispose?.();
  assert.equal(controller.disposeCalls, 1);
});

test("workspace Git diff contribution is Remote-only and capability-gated", () => {
  assert.equal(
    isWorkspaceGitDiffContributionEnabled({
      remoteCapabilities: ["git"],
      runtimeMode: "local"
    }),
    false
  );
  assert.equal(
    isWorkspaceGitDiffContributionEnabled({
      remoteCapabilities: [],
      runtimeMode: "remote"
    }),
    false
  );
  assert.equal(
    isWorkspaceGitDiffContributionEnabled({
      remoteCapabilities: ["git"],
      runtimeMode: "remote"
    }),
    true
  );
});

function createController(): WorkspaceGitDiffController & {
  disposeCalls: number;
} {
  return {
    connect: () => () => {},
    dispose() {
      this.disposeCalls += 1;
    },
    disposeCalls: 0,
    getSnapshot: () => ({ content: null, loadFailed: false, loading: true }),
    refresh: async () => {},
    subscribe: () => () => {}
  };
}

function readInjectedController(
  contribution: ReturnType<typeof createWorkspaceGitDiffContribution>
): unknown {
  const renderBody = contribution.nodes?.[0]?.renderBody;
  assert.ok(renderBody);
  const suspense = renderBody({} as never);
  assert.ok(isValidElement(suspense));
  const child = (suspense.props as { children?: unknown }).children;
  assert.ok(isValidElement(child));
  return (child.props as { controller?: unknown }).controller;
}

function createI18n(): WorkspaceWorkbenchDesktopI18nRuntime {
  return {
    t(key) {
      return key === "nodes.gitDiff" ? "Workspace changes" : key;
    }
  } as WorkspaceWorkbenchDesktopI18nRuntime;
}
