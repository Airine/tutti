import type { FormEvent } from "react";
import { Button, Input } from "@tutti-os/ui-system";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "@shared/i18n";
import type { WorkspaceRemotePreviewController } from "../services/workspaceRemotePreviewController.ts";
import { useWorkspaceNodeControllerSnapshot } from "./useWorkspaceNodeControllerSnapshot.ts";

export function WorkspaceRemotePreviewNodeBody({
  controller,
  i18n
}: {
  controller: WorkspaceRemotePreviewController;
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
}): React.JSX.Element {
  const snapshot = useWorkspaceNodeControllerSnapshot(controller);
  const submitPreview = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void controller.resolve();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background-base)] text-[var(--text-primary)]">
      <form
        autoComplete="off"
        className="flex shrink-0 flex-wrap items-end gap-3 border-b border-[var(--border-subtle)] bg-[var(--background-panel)] p-4"
        onSubmit={submitPreview}
      >
        <label className="flex w-28 shrink-0 flex-col gap-1.5 text-xs">
          <span className="text-[var(--text-secondary)]">
            {i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.portLabel)}
          </span>
          <Input
            inputMode="numeric"
            max={65_535}
            min={1}
            onChange={(event) =>
              controller.setPortInput(event.currentTarget.value)
            }
            placeholder={i18n.t(
              workspaceWorkbenchDesktopI18nKeys.remotePreview.portPlaceholder
            )}
            step={1}
            type="number"
            value={snapshot.portInput}
          />
        </label>
        <label className="flex min-w-52 flex-1 flex-col gap-1.5 text-xs">
          <span className="text-[var(--text-secondary)]">
            {i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.pathLabel)}
          </span>
          <Input
            onChange={(event) =>
              controller.setPathInput(event.currentTarget.value)
            }
            placeholder={i18n.t(
              workspaceWorkbenchDesktopI18nKeys.remotePreview.pathPlaceholder
            )}
            spellCheck={false}
            type="text"
            value={snapshot.pathInput}
          />
        </label>
        <Button
          className="shrink-0"
          disabled={snapshot.status === "loading"}
          type="submit"
        >
          {snapshot.opened
            ? i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.refresh)
            : i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.open)}
        </Button>
      </form>
      <div
        aria-busy={snapshot.status === "loading"}
        className="relative flex min-h-0 flex-1 flex-col"
      >
        <div
          className="flex h-full flex-1 items-center justify-center p-8 text-center text-sm text-[var(--text-secondary)]"
          role={
            snapshot.status === "error"
              ? "alert"
              : snapshot.status === "loading" || snapshot.status === "ready"
                ? "status"
                : undefined
          }
        >
          {snapshot.status === "loading"
            ? i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.loading)
            : snapshot.status === "error"
              ? i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.error)
              : snapshot.status === "ready"
                ? i18n.t(workspaceWorkbenchDesktopI18nKeys.remotePreview.opened)
                : i18n.t(
                    workspaceWorkbenchDesktopI18nKeys.remotePreview.description
                  )}
        </div>
      </div>
    </div>
  );
}
