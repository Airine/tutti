import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeAssignmentEffectReceipt,
  decodeAssignmentMergeRequestEnsureResult,
  decodeAssignmentWebSocketTicketResult,
  decodeOutputPromotionResult,
  isAssignmentEffectReceipt,
  isAssignmentMergeRequestEnsureResult,
  isAssignmentWebSocketTicketResult,
  isOutputPromotionResult
} from "./index.ts";

const issuedAt = "2026-07-16T00:00:00.000Z";
const completedAt = "2026-07-16T00:00:01.000Z";
const updatedAt = "2026-07-16T00:01:00.000Z";

function receipt(
  operation:
    | "websocket-ticket"
    | "merge-request-ensure"
    | "output-promotion-request"
    | "output-promotion-decision",
  overrides: Record<string, unknown> = {}
) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    completedAt,
    idempotencyKey: "idempotency-1",
    operation,
    outcome: "applied",
    requestFingerprint: `sha256:${"f".repeat(64)}`,
    ...overrides
  };
}

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    channel: "events",
    expiresAt: "2026-07-16T00:00:30.000Z",
    issuedAt,
    outcome: "issued",
    policyVersion: 3,
    ticketId: "ticket-1",
    url: "wss://gateway.example.test/ws/events?ticket=one-shot",
    ...overrides
  };
}

function mergeRequestProjection(overrides: Record<string, unknown> = {}) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    mergeRequestId: "42",
    sourceBranch: "sandbox/user/assignment-1",
    sourceRevision: "b".repeat(40),
    status: "open",
    targetBranch: "main",
    title: "Sandbox assignment 1",
    updatedAt,
    url: "https://gitlab.example.test/project/-/merge_requests/42",
    ...overrides
  };
}

function promotion(overrides: Record<string, unknown> = {}) {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    contentSha256: `sha256:${"a".repeat(64)}`,
    id: "promotion-1",
    outputPath: "/workspace/outputs/assignment-1/result.json",
    requestedAt: issuedAt,
    requestedBySubject: "subject-1",
    status: "requested",
    updatedAt,
    version: 1,
    ...overrides
  };
}

test("decodes reusable idempotency receipts and bound effect results", () => {
  const decodedReceipt = decodeAssignmentEffectReceipt(
    receipt("websocket-ticket")
  );
  const ticketResult = decodeAssignmentWebSocketTicketResult({
    receipt: receipt("websocket-ticket"),
    ticket: ticket()
  });
  const mergeRequestResult = decodeAssignmentMergeRequestEnsureResult({
    projection: mergeRequestProjection(),
    receipt: receipt("merge-request-ensure")
  });
  const promotionResult = decodeOutputPromotionResult({
    promotion: promotion(),
    receipt: receipt("output-promotion-request")
  });

  assert.equal(decodedReceipt.outcome, "applied");
  assert.equal(ticketResult.ticket.ticketId, "ticket-1");
  assert.equal(mergeRequestResult.projection.mergeRequestId, "42");
  assert.equal(promotionResult.promotion.id, "promotion-1");
  assert.equal(isAssignmentEffectReceipt(decodedReceipt), true);
  assert.equal(isAssignmentWebSocketTicketResult(ticketResult), true);
  assert.equal(isAssignmentMergeRequestEnsureResult(mergeRequestResult), true);
  assert.equal(isOutputPromotionResult(promotionResult), true);
});

test("accepts exact replay receipts without creating a second effect", () => {
  const result = decodeAssignmentWebSocketTicketResult({
    receipt: receipt("websocket-ticket", { outcome: "replayed" }),
    ticket: ticket({ outcome: "replayed" })
  });
  assert.equal(result.receipt.outcome, "replayed");
  assert.equal(result.ticket.outcome, "replayed");
});

test("rejects malformed receipts and cross-effect identity mismatches", () => {
  const invalid = [
    {
      decode: decodeAssignmentEffectReceipt,
      value: receipt("websocket-ticket", { requestFingerprint: "f".repeat(64) })
    },
    {
      decode: decodeAssignmentWebSocketTicketResult,
      value: {
        receipt: receipt("merge-request-ensure"),
        ticket: ticket()
      }
    },
    {
      decode: decodeAssignmentWebSocketTicketResult,
      value: {
        receipt: receipt("websocket-ticket", { outcome: "replayed" }),
        ticket: ticket()
      }
    },
    {
      decode: decodeAssignmentWebSocketTicketResult,
      value: {
        receipt: receipt("websocket-ticket", {
          auditRecordId: "audit-record-2"
        }),
        ticket: ticket()
      }
    },
    {
      decode: decodeAssignmentMergeRequestEnsureResult,
      value: {
        projection: mergeRequestProjection({ assignmentId: "assignment-2" }),
        receipt: receipt("merge-request-ensure")
      }
    },
    {
      decode: decodeOutputPromotionResult,
      value: {
        promotion: promotion(),
        receipt: receipt("websocket-ticket")
      }
    },
    {
      decode: decodeOutputPromotionResult,
      value: {
        promotion: promotion({ auditRecordId: "audit-record-2" }),
        receipt: receipt("output-promotion-request")
      }
    }
  ];
  for (const input of invalid) {
    assert.throws(
      () => input.decode(input.value),
      /sha256|effect|receipt|promotion operation/u
    );
  }
});
