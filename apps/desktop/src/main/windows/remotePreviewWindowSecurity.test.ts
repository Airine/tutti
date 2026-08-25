import assert from "node:assert/strict";
import test from "node:test";
import {
  createRemotePreviewWindowResponseHeaders,
  isRemotePreviewMainFrameNavigationAllowed,
  isRemotePreviewUrlBelowBase,
  isRemotePreviewWindowRequestAllowed,
  resolveRemotePreviewWindowPartition,
  resolveRemotePreviewWindowWebPreferences
} from "./remotePreviewWindowSecurity.ts";

const previewBaseUrl = "https://preview.example.test/assignment-1/";
const policy = { previewBaseUrl } as const;

test("remote preview window uses a dedicated ephemeral sandboxed preload", () => {
  const preferences = resolveRemotePreviewWindowWebPreferences({
    assignmentId: "assignment-1",
    preloadPath: "/tmp/remote-preview.cjs",
    watermarkText: "intern@example.test"
  });

  assert.deepEqual(preferences, {
    additionalArguments: ["--tutti-remote-watermark=intern%40example.test"],
    contextIsolation: true,
    devTools: false,
    nodeIntegration: false,
    partition: resolveRemotePreviewWindowPartition("assignment-1"),
    preload: "/tmp/remote-preview.cjs",
    sandbox: true,
    spellcheck: false,
    webviewTag: false
  });
  assert.equal(preferences.partition.startsWith("persist:"), false);
  assert.notEqual(
    resolveRemotePreviewWindowPartition("assignment-1"),
    resolveRemotePreviewWindowPartition("assignment-2")
  );
});

test("remote preview URL containment rejects foreign and ambiguous routes", () => {
  assert.equal(
    isRemotePreviewUrlBelowBase(
      `${previewBaseUrl}port/3000/?ticket=preview-1`,
      previewBaseUrl
    ),
    true
  );
  for (const value of [
    "http://preview.example.test/assignment-1/port/3000/",
    "https://preview.example.test/assignment-10/port/3000/",
    "https://other.example.test/assignment-1/port/3000/",
    "https://preview.example.test/assignment-1/%252e%252e/admin",
    "https://preview.example.test/assignment-1/%2fadmin",
    "file:///etc/passwd"
  ]) {
    assert.equal(
      isRemotePreviewUrlBelowBase(value, previewBaseUrl),
      false,
      value
    );
  }
});

test("remote preview request policy supports an interactive app only below its assignment prefix", () => {
  for (const request of [
    createRequest(
      `${previewBaseUrl}port/3000/?ticket=preview-1`,
      "GET",
      "mainFrame"
    ),
    createRequest(`${previewBaseUrl}port/3000/assets/app.js`, "GET", "script"),
    createRequest(`${previewBaseUrl}port/3000/api/items`, "POST", "xhr"),
    createRequest(`${previewBaseUrl}port/3000/api/items/1`, "DELETE", "xhr"),
    createRequest(`${previewBaseUrl}port/3000/api/items`, "OPTIONS", "xhr"),
    createRequest("data:image/png;base64,AA==", "GET", "image"),
    createRequest(
      "wss://preview.example.test/assignment-1/port/3000/socket",
      "GET",
      "webSocket"
    )
  ]) {
    assert.equal(
      isRemotePreviewWindowRequestAllowed(request, policy),
      true,
      `${request.method} ${request.resourceType} ${request.url}`
    );
  }

  for (const request of [
    createRequest("https://preview.example.test/admin", "GET", "mainFrame"),
    createRequest("https://other.example.test/app.js", "GET", "script"),
    createRequest(`${previewBaseUrl}frame`, "GET", "subFrame"),
    createRequest(`${previewBaseUrl}worker.js`, "GET", "worker"),
    createRequest(`${previewBaseUrl}report`, "POST", "ping"),
    createRequest(`${previewBaseUrl}app.js`, "POST", "script"),
    createRequest("file:///etc/passwd", "GET", "mainFrame"),
    createRequest(
      "wss://preview.example.test/assignment-2/socket",
      "GET",
      "webSocket"
    )
  ]) {
    assert.equal(
      isRemotePreviewWindowRequestAllowed(request, policy),
      false,
      `${request.method} ${request.resourceType} ${request.url}`
    );
  }
  assert.equal(
    isRemotePreviewMainFrameNavigationAllowed(
      `${previewBaseUrl}port/3000/dashboard`,
      policy
    ),
    true
  );
  assert.equal(
    isRemotePreviewMainFrameNavigationAllowed("https://example.com/", policy),
    false
  );
});

test("remote preview main-frame responses disable persistence and ambient capabilities", () => {
  for (const method of ["GET", "POST"]) {
    const headers = createRemotePreviewWindowResponseHeaders(
      {
        method,
        resourceType: "mainFrame",
        statusCode: 200,
        url: `${previewBaseUrl}port/3000/`
      },
      {
        "cache-control": ["public, max-age=3600"],
        "Content-Security-Policy": ["default-src *"],
        Server: ["fixture"]
      },
      policy
    );

    assert.deepEqual(headers?.["Cache-Control"], ["no-store"], method);
    assert.match(
      headers?.["Content-Security-Policy"]?.[0] ?? "",
      /frame-src 'none'/u,
      method
    );
    assert.match(
      headers?.["Content-Security-Policy"]?.[0] ?? "",
      /https:\/\/preview\.example\.test\/assignment-1\//u,
      method
    );
    assert.match(
      headers?.["Permissions-Policy"]?.[0] ?? "",
      /clipboard-read=\(\)/u,
      method
    );
    assert.deepEqual(headers?.["Referrer-Policy"], ["no-referrer"], method);
    assert.deepEqual(headers?.Server, ["fixture"], method);
    assert.equal(headers?.["cache-control"], undefined, method);
  }
});

function createRequest(url: string, method: string, resourceType: string) {
  return { method, resourceType, url };
}
