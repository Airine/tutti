import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeDesktopRemoteMergeRequestEnsureRequest,
  normalizeDesktopRemoteMergeRequestEnsureResult,
  normalizeDesktopRemoteMergeRequestStatus,
  normalizeDesktopRemoteMergeRequestStatusRequest
} from "./desktopRemoteMergeRequest.ts";

const effectReceipt = (idempotencyKey = "effect-1") => ({
  assignmentId: "assignment-1",
  auditRecordId: "audit-record-1",
  completedAt: "2026-07-11T00:00:01.000Z",
  idempotencyKey,
  operation: "merge-request-ensure",
  outcome: "applied",
  requestFingerprint: `sha256:${"f".repeat(64)}`
});

test("remote merge-request request must target the authenticated assignment", () => {
  assert.deepEqual(
    normalizeDesktopRemoteMergeRequestStatusRequest(
      { assignmentId: " assignment-1 " },
      "assignment-1"
    ),
    { assignmentId: "assignment-1" }
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatusRequest(
        { assignmentId: "assignment-2" },
        "assignment-1"
      ),
    /match the authenticated assignment/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatusRequest(
        { assignmentId: "assignment-1", extra: true } as Parameters<
          typeof normalizeDesktopRemoteMergeRequestStatusRequest
        >[0],
        "assignment-1"
      ),
    /unsupported fields/u
  );
  assert.deepEqual(
    normalizeDesktopRemoteMergeRequestEnsureRequest(
      { assignmentId: " assignment-1 " },
      "assignment-1"
    ),
    { assignmentId: "assignment-1" }
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestEnsureRequest(
        {
          assignmentId: "assignment-1",
          sourceBranch: "attacker-controlled"
        } as Parameters<
          typeof normalizeDesktopRemoteMergeRequestEnsureRequest
        >[0],
        "assignment-1"
      ),
    /unsupported fields/u
  );
});

test("remote merge-request status normalizes safe Gateway payloads", () => {
  assert.deepEqual(
    normalizeDesktopRemoteMergeRequestStatus(
      {
        assignmentId: "assignment-1",
        sourceBranch: " sandbox/intern/assignment-1 ",
        status: "open",
        targetBranch: "main",
        title: "Assignment MR",
        updatedAt: "2026-07-11T01:02:03+08:00",
        url: "https://gitlab.example.test/group/project/-/merge_requests/7"
      },
      "assignment-1",
      "short-lived-access"
    ),
    {
      assignmentId: "assignment-1",
      sourceBranch: "sandbox/intern/assignment-1",
      status: "open",
      targetBranch: "main",
      title: "Assignment MR",
      updatedAt: "2026-07-10T17:02:03.000Z",
      url: "https://gitlab.example.test/group/project/-/merge_requests/7"
    }
  );
});

test("remote merge-request status rejects token leaks and foreign assignments", () => {
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatus(
        {
          assignmentId: "assignment-2",
          status: "open"
        },
        "assignment-1",
        "short-lived-access"
      ),
    /assignmentId does not match/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatus(
        {
          assignmentId: "assignment-1",
          status: "open",
          url: "https://gitlab.example.test/mr?ticket=short-lived-access"
        },
        "assignment-1",
        "short-lived-access"
      ),
    /must not expose/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatus(
        {
          assignmentId: "assignment-1",
          status: "open",
          url: "https://short-lived-access.attacker.test/mr"
        },
        "assignment-1",
        "short-lived-access"
      ),
    /must not expose/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatus(
        {
          assignmentId: "assignment-1",
          status: "unknown"
        },
        "assignment-1",
        "short-lived-access"
      ),
    /status is invalid/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestStatus(
        {
          assignmentId: "assignment-1",
          status: "open",
          wireOnlyField: true
        },
        "assignment-1",
        "short-lived-access"
      ),
    /unsupported fields/u
  );
});

test("remote merge-request ensure validates the public idempotency envelope", () => {
  const result = normalizeDesktopRemoteMergeRequestEnsureResult(
    {
      projection: {
        assignmentId: "assignment-1",
        auditRecordId: "audit-record-1",
        mergeRequestId: "42",
        sourceBranch: "sandbox/intern/assignment-1",
        sourceRevision: "b".repeat(40),
        status: "open",
        targetBranch: "main",
        title: "Assignment MR",
        updatedAt: "2026-07-11T00:00:00.000Z",
        url: "https://gitlab.example.test/group/project/-/merge_requests/42"
      },
      receipt: effectReceipt()
    },
    "assignment-1",
    "short-lived-access",
    "effect-1"
  );
  assert.equal(result.mergeRequestId, "42");
  assert.equal(result.auditRecordId, "audit-record-1");

  assert.throws(
    () =>
      normalizeDesktopRemoteMergeRequestEnsureResult(
        {
          projection: {
            assignmentId: "assignment-1",
            status: "unavailable"
          },
          receipt: effectReceipt("other-effect")
        },
        "assignment-1",
        "short-lived-access",
        "effect-1"
      ),
    /receipt does not match/u
  );
});
