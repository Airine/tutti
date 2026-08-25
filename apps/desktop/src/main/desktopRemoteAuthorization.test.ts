import assert from "node:assert/strict";
import test from "node:test";
import {
  createDesktopRemoteAuthorizationLease,
  DesktopRemoteAuthorizationError
} from "./desktopRemoteAuthorization.ts";

test("remote authorization invalidation is synchronous and idempotent", () => {
  const lease = createDesktopRemoteAuthorizationLease();
  const events: string[] = [];
  lease.subscribe((reason, epoch) => {
    events.push(`${reason}:${epoch}`);
  });
  const capturedEpoch = lease.snapshot().epoch;

  assert.equal(lease.invalidate("logout"), true);
  assert.deepEqual(events, ["logout:1"]);
  assert.deepEqual(lease.snapshot(), {
    active: false,
    epoch: 1,
    reason: "logout"
  });
  assert.throws(
    () => lease.assertCurrent(capturedEpoch),
    DesktopRemoteAuthorizationError
  );
  assert.equal(lease.invalidate("runtime_stop"), false);
  assert.deepEqual(events, ["logout:1"]);
});

test("remote authorization subscription cannot miss prior invalidation", () => {
  const lease = createDesktopRemoteAuthorizationLease();
  lease.invalidate("assignment_invalidated");
  const events: string[] = [];

  lease.subscribe((reason, epoch) => {
    events.push(`${reason}:${epoch}`);
  });

  assert.deepEqual(events, ["assignment_invalidated:1"]);
});

test("remote authorization notifies every cleanup listener before surfacing errors", () => {
  const lease = createDesktopRemoteAuthorizationLease();
  const events: string[] = [];
  lease.subscribe(() => {
    events.push("first");
    throw new Error("first cleanup failed");
  });
  lease.subscribe(() => {
    events.push("second");
  });

  assert.throws(
    () => lease.invalidate("authorization_invalidated"),
    /authorization cleanup failed/u
  );
  assert.deepEqual(events, ["first", "second"]);
  assert.throws(() => lease.assertCurrent(), DesktopRemoteAuthorizationError);
});
