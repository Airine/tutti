import assert from "node:assert/strict";
import test from "node:test";
import {
  createWorkspaceRemotePreviewController,
  normalizeWorkspaceRemotePreviewPath,
  parseWorkspaceRemotePreviewPort
} from "./workspaceRemotePreviewController.ts";

test("workspace remote preview controller validates input and resolves through its seam", async () => {
  const requests: Array<{ path?: string; port: number }> = [];
  const controller = createWorkspaceRemotePreviewController({
    resolver: {
      async open(input) {
        requests.push(input);
      }
    }
  });
  controller.connect();
  controller.setPortInput(" 3000 ");
  controller.setPathInput(" /docs/app/ ");
  await controller.resolve();
  assert.deepEqual(requests, [{ path: "docs/app/", port: 3000 }]);
  assert.equal(controller.getSnapshot().status, "ready");
  assert.equal(controller.getSnapshot().opened, true);

  controller.setPortInput("65536");
  await controller.resolve();
  assert.equal(controller.getSnapshot().status, "error");
  assert.equal(requests.length, 1);
});

test("workspace remote preview controller ignores a resolution after disconnect", async () => {
  const resolution = deferred<void>();
  const controller = createWorkspaceRemotePreviewController({
    resolver: { open: () => resolution.promise }
  });
  const disconnect = controller.connect();
  const resolving = controller.resolve();
  disconnect();
  resolution.resolve();
  await resolving;
  assert.deepEqual(controller.getSnapshot(), {
    opened: false,
    pathInput: "",
    portInput: "3000",
    status: "idle"
  });
});

test("workspace remote preview controller preserves input edits while opening", async () => {
  const resolution = deferred<void>();
  const controller = createWorkspaceRemotePreviewController({
    resolver: { open: () => resolution.promise }
  });
  controller.connect();

  const resolving = controller.resolve();
  controller.setPortInput("4000");
  controller.setPathInput("dashboard");
  resolution.resolve();
  await resolving;

  assert.deepEqual(controller.getSnapshot(), {
    opened: true,
    pathInput: "dashboard",
    portInput: "4000",
    status: "ready"
  });
});

test("workspace remote preview input helpers keep relative path intent", () => {
  assert.equal(parseWorkspaceRemotePreviewPort("1"), 1);
  assert.equal(parseWorkspaceRemotePreviewPort("65535"), 65_535);
  for (const value of ["", "0", "65536", "3.5", "3e3", "-1"]) {
    assert.equal(parseWorkspaceRemotePreviewPort(value), null, value);
  }
  assert.equal(
    normalizeWorkspaceRemotePreviewPath("  docs/app/  "),
    "docs/app/"
  );
  assert.equal(normalizeWorkspaceRemotePreviewPath("  "), undefined);
});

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
