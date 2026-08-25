import assert from "node:assert/strict";
import test from "node:test";

import { assignmentClientCapabilities } from "@tutti-os/sandbox-assignment-contracts";

import {
  encodeRemoteDesktopCapabilitiesArgument,
  parseRemoteDesktopCapabilitiesArgument,
  remoteDesktopCapabilities
} from "./runtime.ts";

test("uses the portable assignment client capability projection", () => {
  assert.equal(remoteDesktopCapabilities, assignmentClientCapabilities);
});

test("round-trips the shared remote capability projection", () => {
  const argument = encodeRemoteDesktopCapabilitiesArgument(
    remoteDesktopCapabilities
  );

  assert.deepEqual(parseRemoteDesktopCapabilitiesArgument([argument]), [
    ...assignmentClientCapabilities
  ]);
});
