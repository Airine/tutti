import assert from "node:assert/strict";
import test from "node:test";

import {
  assignmentAuditCategories,
  assignmentMergeRequestStatuses,
  assignmentWebSocketChannels,
  decodeAssignmentAuditMetadataPage,
  decodeAssignmentAuditMetadataQuery,
  decodeAssignmentMergeRequestEnsureRequest,
  decodeAssignmentMergeRequestProjection,
  decodeAssignmentWebSocketTicket,
  decodeAssignmentWebSocketTicketRequest,
  decodeOutputPromotionDecisionRequest,
  decodeOutputPromotionProjection,
  decodeOutputPromotionRequest,
  isAssignmentAuditMetadataPage,
  isAssignmentMergeRequestProjection,
  isAssignmentWebSocketTicket,
  isOutputPromotionProjection,
  outputPromotionStatuses
} from "./index.ts";

const issuedAt = "2026-07-16T00:00:00.000Z";
const expiresAt = "2026-07-16T00:00:30.000Z";
const updatedAt = "2026-07-16T00:01:00.000Z";
const contentSha256 = `sha256:${"a".repeat(64)}`;

function correlationInput() {
  return { callerRequestId: "caller-request-1", correlationId: "trace-1" };
}

function auditCorrelation(overrides: Record<string, unknown> = {}) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    correlationId: "trace-1",
    occurredAt: updatedAt,
    oidcSubject: "subject-1",
    ...overrides
  };
}

function terminalTicketRequest() {
  return {
    afterSeq: 7,
    assignmentId: "assignment-1",
    channel: "terminal",
    correlation: correlationInput(),
    idempotencyKey: "ticket-request-1",
    sessionId: "terminal-1"
  };
}

function terminalTicket() {
  return {
    afterSeq: 7,
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-ticket-1",
    channel: "terminal",
    expiresAt,
    issuedAt,
    outcome: "issued",
    policyVersion: 3,
    sessionId: "terminal-1",
    ticketId: "ticket-1",
    url: "wss://gateway.example.test/ws/terminal?ticket=one-shot"
  };
}

function mergeRequestProjection() {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-mr-1",
    mergeRequestId: "42",
    sourceBranch: "sandbox/user/assignment-1",
    sourceRevision: "b".repeat(40),
    status: "open",
    targetBranch: "main",
    title: "Sandbox assignment 1",
    updatedAt,
    url: "https://gitlab.example.test/project/-/merge_requests/42"
  };
}

function promotionProjection(
  status:
    | "requested"
    | "approved"
    | "rejected"
    | "promoting"
    | "promoted"
    | "failed"
) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-promotion-1",
    contentSha256,
    id: "promotion-1",
    outputPath: "/workspace/outputs/assignment-1/result.json",
    requestedAt: issuedAt,
    requestedBySubject: "subject-1",
    status,
    updatedAt,
    version: 2,
    ...(["approved", "promoting", "promoted", "failed"].includes(status)
      ? {
          decidedBySubject: "manager-1",
          targetDatasetVersion: "dataset-version-2"
        }
      : {}),
    ...(status === "rejected" ? { decidedBySubject: "manager-1" } : {}),
    ...(status === "failed" ? { failureCode: "promotion_copy_failed" } : {})
  };
}

test("defines the closed single-person V1 control-plane enums", () => {
  assert.deepEqual(assignmentWebSocketChannels, ["events", "terminal"]);
  assert.deepEqual(assignmentMergeRequestStatuses, [
    "unavailable",
    "open",
    "closed",
    "merged"
  ]);
  assert.equal(assignmentAuditCategories.includes("llm"), true);
  assert.deepEqual(outputPromotionStatuses, [
    "requested",
    "approved",
    "rejected",
    "promoting",
    "promoted",
    "failed"
  ]);
});

test("decodes assignment-scoped one-shot WebSocket ticket contracts", () => {
  const request = decodeAssignmentWebSocketTicketRequest(
    terminalTicketRequest()
  );
  const ticket = decodeAssignmentWebSocketTicket(terminalTicket());
  const eventRequest = decodeAssignmentWebSocketTicketRequest({
    assignmentId: "assignment-1",
    channel: "events",
    correlation: correlationInput(),
    idempotencyKey: "event-ticket-request-1"
  });

  assert.equal(request.sessionId, "terminal-1");
  assert.equal(ticket.url.startsWith("wss://"), true);
  assert.equal(eventRequest.channel, "events");
  assert.equal(isAssignmentWebSocketTicket(ticket), true);
});

test("rejects unsafe, long-lived, or cross-channel WebSocket tickets", () => {
  const invalid = [
    { ...terminalTicketRequest(), channel: "events" },
    { ...terminalTicketRequest(), sessionId: undefined },
    { ...terminalTicketRequest(), afterSeq: -1 },
    { ...terminalTicket(), url: "https://gateway.example.test/ws" },
    { ...terminalTicket(), url: "wss://user@gateway.example.test/ws" },
    { ...terminalTicket(), expiresAt: "2026-07-16T00:01:01.000Z" },
    { ...terminalTicket(), expiresAt: issuedAt },
    { ...terminalTicket(), extra: true }
  ];
  for (const value of invalid) {
    assert.throws(
      () =>
        Object.hasOwn(value, "idempotencyKey")
          ? decodeAssignmentWebSocketTicketRequest(value)
          : decodeAssignmentWebSocketTicket(value),
      /ticket|terminal|WebSocket|positive|unsupported|milliseconds/u
    );
  }
});

test("keeps merge-request intent policy-derived and projections complete", () => {
  const request = decodeAssignmentMergeRequestEnsureRequest({
    assignmentId: "assignment-1",
    correlation: correlationInput(),
    idempotencyKey: "mr-ensure-1"
  });
  const projection = decodeAssignmentMergeRequestProjection(
    mergeRequestProjection()
  );
  const unavailable = decodeAssignmentMergeRequestProjection({
    assignmentId: "assignment-1",
    status: "unavailable"
  });

  assert.deepEqual(Object.keys(request).sort(), [
    "assignmentId",
    "correlation",
    "idempotencyKey"
  ]);
  assert.equal(projection.sourceBranch, "sandbox/user/assignment-1");
  assert.equal(unavailable.status, "unavailable");
  assert.equal(isAssignmentMergeRequestProjection(projection), true);

  for (const value of [
    { ...mergeRequestProjection(), sourceBranch: undefined },
    { ...mergeRequestProjection(), sourceRevision: "not-a-git-object" },
    { ...mergeRequestProjection(), url: "http://gitlab.example.test/mr/42" },
    { assignmentId: "assignment-1", status: "unavailable", title: "leak" },
    {
      assignmentId: "assignment-1",
      correlation: correlationInput(),
      idempotencyKey: "mr-ensure-1",
      targetBranch: "main"
    }
  ]) {
    assert.throws(
      () =>
        Object.hasOwn(value, "correlation")
          ? decodeAssignmentMergeRequestEnsureRequest(value)
          : decodeAssignmentMergeRequestProjection(value),
      /GitLab|Git object|https|unsupported|string/u
    );
  }
});

test("decodes output promotion request, decision, and state projections", () => {
  const request = decodeOutputPromotionRequest({
    assignmentId: "assignment-1",
    contentSha256,
    correlation: correlationInput(),
    expectedAssignmentVersion: 7,
    idempotencyKey: "promotion-request-1",
    outputPath: "/workspace/outputs/assignment-1/result.json"
  });
  const decision = decodeOutputPromotionDecisionRequest({
    assignmentId: "assignment-1",
    correlation: correlationInput(),
    decision: "approve",
    expectedVersion: 1,
    idempotencyKey: "promotion-decision-1",
    promotionId: "promotion-1"
  });

  assert.equal(request.expectedAssignmentVersion, 7);
  assert.equal(decision.decision, "approve");
  for (const status of outputPromotionStatuses) {
    const projection = decodeOutputPromotionProjection(
      promotionProjection(status)
    );
    assert.equal(projection.status, status);
    assert.equal(isOutputPromotionProjection(projection), true);
  }
});

test("rejects promotion path escape and state-field contradictions", () => {
  const request = {
    assignmentId: "assignment-1",
    contentSha256,
    correlation: correlationInput(),
    expectedAssignmentVersion: 7,
    idempotencyKey: "promotion-request-1",
    outputPath: "/workspace/outputs/assignment-1/result.json"
  };
  for (const value of [
    { ...request, outputPath: "/workspace/source.txt" },
    { ...request, outputPath: "/workspace/outputs/../source.txt" },
    { ...request, contentSha256: "a".repeat(64) },
    { ...promotionProjection("requested"), decidedBySubject: "manager-1" },
    { ...promotionProjection("approved"), targetDatasetVersion: undefined },
    { ...promotionProjection("rejected"), failureCode: "unexpected" },
    { ...promotionProjection("failed"), failureCode: undefined }
  ]) {
    assert.throws(
      () =>
        Object.hasOwn(value, "expectedAssignmentVersion")
          ? decodeOutputPromotionRequest(value)
          : decodeOutputPromotionProjection(value),
      /outputs|sha256|inconsistent|string/u
    );
  }
});

test("decodes metadata-only audit queries and ordered pages", () => {
  const query = decodeAssignmentAuditMetadataQuery({
    assignmentId: "assignment-1",
    categories: ["lifecycle", "llm"],
    limit: 100
  });
  const page = decodeAssignmentAuditMetadataPage({
    assignmentId: "assignment-1",
    nextCursor: "opaque-cursor-2",
    records: [
      {
        action: "start",
        category: "lifecycle",
        correlation: auditCorrelation({ occurredAt: issuedAt }),
        outcome: "succeeded"
      },
      {
        action: "responses.create",
        category: "llm",
        correlation: auditCorrelation({
          auditRecordId: "audit-record-2",
          newApiRequestId: "new-api-request-1"
        }),
        outcome: "succeeded"
      }
    ]
  });

  assert.deepEqual(query.categories, ["lifecycle", "llm"]);
  assert.equal(
    page.records[1]?.correlation.newApiRequestId,
    "new-api-request-1"
  );
  assert.equal(isAssignmentAuditMetadataPage(page), true);
  assert.equal(JSON.stringify(page).includes("prompt"), false);
});

test("rejects audit filter abuse, foreign records, duplicates, and reordering", () => {
  const record = {
    action: "start",
    category: "lifecycle",
    correlation: auditCorrelation(),
    outcome: "succeeded"
  };
  const invalidQueries = [
    { assignmentId: "assignment-1", categories: [], limit: 1 },
    {
      assignmentId: "assignment-1",
      categories: ["llm", "llm"],
      limit: 1
    },
    { assignmentId: "assignment-1", categories: ["raw-prompt"], limit: 1 },
    { assignmentId: "assignment-1", categories: ["llm"], limit: 257 }
  ];
  for (const value of invalidQueries) {
    assert.throws(
      () => decodeAssignmentAuditMetadataQuery(value),
      /category|duplicate|exceed/u
    );
  }

  for (const records of [
    [
      record,
      {
        ...record,
        correlation: auditCorrelation({
          assignmentId: "assignment-2",
          auditRecordId: "audit-record-2"
        })
      }
    ],
    [record, record],
    [
      record,
      {
        ...record,
        correlation: auditCorrelation({
          auditRecordId: "audit-record-2",
          occurredAt: issuedAt
        })
      }
    ]
  ]) {
    assert.throws(
      () =>
        decodeAssignmentAuditMetadataPage({
          assignmentId: "assignment-1",
          records
        }),
      /foreign|duplicate|ordered/u
    );
  }
});
