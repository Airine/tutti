import assert from "node:assert/strict";
import test from "node:test";
import {
  createDesktopRemoteMergeRequestService,
  createDesktopRemoteMergeRequestStatusReader
} from "./desktopRemoteMergeRequestStatus.ts";

test("desktop remote merge-request status reader forwards only assignment intent", async () => {
  const calls: unknown[] = [];
  const reader = createDesktopRemoteMergeRequestStatusReader({
    assignmentId: "assignment-1",
    remoteCapabilities: ["merge-request"],
    runtimeApi: {
      async getRemoteMergeRequestStatus(input) {
        calls.push(input);
        return {
          assignmentId: input.assignmentId,
          sourceBranch: "sandbox/intern/assignment-1",
          status: "open",
          targetBranch: "main",
          title: "Assignment MR",
          updatedAt: "2026-07-11T00:00:00.000Z",
          url: "https://gitlab.example.test/group/project/-/merge_requests/7"
        };
      }
    },
    runtimeMode: "remote"
  });

  assert.deepEqual(await reader.getStatus(), {
    assignmentId: "assignment-1",
    sourceBranch: "sandbox/intern/assignment-1",
    status: "open",
    targetBranch: "main",
    title: "Assignment MR",
    updatedAt: "2026-07-11T00:00:00.000Z",
    url: "https://gitlab.example.test/group/project/-/merge_requests/7"
  });
  assert.deepEqual(calls, [{ assignmentId: "assignment-1" }]);
});

test("desktop remote merge-request service forwards only assignment mutation intent", async () => {
  const calls: unknown[] = [];
  const service = createDesktopRemoteMergeRequestService({
    assignmentId: "assignment-1",
    remoteCapabilities: ["merge-request"],
    runtimeApi: {
      async ensureRemoteMergeRequest(input) {
        calls.push(input);
        return {
          assignmentId: input.assignmentId,
          sourceBranch: "sandbox/intern/assignment-1",
          status: "open",
          targetBranch: "main",
          title: "Assignment MR",
          updatedAt: null,
          url: null
        };
      },
      async getRemoteMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    runtimeMode: "remote"
  });

  assert.equal((await service.ensure()).status, "open");
  assert.deepEqual(calls, [{ assignmentId: "assignment-1" }]);
});

test("desktop remote merge-request service denies an unavailable mutation bridge", async () => {
  const service = createDesktopRemoteMergeRequestService({
    assignmentId: "assignment-1",
    remoteCapabilities: ["merge-request"],
    runtimeApi: {
      async getRemoteMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    runtimeMode: "remote"
  });

  await assert.rejects(
    service.ensure(),
    (error: unknown) =>
      error instanceof DOMException && error.name === "NotAllowedError"
  );
});

test("desktop remote merge-request status reader denies Local and ungranted access", async () => {
  let calls = 0;
  for (const input of [
    {
      remoteCapabilities: ["merge-request"] as const,
      runtimeMode: "local" as const
    },
    { remoteCapabilities: [] as const, runtimeMode: "remote" as const }
  ]) {
    const reader = createDesktopRemoteMergeRequestStatusReader({
      assignmentId: "assignment-1",
      ...input,
      runtimeApi: {
        async getRemoteMergeRequestStatus() {
          calls += 1;
          return {
            assignmentId: "assignment-1",
            sourceBranch: null,
            status: "unavailable",
            targetBranch: null,
            title: null,
            updatedAt: null,
            url: null
          };
        }
      }
    });
    await assert.rejects(
      reader.getStatus(),
      (error: unknown) =>
        error instanceof DOMException && error.name === "NotAllowedError"
    );
  }

  const readerWithoutBridge = createDesktopRemoteMergeRequestStatusReader({
    assignmentId: "assignment-1",
    remoteCapabilities: ["merge-request"],
    runtimeApi: {},
    runtimeMode: "remote"
  });
  await assert.rejects(readerWithoutBridge.getStatus());
  assert.equal(calls, 0);
});
