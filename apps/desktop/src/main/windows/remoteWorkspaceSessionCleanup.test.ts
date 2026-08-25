import assert from "node:assert/strict";
import test from "node:test";
import { clearRemoteWorkspaceSessionStorage } from "./remoteWorkspaceSessionCleanup.ts";

test("remote workspace session cleanup attempts every volatile storage surface", async () => {
  const calls: string[] = [];
  await clearRemoteWorkspaceSessionStorage({
    async clearAuthCache() {
      calls.push("auth");
    },
    async clearCache() {
      calls.push("cache");
    },
    async clearCodeCaches() {
      calls.push("code");
    },
    async clearData() {
      calls.push("data");
    },
    async clearStorageData() {
      calls.push("storage");
    },
    async closeAllConnections() {
      calls.push("connections");
    }
  });
  assert.equal(calls[0], "connections");
  assert.deepEqual(calls.slice(1).sort(), [
    "auth",
    "cache",
    "code",
    "data",
    "storage"
  ]);
});

test("remote workspace session cleanup aggregates failures after every attempt", async () => {
  const calls: string[] = [];
  await assert.rejects(
    clearRemoteWorkspaceSessionStorage({
      async clearAuthCache() {
        calls.push("auth");
      },
      async clearCache() {
        calls.push("cache");
        throw new Error("cache failed");
      },
      async clearCodeCaches() {
        calls.push("code");
      },
      clearData() {
        calls.push("data");
        throw new Error("data failed synchronously");
      },
      async clearStorageData() {
        calls.push("storage");
      },
      async closeAllConnections() {
        calls.push("connections");
        throw new Error("connections failed");
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 3);
      return true;
    }
  );
  assert.equal(calls[0], "connections");
  assert.deepEqual(calls.slice(1).sort(), [
    "auth",
    "cache",
    "code",
    "data",
    "storage"
  ]);
});

test("remote workspace cleanup waits for connection shutdown before clearing", async () => {
  const calls: string[] = [];
  let releaseConnections!: () => void;
  const connectionsClosed = new Promise<void>((resolve) => {
    releaseConnections = resolve;
  });
  const cleanup = clearRemoteWorkspaceSessionStorage({
    async clearAuthCache() {
      calls.push("auth");
    },
    async clearCache() {
      calls.push("cache");
    },
    async clearCodeCaches() {
      calls.push("code");
    },
    async clearData() {
      calls.push("data");
    },
    async clearStorageData() {
      calls.push("storage");
    },
    async closeAllConnections() {
      calls.push("connections:start");
      await connectionsClosed;
      calls.push("connections:end");
    }
  });

  await Promise.resolve();
  assert.deepEqual(calls, ["connections:start"]);
  releaseConnections();
  await cleanup;
  assert.deepEqual(calls.slice(0, 2), ["connections:start", "connections:end"]);
  assert.equal(calls.length, 7);
});
