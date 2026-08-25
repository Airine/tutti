import assert from "node:assert/strict";
import test from "node:test";
import { isValidElement } from "react";
import type { WorkspaceWorkbenchDesktopI18nRuntime } from "@shared/i18n";
import type { WorkspaceRemotePreviewController } from "../workspaceRemotePreviewController.ts";
import {
  createWorkspaceRemotePreviewContribution,
  isWorkspaceRemotePreviewContributionEnabled,
  workspaceRemotePreviewNodeID
} from "./workspaceRemotePreviewContribution.ts";

test("workspace remote preview contribution exposes one docked single-instance node", () => {
  const controller = createController();
  const contribution = createWorkspaceRemotePreviewContribution({
    controller,
    icon: "preview",
    i18n: createI18n(),
    renderTrafficLights: () => null
  });

  assert.equal(contribution.id, workspaceRemotePreviewNodeID);
  assert.equal(contribution.dockEntries?.[0]?.order, 25);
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
      typeId: workspaceRemotePreviewNodeID,
      workspaceId: "assignment-1"
    }),
    {
      defaultFrame: { height: 640, width: 960, x: 160, y: 96 },
      dockEntryId: workspaceRemotePreviewNodeID,
      framePolicy: "cascade",
      instanceId: workspaceRemotePreviewNodeID,
      title: "Remote Preview",
      typeId: workspaceRemotePreviewNodeID
    }
  );
  contribution.dispose?.();
  assert.equal(controller.disposeCalls, 1);
});

test("remote preview contribution fails closed outside authorized remote mode", () => {
  assert.equal(
    isWorkspaceRemotePreviewContributionEnabled({
      remoteCapabilities: ["preview"],
      runtimeMode: "local"
    }),
    false
  );
  assert.equal(
    isWorkspaceRemotePreviewContributionEnabled({
      remoteCapabilities: [],
      runtimeMode: "remote"
    }),
    false
  );
  assert.equal(
    isWorkspaceRemotePreviewContributionEnabled({
      remoteCapabilities: ["preview"],
      runtimeMode: "remote"
    }),
    true
  );
});

function createController(): WorkspaceRemotePreviewController & {
  disposeCalls: number;
} {
  return {
    connect: () => () => {},
    dispose() {
      this.disposeCalls += 1;
    },
    disposeCalls: 0,
    getSnapshot: () => ({
      opened: false,
      pathInput: "",
      portInput: "3000",
      status: "idle"
    }),
    resolve: async () => {},
    setPathInput() {},
    setPortInput() {},
    subscribe: () => () => {}
  };
}

function readInjectedController(
  contribution: ReturnType<typeof createWorkspaceRemotePreviewContribution>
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
      return key === "nodes.remotePreview" ? "Remote Preview" : key;
    }
  } as WorkspaceWorkbenchDesktopI18nRuntime;
}
