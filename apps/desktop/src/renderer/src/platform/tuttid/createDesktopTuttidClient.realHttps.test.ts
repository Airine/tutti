import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  fixtureCertificate,
  fixturePrivateKey
} from "../../../../../test/fixtures/enterpriseRemoteNetworkFixture.ts";

const execFileAsync = promisify(execFile);
const unauthorizedBodyCanary = "enterprise-runtime-private-canary";

test("desktop Remote REST composes retry and runtime invalidation over real trusted HTTPS", async (t) => {
  const requests: Array<{
    authorization: string | undefined;
    method: string | undefined;
    time: number;
    url: string | undefined;
  }> = [];
  let responseMode: "retry-success" | "unauthorized" = "retry-success";
  const server = createServer(
    { cert: fixtureCertificate, key: fixturePrivateKey },
    (request, response) => {
      handleRequest(request, response, requests, responseMode);
    }
  );
  await listen(server);
  let serverStopPromise: Promise<void> | null = null;
  const stopServer = () => {
    serverStopPromise ??= (async () => {
      server.closeAllConnections();
      await closeServer(server);
    })();
    return serverStopPromise;
  };
  t.after(stopServer);

  const address = server.address() as AddressInfo;
  const fixtureDirectory = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-rest-")
  );
  const certificatePath = join(fixtureDirectory, "ca.pem");
  await writeFile(certificatePath, fixtureCertificate, { mode: 0o600 });
  t.after(() => rm(fixtureDirectory, { force: true, recursive: true }));

  const apiBaseUrl =
    `https://127.0.0.1:${String(address.port)}` + "/assignments/assignment-1/";
  const probePath = fileURLToPath(
    new URL(
      "../../../../../test/fixtures/enterpriseRemoteRestClientProbe.ts",
      import.meta.url
    )
  );
  const desktopDirectory = fileURLToPath(
    new URL("../../../../../", import.meta.url)
  );
  const runProbe = (
    mode: "assignment-drift" | "runtime-unauthorized" | "success" = "success"
  ) =>
    execFileAsync(
      process.execPath,
      ["--experimental-strip-types", probePath, apiBaseUrl, mode],
      {
        cwd: desktopDirectory,
        encoding: "utf8" as const,
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: certificatePath
        },
        maxBuffer: 64 * 1024,
        timeout: 10_000
      }
    );
  const { stderr, stdout } = await runProbe();

  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {
    configCalls: 2,
    result: {
      hasMore: false,
      sessions: [],
      workspaceId: "assignment-1"
    }
  });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.authorization, undefined);
    assert.equal(request.method, "GET");
    const url = new URL(request.url ?? "", apiBaseUrl);
    assert.equal(
      url.pathname,
      "/assignments/assignment-1/v1/workspaces/assignment-1/agent-session-sections/page"
    );
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      agentTargetId: "codex-target",
      limit: "1",
      sectionKey: "project"
    });
  }
  assert.ok(
    requests[1]!.time - requests[0]!.time >= 90,
    "the real retry must observe the production minimum backoff"
  );

  requests.length = 0;
  const driftProbe = await runProbe("assignment-drift");
  assert.equal(driftProbe.stderr, "");
  assert.deepEqual(JSON.parse(driftProbe.stdout), {
    configCalls: 2,
    errorMessage: "Workspace agent session section page request failed."
  });
  assert.equal(
    requests.length,
    1,
    "assignment drift must stop before a second HTTPS request"
  );

  requests.length = 0;
  responseMode = "unauthorized";
  const unauthorizedProbe = await runProbe("runtime-unauthorized");
  assert.equal(unauthorizedProbe.stderr, "");
  assert.equal(
    unauthorizedProbe.stdout.includes(unauthorizedBodyCanary),
    false
  );
  assert.deepEqual(JSON.parse(unauthorizedProbe.stdout), {
    authorizationSnapshot: {
      active: false,
      epoch: 1,
      reason: "authorization_invalidated"
    },
    cleanupCalls: 1,
    errorName: "DesktopRemoteAuthorizationError",
    futureRuntimeCallsDenied: true,
    issuedTicketCleared: true
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.authorization, undefined);
  assert.equal(requests[0]?.method, "GET");

  await stopServer();
});

function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  requests: Array<{
    authorization: string | undefined;
    method: string | undefined;
    time: number;
    url: string | undefined;
  }>,
  responseMode: "retry-success" | "unauthorized"
): void {
  requests.push({
    authorization: request.headers.authorization,
    method: request.method,
    time: performance.now(),
    url: request.url
  });
  if (responseMode === "unauthorized") {
    respond(
      response,
      401,
      JSON.stringify({
        error: {
          code: "unauthorized",
          developerMessage: unauthorizedBodyCanary,
          reason: "authorization_expired"
        }
      }),
      { "content-type": "application/json; charset=utf-8" }
    );
    return;
  }
  if (requests.length === 1) {
    respond(response, 503, "retry", {
      "content-type": "text/plain; charset=utf-8",
      "retry-after": "0"
    });
    return;
  }
  if (requests.length === 2) {
    respond(
      response,
      200,
      JSON.stringify({
        hasMore: false,
        sessions: [],
        workspaceId: "assignment-1"
      }),
      { "content-type": "application/json; charset=utf-8" }
    );
    return;
  }
  respond(response, 500, "unexpected extra request");
}

function respond(
  response: ServerResponse,
  statusCode: number,
  body: string,
  headers: Record<string, string> = {}
): void {
  response.writeHead(statusCode, {
    "content-length": Buffer.byteLength(body),
    ...headers
  });
  response.end(body);
}

function listen(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
