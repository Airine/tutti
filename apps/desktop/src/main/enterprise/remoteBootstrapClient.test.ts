import assert from "node:assert/strict";
import test from "node:test";
import { createEnterpriseRemoteBootstrapClient } from "./remoteBootstrapClient.ts";

const gatewayBaseUrl = "https://sandbox.example.test/tutti/gateway";
const assignmentId = "assignment-42";

function validConfig() {
  const apiBaseUrl = `${gatewayBaseUrl}/api/v1/assignments/${assignmentId}`;
  return {
    apiBaseUrl,
    assignmentId,
    capabilities: ["agent", "files", "preview", "terminal"],
    minimumClientVersion: "1.2.3",
    previewBaseUrl: `${gatewayBaseUrl}/preview/${assignmentId}/`,
    schemaVersion: 1,
    watermarkText: `Tutti Enterprise Sandbox · ${assignmentId}`,
    wsTicketUrl: `${apiBaseUrl}/ws-ticket-v1`,
  };
}

test("enterprise remote bootstrap resolves the subject assignment on the pinned Gateway", async () => {
  const requests: Request[] = [];
  const client = createEnterpriseRemoteBootstrapClient({
    gatewayBaseUrl,
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json(validConfig());
    },
  });

  const config = await client.resolve({
    accessToken: "header.payload.signature",
  });
  assert.deepEqual(config, validConfig());
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, `${gatewayBaseUrl}/api/v1/desktop/bootstrap`);
  assert.equal(
    request.headers.get("authorization"),
    "Bearer header.payload.signature",
  );
  assert.equal(request.credentials, "omit");
  assert.equal(request.redirect, "error");
});

test("enterprise remote bootstrap rejects endpoint substitution", async () => {
  const client = createEnterpriseRemoteBootstrapClient({
    gatewayBaseUrl,
    fetch: async () =>
      Response.json({
        ...validConfig(),
        wsTicketUrl: "https://attacker.example/ws-ticket-v1",
      }),
  });

  await assert.rejects(
    client.resolve({ accessToken: "header.payload.signature" }),
    /escaped the trusted Gateway/u,
  );
});

test("enterprise remote bootstrap rejects non-HTTPS product configuration and oversized responses", async () => {
  assert.throws(
    () =>
      createEnterpriseRemoteBootstrapClient({
        gatewayBaseUrl: "http://sandbox.example.test/tutti/gateway",
      }),
    /base URL is invalid/u,
  );

  const client = createEnterpriseRemoteBootstrapClient({
    gatewayBaseUrl,
    fetch: async () =>
      new Response("{}", {
        headers: {
          "Content-Length": String(64 * 1024 + 1),
          "Content-Type": "application/json",
        },
      }),
  });
  await assert.rejects(
    client.resolve({ accessToken: "header.payload.signature" }),
    /response is invalid/u,
  );
});
