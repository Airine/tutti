import { Button, LoadingIcon } from "@tutti-os/ui-system";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "@shared/i18n";
import type {
  WorkspaceGitDiffController,
  WorkspaceGitDiffControllerSnapshot
} from "../services/workspaceGitDiffController.ts";
import { useWorkspaceNodeControllerSnapshot } from "./useWorkspaceNodeControllerSnapshot.ts";

export function WorkspaceGitDiffNodeBody({
  controller,
  i18n
}: {
  controller: WorkspaceGitDiffController;
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
}): React.JSX.Element {
  const snapshot = useWorkspaceNodeControllerSnapshot(controller);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background-base)] text-[var(--text-primary)]">
      <div className="flex shrink-0 items-center justify-end border-b border-[var(--border-subtle)] bg-[var(--background-panel)] px-4 py-3">
        <Button
          disabled={snapshot.loading}
          onClick={() => void controller.refresh()}
          size="sm"
          type="button"
          variant="secondary"
        >
          {snapshot.loading ? (
            <LoadingIcon aria-hidden className="size-3.5 animate-spin" />
          ) : null}
          {i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.refresh)}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <WorkspaceGitDiffContent i18n={i18n} snapshot={snapshot} />
      </div>
    </div>
  );
}

function WorkspaceGitDiffContent({
  i18n,
  snapshot
}: {
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
  snapshot: WorkspaceGitDiffControllerSnapshot;
}): React.JSX.Element {
  const content = snapshot.content;
  if (snapshot.loading && content === null) {
    return (
      <WorkspaceGitDiffStatus
        loading
        message={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.loading)}
      />
    );
  }
  if (snapshot.loadFailed || content === null) {
    return (
      <WorkspaceGitDiffStatus
        message={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.error)}
      />
    );
  }
  if (content.status === "not-git-repo") {
    return (
      <WorkspaceGitDiffStatus
        message={i18n.t(
          workspaceWorkbenchDesktopI18nKeys.gitDiff.notGitRepository
        )}
      />
    );
  }
  if (content.status === "too-large") {
    return (
      <WorkspaceGitDiffStatus
        message={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.tooLarge)}
      />
    );
  }
  if (!content.hasChanges) {
    return (
      <WorkspaceGitDiffStatus
        message={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.empty)}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-col gap-4">
      {content.stagedPatch ? (
        <WorkspaceGitDiffPatch
          patch={content.stagedPatch}
          title={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.staged)}
        />
      ) : null}
      {content.unstagedPatch ? (
        <WorkspaceGitDiffPatch
          patch={content.unstagedPatch}
          title={i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.unstaged)}
        />
      ) : null}
      {content.untrackedPaths.length > 0 ? (
        <WorkspaceGitDiffUntracked i18n={i18n} paths={content.untrackedPaths} />
      ) : null}
    </div>
  );
}

function WorkspaceGitDiffPatch({
  patch,
  title
}: {
  patch: string;
  title: string;
}): React.JSX.Element {
  return (
    <section className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--background-panel)]">
      <h2 className="border-b border-[var(--border-subtle)] bg-[var(--transparency-block)] px-3 py-2 text-xs font-semibold text-[var(--text-secondary)]">
        {title}
      </h2>
      <pre
        className="m-0 max-h-[360px] overflow-auto p-3 font-[var(--tsh-font-mono)] text-[11px] leading-5 whitespace-pre text-[var(--text-primary)]"
        tabIndex={0}
      >
        <code>{patch}</code>
      </pre>
    </section>
  );
}

function WorkspaceGitDiffUntracked({
  i18n,
  paths
}: {
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
  paths: readonly string[];
}): React.JSX.Element {
  return (
    <section className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--background-panel)]">
      <h2 className="border-b border-[var(--border-subtle)] bg-[var(--transparency-block)] px-3 py-2 text-xs font-semibold text-[var(--text-secondary)]">
        {i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.untracked)}
      </h2>
      <ul className="m-0 list-none space-y-1 p-3">
        {paths.map((path) => (
          <li key={path}>
            <code className="break-all font-[var(--tsh-font-mono)] text-[11px] leading-5 text-[var(--text-primary)]">
              {path}
            </code>
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorkspaceGitDiffStatus({
  loading = false,
  message
}: {
  loading?: boolean;
  message: string;
}): React.JSX.Element {
  return (
    <div
      aria-live="polite"
      className="flex h-full min-h-48 items-center justify-center gap-2 px-6 text-center text-sm text-[var(--text-secondary)]"
      role="status"
    >
      {loading ? (
        <LoadingIcon aria-hidden className="size-4 animate-spin" />
      ) : null}
      <span>{message}</span>
    </div>
  );
}
