import { createElement } from "react";
import type { DesktopWorkbenchContributionFactory } from "../workspaceWorkbenchContributionFactory";
import { createDesktopRemotePreviewResolver } from "../../desktopRemotePreviewResolver.ts";
import { createWorkspaceRemotePreviewController } from "../../workspaceRemotePreviewController.ts";
import {
  createWorkspaceRemotePreviewContribution,
  isWorkspaceRemotePreviewContributionEnabled
} from "../workspaceRemotePreviewContribution.ts";
import { WorkspaceWorkbenchTrafficLights } from "../../../ui/WorkspaceWorkbenchTrafficLights.ts";

export const remotePreviewWorkbenchContributionFactory: DesktopWorkbenchContributionFactory =
  {
    id: "workspace-remote-preview",
    order: 25,
    requiredRemoteCapability: "preview",
    create(context) {
      if (!isWorkspaceRemotePreviewContributionEnabled(context)) {
        return null;
      }
      return createWorkspaceRemotePreviewContribution({
        controller: createWorkspaceRemotePreviewController({
          resolver: createDesktopRemotePreviewResolver({
            assignmentId: context.workspaceId,
            remoteCapabilities: context.remoteCapabilities,
            runtimeApi: context.runtimeApi,
            runtimeMode: context.runtimeMode
          })
        }),
        icon: createElement(
          "svg",
          {
            "aria-hidden": true,
            className: "h-6 w-6",
            fill: "none",
            viewBox: "0 0 24 24"
          },
          createElement("path", {
            d: "M4 5.75h16v12.5H4zM4 9h16M8 5.75V9",
            stroke: "currentColor",
            strokeLinecap: "round",
            strokeLinejoin: "round",
            strokeWidth: 1.5
          })
        ),
        i18n: context.i18n,
        renderTrafficLights: (headerContext) =>
          createElement(WorkspaceWorkbenchTrafficLights, {
            className: "nodrag",
            displayMode: headerContext.displayMode,
            i18n: context.i18n,
            windowActions: headerContext.windowActions
          })
      });
    }
  };
