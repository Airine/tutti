import { createElement, lazy, Suspense, type ReactNode } from "react";
import type {
  WorkbenchFrame,
  WorkbenchHostNodeHeaderContext
} from "@tutti-os/workbench-surface";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "../../../../../../shared/i18n/index.ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "../../../../../../shared/contracts/runtime.ts";
import type { WorkspaceRemotePreviewController } from "../workspaceRemotePreviewController.ts";
import type { DesktopWorkbenchContribution } from "./workspaceWorkbenchContributionFactory.ts";

export const workspaceRemotePreviewNodeID = "workspace-remote-preview";

const workspaceRemotePreviewNodeFrame: WorkbenchFrame = {
  height: 640,
  width: 960,
  x: 160,
  y: 96
};

const WorkspaceRemotePreviewNodeBody = lazy(async () => {
  const module = await import("../../ui/WorkspaceRemotePreviewNodeBody.tsx");
  return { default: module.WorkspaceRemotePreviewNodeBody };
});

export function isWorkspaceRemotePreviewContributionEnabled(input: {
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeMode: DesktopRuntimeMode;
}): boolean {
  return (
    input.runtimeMode === "remote" &&
    input.remoteCapabilities.includes("preview")
  );
}

export function createWorkspaceRemotePreviewContribution(input: {
  controller: WorkspaceRemotePreviewController;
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
    workspaceWorkbenchDesktopI18nKeys.nodes.remotePreview
  );
  return {
    dispose: () => input.controller.dispose(),
    dockEntries: [
      {
        icon: input.icon,
        id: workspaceRemotePreviewNodeID,
        label: title,
        launchBehavior: "enabled",
        matchNode: (node) => node.data.typeId === workspaceRemotePreviewNodeID,
        order: 25,
        sectionId: "apps",
        typeId: workspaceRemotePreviewNodeID,
        visibility: "always"
      }
    ],
    id: workspaceRemotePreviewNodeID,
    nodes: [
      {
        frame: workspaceRemotePreviewNodeFrame,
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
                  workspaceWorkbenchDesktopI18nKeys.remotePreview.loading
                )
              )
            },
            createElement(WorkspaceRemotePreviewNodeBody, {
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
        typeId: workspaceRemotePreviewNodeID,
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
      if (request.typeId !== workspaceRemotePreviewNodeID) {
        return null;
      }
      return {
        defaultFrame: workspaceRemotePreviewNodeFrame,
        dockEntryId: workspaceRemotePreviewNodeID,
        framePolicy: "cascade",
        instanceId: workspaceRemotePreviewNodeID,
        title,
        typeId: workspaceRemotePreviewNodeID
      };
    }
  };
}
