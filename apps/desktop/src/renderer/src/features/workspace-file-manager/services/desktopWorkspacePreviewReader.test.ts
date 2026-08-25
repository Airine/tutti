import assert from "node:assert/strict";
import test from "node:test";
import { readDesktopWorkspacePreview } from "./desktopWorkspacePreviewReader.ts";

test("desktop workspace preview uses host access only in local mode", async () => {
  const calls: string[] = [];
  const bytes = await readDesktopWorkspacePreview({
    hostFilesApi: {
      async readPreviewFile(workspaceId, path) {
        calls.push(`host:${workspaceId}:${path}`);
        return new TextEncoder().encode("local");
      }
    },
    path: "/workspace/file.txt",
    runtimeApi: {
      getBackendConfig: async () => ({
        accessToken: "local-token",
        baseUrl: "http://127.0.0.1:4000",
        mode: "local"
      })
    },
    tuttidClient: {
      async readWorkspaceFilePreview() {
        throw new Error("local mode must not use the remote preview API");
      }
    },
    workspaceId: "workspace-1"
  });

  assert.equal(new TextDecoder().decode(bytes), "local");
  assert.deepEqual(calls, ["host:workspace-1:/workspace/file.txt"]);
});

test("desktop workspace preview uses assignment API in remote mode", async () => {
  const calls: string[] = [];
  const bytes = await readDesktopWorkspacePreview({
    hostFilesApi: {
      async readPreviewFile() {
        throw new Error("remote mode must not use host preview IPC");
      }
    },
    path: "/workspace/file.txt",
    runtimeApi: {
      getBackendConfig: async () => ({
        apiBaseUrl: "https://gateway.example.test/api/",
        assignmentId: "assignment-1",
        capabilities: ["files"],
        minimumClientVersion: "1.0.0",
        mode: "remote",
        previewBaseUrl: "https://preview.example.test/",
        schemaVersion: 1,
        watermarkText: "Intern - assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      })
    },
    tuttidClient: {
      async readWorkspaceFilePreview(workspaceId, path) {
        calls.push(`daemon:${workspaceId}:${path}`);
        return {
          bytesBase64: "cmVtb3Rl",
          name: "file.txt",
          path,
          root: "/workspace",
          sizeBytes: 6,
          workspaceId
        };
      }
    },
    workspaceId: "assignment-1"
  });

  assert.equal(new TextDecoder().decode(bytes), "remote");
  assert.deepEqual(calls, ["daemon:assignment-1:/workspace/file.txt"]);
});

test("desktop workspace preview rejects missing capability and assignment mismatch", async () => {
  let reads = 0;
  const createInput = (capabilities: Array<"files">, workspaceId: string) => ({
    hostFilesApi: {
      async readPreviewFile() {
        throw new Error("remote mode must not read local files");
      }
    },
    path: "/workspace/file.txt",
    runtimeApi: {
      getBackendConfig: async () => ({
        apiBaseUrl: "https://gateway.example.test/api/",
        assignmentId: "assignment-1",
        capabilities,
        minimumClientVersion: "1.0.0",
        mode: "remote" as const,
        previewBaseUrl: "https://preview.example.test/",
        schemaVersion: 1 as const,
        watermarkText: "Intern - assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      })
    },
    tuttidClient: {
      async readWorkspaceFilePreview() {
        reads += 1;
        throw new Error("must not reach the Gateway");
      }
    },
    workspaceId
  });

  for (const input of [
    createInput([], "assignment-1"),
    createInput(["files"], "assignment-2")
  ]) {
    await assert.rejects(
      readDesktopWorkspacePreview(input),
      (error: unknown) =>
        error instanceof DOMException && error.name === "NotAllowedError"
    );
  }
  assert.equal(reads, 0);
});
