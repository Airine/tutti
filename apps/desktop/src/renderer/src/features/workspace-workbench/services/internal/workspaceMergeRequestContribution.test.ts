import assert from "node:assert/strict";
import test from "node:test";
import { isValidElement } from "react";
import type { WorkspaceWorkbenchDesktopI18nRuntime } from "@shared/i18n";
import type { WorkspaceMergeRequestController } from "../workspaceMergeRequestController.ts";
import { createWorkspaceMergeRequestContribution } from "./workspaceMergeRequestContribution.ts";

test("workspace merge-request contribution exposes one docked single-instance node", () => {
  const controller = createController();
  const contribution = createWorkspaceMergeRequestContribution({
    controller,
    icon: "MR",
    i18n: createI18n(),
    renderTrafficLights: () => null
  });

  assert.equal(contribution.id, "workspace-merge-request");
  assert.equal(contribution.dockEntries?.[0]?.id, "workspace-merge-request");
  assert.equal(contribution.nodes?.[0]?.typeId, "workspace-merge-request");
  assert.equal(readInjectedController(contribution), controller);
  assert.deepEqual(
    contribution.onLaunchRequest?.({
      layoutConstraints: {
        minHeight: 240,
        minWidth: 320,
        safeArea: {
          bottom: 0,
          left: 0,
          right: 0,
          top: 0
        },
        surfacePadding: 0
      },
      reason: "dock",
      surfaceSize: { height: 900, width: 1200 },
      typeId: "workspace-merge-request",
      workspaceId: "assignment-1"
    }),
    {
      defaultFrame: { height: 420, width: 520, x: 220, y: 128 },
      dockEntryId: "workspace-merge-request",
      framePolicy: "cascade",
      instanceId: "workspace-merge-request",
      title: "Merge Request",
      typeId: "workspace-merge-request"
    }
  );
  contribution.dispose?.();
  assert.equal(controller.disposeCalls, 1);
});

function createController(): WorkspaceMergeRequestController & {
  disposeCalls: number;
} {
  return {
    connect: () => () => {},
    dispose() {
      this.disposeCalls += 1;
    },
    disposeCalls: 0,
    ensure: async () => {},
    getSnapshot: () => ({
      loading: true,
      mutationFailed: false,
      mutating: false,
      value: null
    }),
    refresh: async () => {},
    subscribe: () => () => {}
  };
}

function readInjectedController(
  contribution: ReturnType<typeof createWorkspaceMergeRequestContribution>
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
      if (key === "nodes.mergeRequest") {
        return "Merge Request";
      }
      return key;
    }
  } as WorkspaceWorkbenchDesktopI18nRuntime;
}
