import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeDesktopRemotePreviewPath,
  normalizeDesktopRemotePreviewUrlRequest,
  validateDesktopRemotePreviewUrl
} from "./desktopRemotePreview.ts";

test("remote preview request normalizes a relative URL path", () => {
  assert.deepEqual(
    normalizeDesktopRemotePreviewUrlRequest(
      {
        assignmentId: " assignment-1 ",
        path: "docs//./hello world/",
        port: 3_000
      },
      "assignment-1"
    ),
    {
      assignmentId: "assignment-1",
      path: "docs/hello%20world/",
      port: 3_000
    }
  );
  assert.equal(normalizeDesktopRemotePreviewPath(""), "");
});

test("remote preview request rejects foreign assignments and invalid ports", () => {
  for (const input of [
    { assignmentId: "assignment-2", path: "", port: 3_000 },
    { assignmentId: "assignment-1", path: "", port: 0 },
    { assignmentId: "assignment-1", path: "", port: 65_536 },
    { assignmentId: "assignment-1", path: "", port: 3_000.5 },
    {
      assignmentId: "assignment-1",
      path: "",
      port: 3_000,
      wsTicketUrl: "https://attacker.example.test"
    }
  ]) {
    assert.throws(() =>
      normalizeDesktopRemotePreviewUrlRequest(
        input as Parameters<typeof normalizeDesktopRemotePreviewUrlRequest>[0],
        "assignment-1"
      )
    );
  }
});

test("remote preview path rejects traversal and absolute URL forms", () => {
  for (const path of [
    "../admin",
    "assets/%2e%2e/admin",
    "assets/%252e%252e/admin",
    "assets/%25252e%25252e/admin",
    "assets/%252fadmin",
    "https://attacker.example.test/",
    "  https://attacker.example.test/  ",
    "//attacker.example.test/",
    "  //attacker.example.test/  ",
    "/absolute",
    "assets\\secret",
    "assets/%2Fsecret",
    "assets?token=secret",
    "assets#fragment",
    "assets/%00secret",
    "%"
  ]) {
    assert.throws(
      () => normalizeDesktopRemotePreviewPath(path),
      (error: unknown) => error instanceof Error,
      path
    );
  }
});

test("remote preview result stays below the configured HTTPS prefix", () => {
  assert.equal(
    validateDesktopRemotePreviewUrl(
      "https://preview.example.test/assignment-1/port/3000/docs/?ticket=short",
      "https://preview.example.test/assignment-1/",
      "main/access token"
    ),
    "https://preview.example.test/assignment-1/port/3000/docs/?ticket=short"
  );
  for (const url of [
    "http://preview.example.test/assignment-1/port/3000/",
    "https://attacker.example.test/assignment-1/port/3000/",
    "https://preview.example.test/assignment-2/port/3000/",
    "https://preview.example.test/assignment-1-escape/port/3000/",
    "https://preview.example.test/assignment-1/%2e%2e/assignment-2/",
    "https://preview.example.test/assignment-1/%252e%252e/assignment-2/",
    "https://preview.example.test/assignment-1/%252fadmin/",
    "https://user:password@preview.example.test/assignment-1/port/3000/",
    "https://preview.example.test/assignment-1/port/3000/#secret",
    "https://preview.example.test/assignment-1/port/3000/?ticket=main%2Faccess%20token",
    "https://preview.example.test/assignment-1/port/3000/?ticket=main%252Faccess%2520token"
  ]) {
    assert.throws(
      () =>
        validateDesktopRemotePreviewUrl(
          url,
          "https://preview.example.test/assignment-1/",
          "main/access token"
        ),
      (error: unknown) => error instanceof Error,
      url
    );
  }
});
