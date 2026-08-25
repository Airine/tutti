import { Button, LoadingIcon } from "@tutti-os/ui-system";
import type { DesktopRemoteMergeRequestStatus } from "@shared/contracts/ipc";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "@shared/i18n";
import {
  unavailableMergeRequest,
  type WorkspaceMergeRequestController
} from "../services/workspaceMergeRequestController.ts";
import { useWorkspaceNodeControllerSnapshot } from "./useWorkspaceNodeControllerSnapshot.ts";

export function WorkspaceMergeRequestNodeBody({
  controller,
  i18n
}: {
  controller: WorkspaceMergeRequestController;
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
}): React.JSX.Element {
  const snapshot = useWorkspaceNodeControllerSnapshot(controller);

  if (snapshot.loading && snapshot.value === null) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-[var(--text-secondary)]">
        <LoadingIcon aria-hidden className="mr-2 size-4 animate-spin" />
        {i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.loading)}
      </div>
    );
  }

  const current = snapshot.value ?? unavailableMergeRequest();
  const branchText =
    current.sourceBranch && current.targetBranch
      ? i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.branchPair, {
          source: current.sourceBranch,
          target: current.targetBranch
        })
      : i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.noBranch);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-auto bg-[var(--background-base)] p-6 text-[var(--text-primary)]">
      <div className="flex items-center justify-between gap-4">
        <span className="rounded-full border border-[var(--border-subtle)] px-3 py-1 text-xs font-medium tracking-wide text-[var(--text-secondary)] uppercase">
          {resolveDesktopMergeRequestStatusLabel(i18n, current.status)}
        </span>
        <div className="flex items-center gap-2">
          <Button
            disabled={snapshot.loading || snapshot.mutating}
            onClick={() => void controller.refresh()}
            size="sm"
            type="button"
            variant="secondary"
          >
            {snapshot.loading ? (
              <LoadingIcon aria-hidden className="size-3.5 animate-spin" />
            ) : null}
            {i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.refresh)}
          </Button>
          <Button
            disabled={snapshot.loading || snapshot.mutating}
            onClick={() => void controller.ensure()}
            size="sm"
            type="button"
          >
            {snapshot.mutating ? (
              <LoadingIcon aria-hidden className="size-3.5 animate-spin" />
            ) : null}
            {i18n.t(
              snapshot.mutating
                ? workspaceWorkbenchDesktopI18nKeys.mergeRequest.ensuring
                : workspaceWorkbenchDesktopI18nKeys.mergeRequest.ensure
            )}
          </Button>
        </div>
      </div>
      {snapshot.mutationFailed ? (
        <p
          aria-live="polite"
          className="rounded-lg border border-[color-mix(in_srgb,var(--state-danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--state-danger)_10%,var(--background-base))] px-3 py-2 text-sm text-[var(--state-danger)]"
          role="status"
        >
          {i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.ensureFailed)}
        </p>
      ) : null}
      <div className="space-y-2">
        <h2 className="text-lg font-semibold">
          {current.title ??
            i18n.t(
              workspaceWorkbenchDesktopI18nKeys.mergeRequest.titleFallback
            )}
        </h2>
        <p className="text-sm text-[var(--text-secondary)]">
          {current.status === "unavailable"
            ? i18n.t(
                workspaceWorkbenchDesktopI18nKeys.mergeRequest
                  .unavailableDescription
              )
            : branchText}
        </p>
      </div>
      {current.updatedAt ? (
        <p className="text-xs text-[var(--text-tertiary)]">
          {i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.updatedAt, {
            value: current.updatedAt
          })}
        </p>
      ) : null}
      {current.url ? (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--background-panel)] p-3">
          <div className="mb-1 text-xs text-[var(--text-secondary)]">
            {i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.urlLabel)}
          </div>
          <code className="break-all text-xs text-[var(--text-primary)] select-text">
            {current.url}
          </code>
        </div>
      ) : null}
    </div>
  );
}

function resolveDesktopMergeRequestStatusLabel(
  i18n: WorkspaceWorkbenchDesktopI18nRuntime,
  status: DesktopRemoteMergeRequestStatus["status"]
): string {
  switch (status) {
    case "open":
      return i18n.t(workspaceWorkbenchDesktopI18nKeys.mergeRequest.statusOpen);
    case "closed":
      return i18n.t(
        workspaceWorkbenchDesktopI18nKeys.mergeRequest.statusClosed
      );
    case "merged":
      return i18n.t(
        workspaceWorkbenchDesktopI18nKeys.mergeRequest.statusMerged
      );
    default:
      return i18n.t(
        workspaceWorkbenchDesktopI18nKeys.mergeRequest.statusUnavailable
      );
  }
}
