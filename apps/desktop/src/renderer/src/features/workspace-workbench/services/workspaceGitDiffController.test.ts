import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceGitDiffResponse } from "@tutti-os/client-tuttid-ts";
import { createWorkspaceGitDiffController } from "./workspaceGitDiffController.ts";

test("workspace Git diff controller keeps only the latest connected read", async () => {
  const reads: Deferred<WorkspaceGitDiffResponse>[] = [];
  const controller = createWorkspaceGitDiffController({
    reader: {
      read() {
        const read = deferred<WorkspaceGitDiffResponse>();
        reads.push(read);
        return read.promise;
      }
    }
  });
  const disconnect = controller.connect();
  assert.equal(reads.length, 1);

  const latestRefresh = controller.refresh();
  assert.equal(reads.length, 2);
  const latestRead = reads[1];
  assert.ok(latestRead);
  latestRead.resolve({
    ...readyResponse(),
    unstagedPatch: "diff --git a/new.ts b/new.ts\n"
  });
  await latestRefresh;
  assert.deepEqual(controller.getSnapshot(), {
    content: {
      hasChanges: true,
      stagedPatch: "",
      status: "ready",
      unstagedPatch: "diff --git a/new.ts b/new.ts\n",
      untrackedPaths: []
    },
    loadFailed: false,
    loading: false
  });

  const staleRead = reads[0];
  assert.ok(staleRead);
  staleRead.resolve({
    root: null,
    stagedPatch: "",
    status: "too-large",
    unstagedPatch: "",
    untrackedPaths: []
  });
  await flushPromises();
  assert.equal(controller.getSnapshot().content?.status, "ready");
  disconnect();
});

test("workspace Git diff controller ignores a read completed after disconnect", async () => {
  const read = deferred<WorkspaceGitDiffResponse>();
  const controller = createWorkspaceGitDiffController({
    reader: { read: () => read.promise }
  });
  const disconnect = controller.connect();
  disconnect();
  read.resolve(readyResponse());
  await flushPromises();
  assert.equal(controller.getSnapshot().content, null);
});

function readyResponse(): WorkspaceGitDiffResponse {
  return {
    root: "/workspace",
    stagedPatch: "",
    status: "ready",
    unstagedPatch: "",
    untrackedPaths: []
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
