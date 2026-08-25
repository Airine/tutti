import assert from "node:assert/strict";
import test from "node:test";
import { createDeferredWorkspaceWorkbenchShellRuntimeDispose } from "./deferredWorkspaceWorkbenchShellRuntimeDispose.ts";

test("deferred shell runtime disposal survives StrictMode replay and disposes on the real unmount", () => {
  let disposeCount = 0;
  const scheduledCallbacks: Array<() => void> = [];
  const clearedHandles = new Set<number>();
  const disposal = createDeferredWorkspaceWorkbenchShellRuntimeDispose(
    () => {
      disposeCount += 1;
    },
    {
      clear(handle) {
        clearedHandles.add(Number(handle));
      },
      set(callback) {
        scheduledCallbacks.push(callback);
        return scheduledCallbacks.length;
      }
    }
  );

  // First setup/cleanup plus the immediate setup replay performed by StrictMode.
  disposal.cancel();
  disposal.schedule();
  disposal.cancel();
  runScheduledCallbacks(scheduledCallbacks, clearedHandles);
  assert.equal(disposeCount, 0);

  // The final cleanup has no following setup, so it must release the runtime.
  disposal.schedule();
  runScheduledCallbacks(scheduledCallbacks, clearedHandles);
  assert.equal(disposeCount, 1);
});

function runScheduledCallbacks(
  callbacks: Array<() => void>,
  clearedHandles: ReadonlySet<number>
): void {
  callbacks.forEach((callback, index) => {
    if (!clearedHandles.has(index + 1)) {
      callback();
    }
  });
}
