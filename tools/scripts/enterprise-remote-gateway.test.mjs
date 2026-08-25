import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const simulationRoot = join(workspaceRoot, "tools", "docker-simulations");

test("Remote Gateway exchanges an OIDC token for a scoped renderer session and proxies real tuttid", async () => {
  const [gatewayPort, oidcPort, tuttidPort] = await Promise.all([
    reserveLoopbackPort(),
    reserveLoopbackPort(),
    reserveLoopbackPort()
  ]);
  const gatewayBaseUrl = `http://127.0.0.1:${gatewayPort}`;
  const oidcBaseUrl = `http://127.0.0.1:${oidcPort}`;
  const tuttidBaseUrl = `http://127.0.0.1:${tuttidPort}`;
  const upstreamRequests = [];
  const tuttid = createHttpServer((request, response) => {
    upstreamRequests.push({
      authorization: request.headers.authorization,
      method: request.method,
      url: request.url
    });
    if (
      request.method !== "GET" ||
      request.url !== "/v1/health" ||
      request.headers.authorization !== "Bearer fixture-tuttid-token"
    ) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ service: "tuttid", status: "ok" }));
  });
  await listen(tuttid, tuttidPort);

  const oidc = spawn(
    process.execPath,
    [join(simulationRoot, "oidc", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        CLIENT_ID: "tutti-enterprise-local",
        ISSUER: oidcBaseUrl,
        PORT: String(oidcPort),
        REDIRECT_URIS: "tutti-enterprise://oidc/callback"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        OIDC_ISSUER: oidcBaseUrl,
        OIDC_JWKS_URL: `${oidcBaseUrl}/.well-known/jwks.json`,
        PORT: String(gatewayPort),
        SESSION_COOKIE_SECRET: "test-session-cookie-secret-at-least-32-bytes",
        TUTTID_PROTOCOL: "daemon",
        TUTTID_URL: tuttidBaseUrl
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const output = collectOutput(oidc, gateway);

  try {
    await Promise.all([
      waitForHealthyUrl(
        `${oidcBaseUrl}/.well-known/openid-configuration`,
        oidc
      ),
      waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway)
    ]);
    const accessToken = await issueAccessToken(oidcBaseUrl);
    const assignmentBaseUrl = `${gatewayBaseUrl}/api/v1/assignments/assignment-local-demo`;

    const bootstrapResponse = await fetch(
      `${gatewayBaseUrl}/api/v1/desktop/bootstrap`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    assert.equal(bootstrapResponse.status, 200);
    assert.deepEqual(await bootstrapResponse.json(), {
      apiBaseUrl: assignmentBaseUrl,
      assignmentId: "assignment-local-demo",
      capabilities: [
        "agent",
        "files",
        "git",
        "merge-request",
        "preview",
        "terminal"
      ],
      minimumClientVersion: "0.0.0",
      previewBaseUrl: `${gatewayBaseUrl}/preview/assignment-local-demo/`,
      schemaVersion: 1,
      watermarkText: "Tutti Enterprise Sandbox · assignment-local-demo",
      wsTicketUrl: `${assignmentBaseUrl}/ws-ticket-v1`
    });

    const mergeRequestStatus = await fetch(
      `${assignmentBaseUrl}/merge-request/status`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    assert.equal(mergeRequestStatus.status, 200);
    assert.deepEqual(await mergeRequestStatus.json(), {
      assignmentId: "assignment-local-demo",
      status: "unavailable"
    });

    const diagnosticReport = {
      accountPresent: true,
      adapterInstalled: true,
      adapterRequiredVersion: "1.0.0",
      adapterTarget: "runner",
      adapterVersion: "1.0.0",
      apiEndpoint: "https://api.singularity-x.ai:9443",
      authenticated: true,
      availabilityStatus: "unavailable",
      cliInstalled: true,
      cliPath: "/usr/local/bin/codex",
      cliVersion: "1.0.0",
      clientTimestamp: 1,
      consentGiven: true,
      networkApiStatus: "reachable",
      networkProxyConfigured: false,
      networkProxyReachable: null,
      networkRegistryReachable: true,
      provider: "codex",
      proxyUrl: "",
      reasonCode: "runtime_unavailable",
      registryEndpoint: "https://registry.npmjs.org"
    };
    const invalidDiagnosticResponse = await fetch(
      `${assignmentBaseUrl}/diagnostics/agent-env`,
      {
        body: JSON.stringify({
          ...diagnosticReport,
          authenticated: "true"
        }),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(invalidDiagnosticResponse.status, 400);
    assert.deepEqual(await invalidDiagnosticResponse.json(), {
      error: "invalid_agent_environment_issue"
    });

    const diagnosticResponse = await fetch(
      `${assignmentBaseUrl}/diagnostics/agent-env`,
      {
        body: JSON.stringify(diagnosticReport),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(diagnosticResponse.status, 201);
    const diagnosticReceipt = await diagnosticResponse.json();
    assert.equal(diagnosticReceipt.accepted, true);
    assert.equal(diagnosticReceipt.assignmentId, "assignment-local-demo");
    assert.match(diagnosticReceipt.auditRecordId, /^audit-[0-9a-f]{32}$/u);

    const diagnosticAuditResponse = await fetch(
      `${assignmentBaseUrl}/audit/query`,
      {
        body: JSON.stringify({
          assignmentId: "assignment-local-demo",
          categories: ["agent"],
          limit: 10
        }),
        headers: {
          Authorization: "Bearer fixture-admin-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(diagnosticAuditResponse.status, 200);
    const diagnosticAudit = await diagnosticAuditResponse.json();
    assert.equal(diagnosticAudit.records.length, 1);
    assert.equal(diagnosticAudit.records[0].category, "agent");
    assert.equal(diagnosticAudit.records[0].action, "report");
    assert.equal(
      diagnosticAudit.records[0].correlation.auditRecordId,
      diagnosticReceipt.auditRecordId
    );
    assert.deepEqual(diagnosticAudit.records[0].details, diagnosticReport);
    assert.equal("accountEmail" in diagnosticAudit.records[0].details, false);

    const sessionResponse = await fetch(
      `${assignmentBaseUrl}/desktop-session`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        method: "POST",
        redirect: "error"
      }
    );
    assert.equal(sessionResponse.status, 204);
    const sessionCookie = sessionResponse.headers
      .get("set-cookie")
      ?.split(";", 1)[0];
    assert.match(
      sessionCookie ?? "",
      /^__Host-tutti-sandbox-session=[A-Za-z0-9_.-]+$/u
    );
    assert.equal(
      sessionResponse.headers.get("set-cookie")?.includes("HttpOnly"),
      true
    );

    const health = await fetch(`${assignmentBaseUrl}/v1/health`, {
      headers: { Cookie: sessionCookie, Origin: "null" }
    });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      service: "tuttid",
      status: "ok"
    });
    assert.deepEqual(upstreamRequests, [
      {
        authorization: "Bearer fixture-tuttid-token",
        method: "GET",
        url: "/v1/health"
      }
    ]);

    const crossOrigin = await fetch(`${assignmentBaseUrl}/v1/health`, {
      headers: {
        Cookie: sessionCookie,
        Origin: "https://attacker.example"
      }
    });
    assert.equal(crossOrigin.status, 403);
    assert.deepEqual(await crossOrigin.json(), {
      error: "untrusted_renderer_origin"
    });

    const ticketUrl = `${assignmentBaseUrl}/ws-ticket-v1`;
    const unauthenticatedTicket = await fetch(ticketUrl, {
      body: JSON.stringify(createTicketRequest("events")),
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "ticket-unauthenticated-0001"
      },
      method: "POST"
    });
    assert.equal(unauthenticatedTicket.status, 401);

    const eventsTicket = await requestTicket({
      accessToken,
      body: createTicketRequest("events"),
      idempotencyKey: "ticket-events-test-0001",
      ticketUrl
    });
    assert.equal(eventsTicket.response.status, 201);
    assert.equal(eventsTicket.body.ticket.channel, "events");
    assert.match(eventsTicket.body.ticket.url, /^ws:\/\/127\.0\.0\.1:/u);

    const missingSession = await requestTicket({
      accessToken,
      body: createTicketRequest("terminal"),
      idempotencyKey: "ticket-terminal-missing-session",
      ticketUrl
    });
    assert.equal(missingSession.response.status, 400);
    assert.deepEqual(missingSession.body, {
      error: "invalid_ticket_session_scope"
    });

    const terminalTicket = await requestTicket({
      accessToken,
      body: {
        ...createTicketRequest("terminal"),
        afterSeq: 4,
        sessionId: "terminal-1"
      },
      idempotencyKey: "ticket-terminal-test-0001",
      ticketUrl
    });
    assert.equal(terminalTicket.response.status, 201);
    assert.equal(terminalTicket.body.ticket.sessionId, "terminal-1");
    assert.equal(terminalTicket.body.ticket.afterSeq, 4);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output().slice(-8_192)}`
    );
  } finally {
    await Promise.all([
      closeServer(tuttid),
      stopChild(gateway),
      stopChild(oidc)
    ]);
  }
});

test("Remote Gateway bootstrap does not accept a caller-selected foreign assignment", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const gatewayBaseUrl = `http://127.0.0.1:${gatewayPort}`;
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        ASSIGNMENT_OIDC_SUBJECT: "different-user",
        PORT: String(gatewayPort),
        SESSION_COOKIE_SECRET: "test-session-cookie-secret-at-least-32-bytes"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const output = collectOutput(gateway);

  try {
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const response = await fetch(`${gatewayBaseUrl}/api/v1/desktop/bootstrap`, {
      headers: { Authorization: "Bearer fixture" }
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "assignment_not_found" });

    const direct = await fetch(
      `${gatewayBaseUrl}/api/v1/assignments/assignment-local-demo`,
      { headers: { Authorization: "Bearer fixture" } }
    );
    assert.equal(direct.status, 404);
    assert.deepEqual(await direct.json(), { error: "assignment_not_found" });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output().slice(-8_192)}`
    );
  } finally {
    await stopChild(gateway);
  }
});

function createTicketRequest(channel) {
  return {
    assignmentId: "assignment-local-demo",
    channel,
    correlation: { correlationId: `correlation-${channel}-0001` },
    idempotencyKey:
      channel === "events"
        ? "ticket-events-test-0001"
        : "ticket-terminal-missing-session"
  };
}

async function requestTicket({ accessToken, body, idempotencyKey, ticketUrl }) {
  const response = await fetch(ticketUrl, {
    body: JSON.stringify({ ...body, idempotencyKey }),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey
    },
    method: "POST"
  });
  return { body: await response.json(), response };
}

async function issueAccessToken(oidcBaseUrl) {
  const verifier = "v".repeat(64);
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  const authorizeUrl = new URL("/oauth/authorize", oidcBaseUrl);
  authorizeUrl.search = new URLSearchParams({
    client_id: "tutti-enterprise-local",
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: "remote-gateway-test-nonce",
    redirect_uri: "tutti-enterprise://oidc/callback",
    response_type: "code",
    state: "remote-gateway-test-state"
  });
  const authorize = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(authorize.status, 302);
  const code = new URL(authorize.headers.get("location")).searchParams.get(
    "code"
  );
  assert.ok(code);
  const token = await fetch(new URL("/oauth/token", oidcBaseUrl), {
    body: new URLSearchParams({
      client_id: "tutti-enterprise-local",
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: "tutti-enterprise://oidc/callback"
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST"
  });
  assert.equal(token.status, 200);
  const body = await token.json();
  assert.match(
    body.access_token,
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u
  );
  return body.access_token;
}

function collectOutput(...children) {
  let output = "";
  for (const child of children) {
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
  }
  return () => output;
}

function reserveLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        rejectPort(new Error("Failed to reserve loopback port"));
        return;
      }
      server.close((error) => {
        if (error) rejectPort(error);
        else resolvePort(address.port);
      });
    });
  });
}

function listen(server, port) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

async function waitForHealthyUrl(url, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`simulation exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(500)
      });
      if (response.ok) return;
    } catch {
      // Fixed bounded retry handles process startup races.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error("simulation did not become healthy");
}

function stopChild(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolveStop) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill("SIGTERM");
  });
}
