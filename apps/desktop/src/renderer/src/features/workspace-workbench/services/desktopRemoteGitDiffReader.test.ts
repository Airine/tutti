import assert from "node:assert/strict";
import test from "node:test";
import {
  createDesktopRemoteGitDiffReader,
  normalizeDesktopRemoteGitDiffResponse
} from "./desktopRemoteGitDiffReader.ts";

test("desktop remote Git diff reader uses its fixed workspace identity", async () => {
  const calls: string[] = [];
  const reader = createDesktopRemoteGitDiffReader({
    remoteCapabilities: ["git"],
    runtimeMode: "remote",
    tuttidClient: {
      async readWorkspaceGitDiff(workspaceId) {
        calls.push(workspaceId);
        return {
          root: "/workspace",
          stagedPatch: "diff --git a/staged.ts b/staged.ts\n",
          status: "ready",
          unstagedPatch: "diff --git a/live.ts b/live.ts\n",
          untrackedPaths: ["notes.txt"]
        };
      }
    },
    workspaceId: "assignment-1"
  });

  assert.deepEqual(await reader.read(), {
    root: "/workspace",
    stagedPatch: "diff --git a/staged.ts b/staged.ts\n",
    status: "ready",
    unstagedPatch: "diff --git a/live.ts b/live.ts\n",
    untrackedPaths: ["notes.txt"]
  });
  assert.deepEqual(calls, ["assignment-1"]);
});

test("desktop remote Git diff reader denies Local and ungranted access before fetch", async () => {
  let calls = 0;
  for (const access of [
    { remoteCapabilities: ["git"] as const, runtimeMode: "local" as const },
    { remoteCapabilities: [] as const, runtimeMode: "remote" as const }
  ]) {
    const reader = createDesktopRemoteGitDiffReader({
      ...access,
      tuttidClient: {
        async readWorkspaceGitDiff() {
          calls += 1;
          return emptyReadyResponse();
        }
      },
      workspaceId: "assignment-1"
    });
    await assert.rejects(
      reader.read(),
      (error: unknown) =>
        error instanceof DOMException && error.name === "NotAllowedError"
    );
  }
  assert.equal(calls, 0);
});

test("desktop remote Git diff normalization rejects malformed or unsafe payloads", () => {
  for (const value of [
    { ...emptyReadyResponse(), extra: true },
    { ...emptyReadyResponse(), root: null },
    { ...emptyReadyResponse(), root: "/workspace/../private" },
    { ...emptyReadyResponse(), root: "C:\\workspace" },
    { ...emptyReadyResponse(), stagedPatch: "diff\u001b[31m" },
    { ...emptyReadyResponse(), stagedPatch: "diff\u0085next" },
    { ...emptyReadyResponse(), stagedPatch: "GIT binary patch\nliteral 1\n" },
    {
      ...emptyReadyResponse(),
      stagedPatch: "diff --git a/a b/a\nGIT binary patch\nliteral 1\n"
    },
    { ...emptyReadyResponse(), untrackedPaths: ["same", "same"] },
    { ...emptyReadyResponse(), untrackedPaths: ["line\nbreak.txt"] },
    { ...emptyReadyResponse(), untrackedPaths: ["../../../etc/passwd"] },
    { ...emptyReadyResponse(), untrackedPaths: ["C:\\Windows"] },
    { ...emptyReadyResponse(), untrackedPaths: ["nested\\file.txt"] },
    {
      ...emptyReadyResponse(),
      stagedPatch: "x".repeat((1 << 20) + 1)
    },
    {
      ...emptyReadyResponse(),
      stagedPatch: "界".repeat((1 << 20) / 2)
    },
    { ...emptyReadyResponse(), untrackedPaths: ["bad-\ud800.txt"] },
    {
      root: "/workspace",
      stagedPatch: "content",
      status: "too-large",
      unstagedPatch: "",
      untrackedPaths: []
    }
  ]) {
    assert.throws(() => normalizeDesktopRemoteGitDiffResponse(value));
  }
});

function emptyReadyResponse() {
  return {
    root: "/workspace",
    stagedPatch: "",
    status: "ready" as const,
    unstagedPatch: "",
    untrackedPaths: [] as string[]
  };
}
