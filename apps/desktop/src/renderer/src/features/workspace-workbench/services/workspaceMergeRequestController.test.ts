import assert from "node:assert/strict";
import test from "node:test";
import type { DesktopRemoteMergeRequestStatus } from "@shared/contracts/ipc";
import { createWorkspaceMergeRequestController } from "./workspaceMergeRequestController.ts";

test("workspace merge-request controller projects failures without leaking them", async () => {
  const controller = createWorkspaceMergeRequestController({
    service: {
      async ensure() {
        throw new Error("not used");
      },
      async getStatus() {
        throw new Error("private Gateway detail");
      }
    }
  });
  controller.connect();
  await flushPromises();
  assert.deepEqual(controller.getSnapshot(), {
    loading: false,
    mutationFailed: false,
    mutating: false,
    value: {
      assignmentId: "",
      sourceBranch: null,
      status: "unavailable",
      targetBranch: null,
      title: null,
      updatedAt: null,
      url: null
    }
  });
});

test("workspace merge-request controller cancels a disconnected status read", async () => {
  const read = deferred<DesktopRemoteMergeRequestStatus>();
  const controller = createWorkspaceMergeRequestController({
    service: {
      async ensure() {
        throw new Error("not used");
      },
      getStatus: () => read.promise
    }
  });
  const disconnect = controller.connect();
  disconnect();
  read.resolve({
    assignmentId: "assignment-1",
    sourceBranch: "sandbox/user/assignment-1",
    status: "open",
    targetBranch: "main",
    title: "Assignment",
    updatedAt: null,
    url: null
  });
  await flushPromises();
  assert.equal(controller.getSnapshot().value, null);
});

test("workspace merge-request controller applies a server-owned mutation result", async () => {
  const initial = mergeRequestStatus("unavailable");
  const created = mergeRequestStatus("open");
  let mutations = 0;
  const controller = createWorkspaceMergeRequestController({
    service: {
      async ensure() {
        mutations += 1;
        return created;
      },
      async getStatus() {
        return initial;
      }
    }
  });
  controller.connect();
  await flushPromises();

  await controller.ensure();

  assert.equal(mutations, 1);
  assert.deepEqual(controller.getSnapshot(), {
    loading: false,
    mutationFailed: false,
    mutating: false,
    value: created
  });
});

test("workspace merge-request controller preserves status and projects mutation failures", async () => {
  const initial = mergeRequestStatus("open");
  const controller = createWorkspaceMergeRequestController({
    service: {
      async ensure() {
        throw new Error("private GitLab response");
      },
      async getStatus() {
        return initial;
      }
    }
  });
  controller.connect();
  await flushPromises();

  await controller.ensure();

  assert.deepEqual(controller.getSnapshot(), {
    loading: false,
    mutationFailed: true,
    mutating: false,
    value: initial
  });
});

test("workspace merge-request controller discards a disconnected mutation", async () => {
  const mutation = deferred<DesktopRemoteMergeRequestStatus>();
  const initial = mergeRequestStatus("unavailable");
  const controller = createWorkspaceMergeRequestController({
    service: {
      ensure: () => mutation.promise,
      async getStatus() {
        return initial;
      }
    }
  });
  const disconnect = controller.connect();
  await flushPromises();
  const result = controller.ensure();
  disconnect();
  mutation.resolve(mergeRequestStatus("open"));
  await result;

  assert.deepEqual(controller.getSnapshot(), {
    loading: false,
    mutationFailed: false,
    mutating: false,
    value: initial
  });
});

function mergeRequestStatus(
  status: DesktopRemoteMergeRequestStatus["status"]
): DesktopRemoteMergeRequestStatus {
  return {
    assignmentId: "assignment-1",
    sourceBranch: "sandbox/intern/assignment-1",
    status,
    targetBranch: "main",
    title: "Assignment",
    updatedAt: null,
    url: null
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
