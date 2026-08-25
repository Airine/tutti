import { createElement, lazy, Suspense, type ReactNode } from "react";
import type {
  WorkbenchFrame,
  WorkbenchHostNodeHeaderContext
} from "@tutti-os/workbench-surface";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "../../../../../../shared/i18n/index.ts";
import type { WorkspaceMergeRequestController } from "../workspaceMergeRequestController.ts";
import type { DesktopWorkbenchContribution } from "./workspaceWorkbenchContributionFactory.ts";

export const workspaceMergeRequestNodeID = "workspace-merge-request";

const workspaceMergeRequestNodeFrame: WorkbenchFrame = {
  height: 420,
  width: 520,
  x: 220,
  y: 128
};

const WorkspaceMergeRequestNodeBody = lazy(async () => {
  const module = await import("../../ui/WorkspaceMergeRequestNodeBody.tsx");
  return { default: module.WorkspaceMergeRequestNodeBody };
});

export function createWorkspaceMergeRequestContribution(input: {
  controller: WorkspaceMergeRequestController;
  icon: ReactNode;
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
  renderTrafficLights: (
    context: Pick<
      WorkbenchHostNodeHeaderContext,
      "displayMode" | "windowActions"
    >
  ) => ReactNode;
}): DesktopWorkbenchContribution {
  const title = input.i18n.t(
    workspaceWorkbenchDesktopI18nKeys.nodes.mergeRequest
  );
  return {
    dispose: () => input.controller.dispose(),
    dockEntries: [
      {
        icon: input.icon,
        id: workspaceMergeRequestNodeID,
        label: title,
        launchBehavior: "enabled",
        matchNode: (node) => node.data.typeId === workspaceMergeRequestNodeID,
        order: 35,
        sectionId: "apps",
        typeId: workspaceMergeRequestNodeID,
        visibility: "always"
      }
    ],
    id: workspaceMergeRequestNodeID,
    nodes: [
      {
        frame: workspaceMergeRequestNodeFrame,
        instance: { mode: "single" },
        renderBody: () =>
          createElement(
            Suspense,
            {
              fallback: createElement(
                "div",
                {
                  className:
                    "flex h-full items-center justify-center p-8 text-sm text-[var(--text-secondary)]"
                },
                input.i18n.t(
                  workspaceWorkbenchDesktopI18nKeys.mergeRequest.loading
                )
              )
            },
            createElement(WorkspaceMergeRequestNodeBody, {
              controller: input.controller,
              i18n: input.i18n
            })
          ),
        renderHeader: (context) =>
          createElement(
            "div",
            {
              className:
                "flex h-full min-h-0 items-center gap-3 bg-[var(--background-panel)] px-3 pl-4"
            },
            input.renderTrafficLights(context),
            createElement(
              "div",
              {
                className:
                  "min-w-0 flex-1 truncate text-sm font-medium text-[var(--text-primary)]"
              },
              title
            )
          ),
        title,
        typeId: workspaceMergeRequestNodeID,
        window: {
          closable: true,
          defaultOpen: false,
          minimizedDock: { kind: "snapshot" },
          minimizable: true,
          surfaceLayer: "dialog-popover"
        }
      }
    ],
    onLaunchRequest: (request) => {
      if (request.typeId !== workspaceMergeRequestNodeID) {
        return null;
      }
      return {
        defaultFrame: workspaceMergeRequestNodeFrame,
        dockEntryId: workspaceMergeRequestNodeID,
        framePolicy: "cascade",
        instanceId: workspaceMergeRequestNodeID,
        title,
        typeId: workspaceMergeRequestNodeID
      };
    }
  };
}
