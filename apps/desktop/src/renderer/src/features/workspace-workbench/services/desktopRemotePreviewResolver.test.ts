import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopRemotePreviewResolver } from "./desktopRemotePreviewResolver.ts";

test("desktop remote preview resolver forwards only assignment preview intent", async () => {
  const calls: unknown[] = [];
  const resolver = createDesktopRemotePreviewResolver({
    assignmentId: "assignment-1",
    remoteCapabilities: ["preview"],
    runtimeApi: {
      async openRemotePreview(input) {
        calls.push(input);
      }
    },
    runtimeMode: "remote"
  });

  await resolver.open({ path: "docs/", port: 3_000 });
  assert.deepEqual(calls, [
    { assignmentId: "assignment-1", path: "docs/", port: 3_000 }
  ]);
});

test("desktop remote preview resolver denies Local and ungranted access", async () => {
  let calls = 0;
  for (const input of [
    { remoteCapabilities: ["preview"] as const, runtimeMode: "local" as const },
    { remoteCapabilities: [] as const, runtimeMode: "remote" as const }
  ]) {
    const resolver = createDesktopRemotePreviewResolver({
      assignmentId: "assignment-1",
      ...input,
      runtimeApi: {
        async openRemotePreview() {
          calls += 1;
        }
      }
    });
    await assert.rejects(
      resolver.open({ port: 3_000 }),
      (error: unknown) =>
        error instanceof DOMException && error.name === "NotAllowedError"
    );
  }

  const resolverWithoutBridge = createDesktopRemotePreviewResolver({
    assignmentId: "assignment-1",
    remoteCapabilities: ["preview"],
    runtimeApi: {},
    runtimeMode: "remote"
  });
  await assert.rejects(resolverWithoutBridge.open({ port: 3_000 }));
  assert.equal(calls, 0);
});
