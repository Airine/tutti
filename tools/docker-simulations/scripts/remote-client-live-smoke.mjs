#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { connectBoundedWssJsonClient } from "./bounded-wss-json-client.mjs";

const defaultAssignmentId = "assignment-local-demo";
const defaultGatewayBaseUrl =
  "https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway";
const defaultOidcBaseUrl =
  "https://sandbox.singularity-x.ai:9443/tutti-sandbox/oidc";
const clientId = "tutti-enterprise-local";
const redirectUri = "tutti-enterprise://oidc/callback";
const requestTimeoutMs = 15_000;
const websocketTimeoutMs = 20_000;

export async function runRemoteClientLiveSmoke(options = {}) {
  const assignmentId = readAssignmentId(
    options.assignmentId ?? defaultAssignmentId
  );
  const gatewayBaseUrl = normalizeBaseUrl(
    options.gatewayBaseUrl ?? defaultGatewayBaseUrl,
    "Gateway"
  );
  const oidcBaseUrl = normalizeBaseUrl(
    options.oidcBaseUrl ?? defaultOidcBaseUrl,
    "OIDC"
  );
  const agentProvider = readAgentProvider(options.agentProvider ?? "codex");
  const agentModel = readAgentModel(options.agentModel ?? "gpt-5.5");
  const expectedAgentOutput =
    options.expectedAgentOutput ?? "TUTTI_AGENT_RUNTIME_OK";
  const accessToken = await issueAccessToken(oidcBaseUrl);
  const bootstrap = await resolveRemoteBootstrap(gatewayBaseUrl, accessToken);
  if (bootstrap.assignmentId !== assignmentId) {
    throw new Error("Remote bootstrap selected an unexpected assignment.");
  }
  const assignmentBaseUrl = new URL(`${bootstrap.apiBaseUrl}/`);
  const sessionCookie = await establishRendererSession(
    assignmentBaseUrl,
    accessToken
  );
  let terminalId = null;

  try {
    const health = await requestAssignmentJson(
      assignmentBaseUrl,
      "v1/health",
      sessionCookie
    );
    if (health.service !== "tuttid" || health.status !== "ok") {
      throw new Error("Remote tuttid returned an invalid health response.");
    }

    const startup = await requestAssignmentJson(
      assignmentBaseUrl,
      "v1/workspaces/startup",
      sessionCookie
    );
    if (startup.workspace?.id !== assignmentId) {
      throw new Error("Remote tuttid did not select the fixed assignment.");
    }

    const providerStatus = await requestAssignmentJson(
      assignmentBaseUrl,
      "v1/agent-providers/status",
      sessionCookie
    );
    const selectedProvider = Array.isArray(providerStatus.providers)
      ? providerStatus.providers.find(
          (provider) => provider?.provider === agentProvider
        )
      : undefined;
    if (
      !selectedProvider ||
      selectedProvider.availability?.status !== "ready" ||
      selectedProvider.availability?.reasonCode !==
        "fixed_provider_runner_ready"
    ) {
      throw new Error(
        `Remote tuttid did not apply the fixed runner provider policy: ${JSON.stringify(providerStatus)}`
      );
    }

    const gitDiff = await requestAssignmentJson(
      assignmentBaseUrl,
      `v1/workspaces/${encodeURIComponent(assignmentId)}/git-diff`,
      sessionCookie
    );
    if (
      gitDiff.status !== "ready" ||
      gitDiff.root !== "/workspace" ||
      !Array.isArray(gitDiff.untrackedPaths)
    ) {
      throw new Error("Remote Git diff was not routed through runnerd.");
    }

    const directory = await requestAssignmentJson(
      assignmentBaseUrl,
      `v1/workspaces/${encodeURIComponent(assignmentId)}/files/directory`,
      sessionCookie
    );
    if (
      !Array.isArray(directory.entries) ||
      !directory.entries.some((entry) => entry?.name === "README.md")
    ) {
      throw new Error("Remote workspace root is missing its README.");
    }

    await requireRendererOriginRejection(assignmentBaseUrl, sessionCookie);
    await requireUnauthenticatedTicketRejection(
      assignmentBaseUrl,
      assignmentId
    );

    const eventsTicket = await issueWebSocketTicket({
      accessToken,
      assignmentBaseUrl,
      assignmentId,
      channel: "events"
    });
    await checkEventWebSocket(eventsTicket.ticket.url);
    const previewEvidence = await checkPreviewProxy({
      accessToken,
      assignmentId,
      gatewayBaseUrl,
      previewBaseUrl: bootstrap.previewBaseUrl
    });

    const terminal = await requestAssignmentJson(
      assignmentBaseUrl,
      `v1/workspaces/${encodeURIComponent(assignmentId)}/terminals`,
      sessionCookie,
      {
        body: JSON.stringify({
          cols: 100,
          initialInput:
            [
              "printf 'TUTTI_REMOTE_PTY_OK\\n'",
              "printf 'TUTTI_REMOTE_CWD=%s\\n' \"$PWD\"",
              "docker version --format 'TUTTI_REMOTE_DOCKER={{.Server.Version}}'",
              "docker compose version --short | sed 's/^/TUTTI_REMOTE_COMPOSE=/'",
              "exit"
            ].join("\r") + "\r",
          rows: 30
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        statuses: [201]
      }
    );
    terminalId = terminal.terminal?.id;
    if (typeof terminalId !== "string" || terminalId.length === 0) {
      throw new Error("Remote tuttid returned an invalid terminal session.");
    }
    if (terminal.terminal.runtimeKind !== "remote") {
      throw new Error("Remote terminal was not created by runnerd.");
    }

    const terminalTicket = await issueWebSocketTicket({
      accessToken,
      afterSeq: 0,
      assignmentBaseUrl,
      assignmentId,
      channel: "terminal",
      sessionId: terminalId
    });
    const terminalEvidence = await checkTerminalWebSocket(
      terminalTicket.ticket.url,
      terminalId
    );
    const agentEvidence = await checkAgentSession(
      assignmentBaseUrl,
      assignmentId,
      sessionCookie,
      {
        expectedOutput: expectedAgentOutput,
        model: agentModel,
        provider: agentProvider
      }
    );

    return Object.freeze({
      checks: Object.freeze({
        agentRuntimeEndToEnd: agentEvidence.completed,
        dockerComposeReachable: terminalEvidence.compose,
        dockerEngineReachable: terminalEvidence.docker,
        eventWebSocketRoundTrip: true,
        fixedProviderRunnerPolicy: true,
        fixedWorkspaceSelected: true,
        oidcAuthorizationCodePkce: true,
        previewHttpProxy: previewEvidence.http,
        previewWebSocketProxy: previewEvidence.websocket,
        rendererOriginRejected: true,
        rendererSessionCookie: true,
        remoteBootstrapResolved: true,
        remoteFileDirectory: true,
        remoteTerminalPty: true,
        runnerGitRouted: true,
        terminalRunnerRouted: true,
        tuttidRestProxy: true,
        unauthenticatedTicketRejected: true
      }),
      limitations: Object.freeze([
        "This is the functional OrbStack overlay, not KubeVirt isolation.",
        "The deployed identity provider is synthetic, not the company IdP.",
        "The Docker Engine is the privileged PoC DinD service, not the production rootless workspace engine.",
        "The deployed LLM proxy is a synthetic contract endpoint; production New API credentials and upstream audit retention are not configured."
      ]),
      scope: "live-enterprise-electron-remote-backend",
      status: "ok"
    });
  } finally {
    if (terminalId) {
      await terminateTerminal(
        assignmentBaseUrl,
        assignmentId,
        terminalId,
        sessionCookie
      );
    }
    await clearRendererSession(assignmentBaseUrl, sessionCookie);
  }
}

async function resolveRemoteBootstrap(gatewayBaseUrl, accessToken) {
  const response = await fetch(
    new URL("api/v1/desktop/bootstrap", gatewayBaseUrl),
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs)
    }
  );
  const body = await readJson(response);
  if (response.status !== 200 || !body || typeof body !== "object") {
    throw new Error(
      `Remote bootstrap returned ${response.status}: ${safeErrorCode(body)}.`
    );
  }
  const assignment = readAssignmentId(body.assignmentId);
  const expectedApiBaseUrl = new URL(
    `api/v1/assignments/${encodeURIComponent(assignment)}`,
    gatewayBaseUrl
  )
    .toString()
    .replace(/\/$/u, "");
  const expectedPreviewBaseUrl = new URL(
    `preview/${encodeURIComponent(assignment)}/`,
    gatewayBaseUrl
  ).toString();
  if (
    body.apiBaseUrl !== expectedApiBaseUrl ||
    body.wsTicketUrl !== `${expectedApiBaseUrl}/ws-ticket-v1` ||
    body.previewBaseUrl !== expectedPreviewBaseUrl ||
    body.schemaVersion !== 1 ||
    !Array.isArray(body.capabilities) ||
    typeof body.minimumClientVersion !== "string" ||
    typeof body.watermarkText !== "string"
  ) {
    throw new Error("Remote bootstrap returned an invalid backend config.");
  }
  return body;
}

async function issueAccessToken(oidcBaseUrl) {
  const verifier = "v".repeat(64);
  const state = `remote-live-${randomUUID()}`;
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  const authorizeUrl = new URL("oauth/authorize", oidcBaseUrl);
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: `nonce-${randomUUID()}`,
    redirect_uri: redirectUri,
    response_type: "code",
    state
  });
  const authorization = await fetch(authorizeUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (authorization.status !== 302) {
    throw new Error(`OIDC authorization returned ${authorization.status}.`);
  }
  const callback = new URL(requireHeader(authorization, "location"));
  if (callback.searchParams.get("state") !== state) {
    throw new Error("OIDC authorization state did not round-trip.");
  }
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("OIDC authorization code is missing.");

  const token = await fetch(new URL("oauth/token", oidcBaseUrl), {
    body: new URLSearchParams({
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const body = await readJson(token);
  if (
    token.status !== 200 ||
    typeof body.access_token !== "string" ||
    body.access_token.length > 2_048
  ) {
    throw new Error(`OIDC token exchange returned ${token.status}.`);
  }
  return body.access_token;
}

async function establishRendererSession(assignmentBaseUrl, accessToken) {
  const response = await fetch(new URL("desktop-session", assignmentBaseUrl), {
    headers: { Authorization: `Bearer ${accessToken}` },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (response.status !== 204) {
    await response.body?.cancel();
    throw new Error(`Renderer session exchange returned ${response.status}.`);
  }
  const setCookie = requireHeader(response, "set-cookie");
  if (
    !setCookie.includes("HttpOnly") ||
    !setCookie.includes("Secure") ||
    !setCookie.includes("SameSite=None")
  ) {
    throw new Error("Renderer session cookie is not hardened.");
  }
  const cookie = setCookie.split(";", 1)[0];
  if (!/^__Host-tutti-sandbox-session=[A-Za-z0-9_.-]+$/u.test(cookie)) {
    throw new Error("Renderer session cookie has an invalid shape.");
  }
  return cookie;
}

async function requestAssignmentJson(
  assignmentBaseUrl,
  path,
  sessionCookie,
  options = {}
) {
  const statuses = options.statuses ?? [200];
  const headers = new Headers(options.headers);
  headers.set("Cookie", sessionCookie);
  headers.set("Origin", "null");
  const response = await fetch(new URL(path, assignmentBaseUrl), {
    body: options.body,
    headers,
    method: options.method ?? "GET",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const body = await readJson(response);
  if (!statuses.includes(response.status)) {
    throw new Error(
      `Assignment request ${path} returned ${response.status}: ${safeErrorCode(body)}.`
    );
  }
  return body;
}

async function requireRendererOriginRejection(assignmentBaseUrl, cookie) {
  const response = await fetch(new URL("v1/health", assignmentBaseUrl), {
    headers: { Cookie: cookie, Origin: "https://attacker.example" },
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const body = await readJson(response);
  if (response.status !== 403 || body.error !== "untrusted_renderer_origin") {
    throw new Error("Gateway accepted an untrusted renderer origin.");
  }
}

async function requireUnauthenticatedTicketRejection(
  assignmentBaseUrl,
  assignmentId
) {
  const idempotencyKey = `live-unauth-${randomUUID()}`;
  const response = await fetch(new URL("ws-ticket-v1", assignmentBaseUrl), {
    body: JSON.stringify({
      assignmentId,
      channel: "events",
      correlation: { correlationId: `live-${randomUUID()}` },
      idempotencyKey
    }),
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey
    },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const body = await readJson(response);
  if (response.status !== 401 || body.error !== "missing_access_token") {
    throw new Error("Gateway issued a WebSocket ticket without user auth.");
  }
}

async function issueWebSocketTicket({
  accessToken,
  afterSeq,
  assignmentBaseUrl,
  assignmentId,
  channel,
  sessionId
}) {
  const idempotencyKey = `live-${channel}-${randomUUID()}`;
  const response = await fetch(new URL("ws-ticket-v1", assignmentBaseUrl), {
    body: JSON.stringify({
      ...(afterSeq === undefined ? {} : { afterSeq }),
      assignmentId,
      channel,
      correlation: { correlationId: `live-${randomUUID()}` },
      idempotencyKey,
      ...(sessionId === undefined ? {} : { sessionId })
    }),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey
    },
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const body = await readJson(response);
  if (
    ![200, 201].includes(response.status) ||
    body.ticket?.assignmentId !== assignmentId ||
    body.ticket?.channel !== channel ||
    typeof body.ticket?.url !== "string" ||
    !body.ticket.url.startsWith("wss://")
  ) {
    throw new Error(
      `Gateway ticket request returned ${response.status}: ${safeErrorCode(body)}.`
    );
  }
  return body;
}

async function checkEventWebSocket(url) {
  const socket = await connectBoundedWssJsonClient(url, {
    timeoutMs: websocketTimeoutMs
  });
  const requestId = `live-ping-${randomUUID()}`;
  let ready = false;
  let pong = false;
  const deadline = Date.now() + websocketTimeoutMs;
  try {
    socket.sendJson({ kind: "ping", requestId });
    while (!ready || !pong) {
      const frame = await socket.nextJson(remainingTime(deadline, "event"));
      if (frame.kind === "ready") ready = true;
      if (frame.kind === "pong" && frame.requestId === requestId) pong = true;
    }
  } finally {
    socket.dispose();
  }
}

async function checkPreviewProxy({
  accessToken,
  assignmentId,
  gatewayBaseUrl,
  previewBaseUrl
}) {
  const resolveUrl = new URL(
    `api/v1/assignments/${encodeURIComponent(assignmentId)}/preview-url`,
    gatewayBaseUrl
  );
  const issuePreviewUrl = async (path) => {
    const response = await fetch(resolveUrl, {
      body: JSON.stringify({ path, port: 4173 }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    const body = await readJson(response);
    if (
      response.status !== 201 ||
      typeof body.url !== "string" ||
      typeof body.expiresAt !== "string"
    ) {
      throw new Error(
        `Preview URL request returned ${response.status}: ${safeErrorCode(body)}.`
      );
    }
    const url = new URL(body.url);
    if (
      !url.toString().startsWith(previewBaseUrl) ||
      !url.pathname.includes(
        `/preview/${encodeURIComponent(assignmentId)}/port/4173/`
      ) ||
      !url.searchParams.has("ticket")
    ) {
      throw new Error("Preview URL escaped its assignment and port scope.");
    }
    return url;
  };

  const pageUrl = await issuePreviewUrl("");
  const page = await fetch(pageUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const pageBody = await page.text();
  const setCookie = page.headers.get("set-cookie") ?? "";
  if (
    page.status !== 200 ||
    !pageBody.includes("Tutti Sandbox Preview") ||
    !setCookie.includes("tutti-preview-ticket=") ||
    !setCookie.includes("HttpOnly") ||
    !setCookie.includes("Secure")
  ) {
    throw new Error("Preview HTTP proxy did not return its scoped page.");
  }
  const previewCookie = setCookie.split(";", 1)[0];
  const asset = await fetch(
    new URL(`${previewBaseUrl}port/4173/assets/app.js`),
    {
      headers: { Cookie: previewCookie },
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs)
    }
  );
  if (
    asset.status !== 200 ||
    !(await asset.text()).includes("Remote localhost preview")
  ) {
    throw new Error("Preview HTTP proxy did not retain its scoped cookie.");
  }

  const websocketUrl = await issuePreviewUrl("ws");
  websocketUrl.protocol = "wss:";
  const socket = await connectBoundedWssJsonClient(websocketUrl, {
    timeoutMs: websocketTimeoutMs
  });
  try {
    const message = await socket.nextJson(websocketTimeoutMs);
    if (
      message.type !== "preview.ready" ||
      message.source !== "preview-fixture"
    ) {
      throw new Error("Preview WebSocket escaped its runner dispatch.");
    }
  } finally {
    socket.dispose();
  }

  const denied = await fetch(new URL(`${previewBaseUrl}port/4173/`), {
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (denied.status !== 401) {
    await denied.body?.cancel();
    throw new Error("Preview proxy accepted a request without a ticket.");
  }
  await denied.body?.cancel();
  return { http: true, websocket: true };
}

async function checkTerminalWebSocket(url, terminalId) {
  const socket = await connectBoundedWssJsonClient(url, {
    timeoutMs: websocketTimeoutMs
  });
  const deadline = Date.now() + websocketTimeoutMs;
  const frameTypes = [];
  let output = "";
  let exitCode;
  try {
    while (exitCode === undefined) {
      let frame;
      try {
        frame = await socket.nextJson(remainingTime(deadline, "terminal"));
      } catch (error) {
        throw new Error(
          `Terminal WebSocket did not complete (frames=${frameTypes.join(",") || "none"}, output=${summarizeTerminalOutput(output)}): ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (typeof frame.type === "string" && frameTypes.length < 32) {
        frameTypes.push(frame.type);
      }
      if (frame.sessionId !== terminalId) {
        throw new Error("Terminal WebSocket escaped its ticket scope.");
      }
      if (frame.type === "output") {
        output += readTerminalOutput(frame);
        if (output.length > 256 * 1024) {
          throw new Error("Terminal WebSocket output exceeded its bound.");
        }
      }
      if (frame.type === "error") {
        throw new Error("Remote terminal emitted an error event.");
      }
      if (frame.type === "exit") exitCode = frame.code ?? 0;
    }
  } finally {
    socket.dispose();
  }

  const pty = output.includes("TUTTI_REMOTE_PTY_OK");
  const docker = /TUTTI_REMOTE_DOCKER=[0-9]/u.test(output);
  const compose = /TUTTI_REMOTE_COMPOSE=[0-9v]/u.test(output);
  if (!pty || !docker || !compose || exitCode !== 0) {
    throw new Error(
      `Remote terminal evidence is incomplete (pty=${pty}, docker=${docker}, compose=${compose}, exit=${exitCode}, output=${summarizeTerminalOutput(output)}).`
    );
  }
  return { compose, docker };
}

async function checkAgentSession(
  assignmentBaseUrl,
  assignmentId,
  sessionCookie,
  { expectedOutput, model, provider }
) {
  const agentSessionId = randomUUID();
  const sessionPath = `v1/workspaces/${encodeURIComponent(assignmentId)}/agent-sessions`;
  const created = await requestAssignmentJson(
    assignmentBaseUrl,
    sessionPath,
    sessionCookie,
    {
      body: JSON.stringify({
        agentSessionId,
        agentTargetId: `local:${provider}`,
        cwd: "/workspace",
        initialContent: [
          {
            type: "text",
            text: "Reply with exactly TUTTI_AGENT_RUNTIME_OK and do not use tools."
          }
        ],
        model
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      statuses: [201]
    }
  );
  if (created.session?.id !== agentSessionId) {
    throw new Error("Remote Agent session did not preserve the requested ID.");
  }

  const deadline = Date.now() + 45_000;
  let lastStatus = created.session.status;
  let latestMessages = [];
  try {
    while (Date.now() < deadline) {
      const [sessionBody, messagesBody] = await Promise.all([
        requestAssignmentJson(
          assignmentBaseUrl,
          `${sessionPath}/${encodeURIComponent(agentSessionId)}`,
          sessionCookie
        ),
        requestAssignmentJson(
          assignmentBaseUrl,
          `${sessionPath}/${encodeURIComponent(agentSessionId)}/messages?order=asc&limit=100`,
          sessionCookie
        )
      ]);
      lastStatus = sessionBody.session?.status ?? lastStatus;
      latestMessages = Array.isArray(messagesBody.messages)
        ? messagesBody.messages
        : [];
      if (lastStatus === "failed" || lastStatus === "canceled") {
        throw new Error(
          `Remote Agent session ended with ${lastStatus}: ${JSON.stringify(latestMessages).slice(0, 4_096)}`
        );
      }
      const completedAssistantMessage = latestMessages.find(
        (message) =>
          message?.role === "assistant" &&
          message?.status === "completed" &&
          typeof message?.payload?.content === "string" &&
          message.payload.content.includes(expectedOutput)
      );
      if (completedAssistantMessage) {
        return { completed: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  } finally {
    await requestAssignmentJson(
      assignmentBaseUrl,
      `${sessionPath}/${encodeURIComponent(agentSessionId)}`,
      sessionCookie,
      { method: "DELETE", statuses: [200, 404] }
    ).catch(() => undefined);
  }
  throw new Error(
    `Remote Agent session did not complete (status=${lastStatus}, messages=${JSON.stringify(latestMessages).slice(0, 4_096)}).`
  );
}

function summarizeTerminalOutput(value) {
  return JSON.stringify(
    value
      .slice(-2_048)
      .replaceAll(/[^\x20-\x7e\r\n\t]/gu, "?")
      .replaceAll(
        /(?:access|refresh|session)[_-]?token\s*[=:]\s*\S+/giu,
        "[redacted]"
      )
  );
}

function readTerminalOutput(frame) {
  if (typeof frame.bytesBase64 === "string") {
    const bytes = Buffer.from(frame.bytesBase64, "base64");
    if (bytes.toString("base64") !== frame.bytesBase64) {
      throw new Error("Terminal output is not canonical base64.");
    }
    return bytes.toString("utf8");
  }
  return typeof frame.data === "string" ? frame.data : "";
}

function remainingTime(deadline, label) {
  const remaining = deadline - Date.now();
  if (remaining < 1) throw new Error(`${label} WebSocket timed out.`);
  return remaining;
}

async function terminateTerminal(
  assignmentBaseUrl,
  assignmentId,
  terminalId,
  sessionCookie
) {
  try {
    await requestAssignmentJson(
      assignmentBaseUrl,
      `v1/workspaces/${encodeURIComponent(assignmentId)}/terminals/${encodeURIComponent(terminalId)}`,
      sessionCookie,
      { method: "DELETE", statuses: [200, 404] }
    );
  } catch {
    // The command exits itself; cleanup is best-effort after evidence or failure.
  }
}

async function clearRendererSession(assignmentBaseUrl, sessionCookie) {
  try {
    const response = await fetch(
      new URL("desktop-session", assignmentBaseUrl),
      {
        headers: { Cookie: sessionCookie },
        method: "DELETE",
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs)
      }
    );
    await response.body?.cancel();
  } catch {
    // The assignment cookie expires quickly and is never written by this script.
  }
}

async function readJson(response) {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 256 * 1024) {
    throw new Error("Remote response exceeded its JSON bound.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Remote endpoint ${response.url || "(unknown)"} returned non-JSON status ${response.status}.`
    );
  }
}

function requireHeader(response, name) {
  const value = response.headers.get(name);
  if (!value || value.length > 8_192) {
    throw new Error(`Remote response is missing a bounded ${name} header.`);
  }
  return value;
}

function normalizeBaseUrl(value, label) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${label} base URL must be a clean HTTPS URL.`);
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function readAssignmentId(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  ) {
    throw new Error("Assignment ID is invalid.");
  }
  return value;
}

function readAgentProvider(value) {
  if (!new Set(["codex", "claude-code", "pi"]).has(value)) {
    throw new Error("Agent provider is invalid.");
  }
  return value;
}

function readAgentModel(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  ) {
    throw new Error("Agent model is invalid.");
  }
  return value;
}

function safeErrorCode(value) {
  return typeof value?.error === "string" && value.error.length <= 128
    ? value.error
    : "invalid_response";
}

try {
  const result = await runRemoteClientLiveSmoke({
    agentModel: process.env.TUTTI_REMOTE_AGENT_MODEL,
    agentProvider: process.env.TUTTI_REMOTE_AGENT_PROVIDER,
    assignmentId: process.env.TUTTI_REMOTE_ASSIGNMENT_ID,
    expectedAgentOutput: process.env.TUTTI_REMOTE_AGENT_EXPECTED_OUTPUT,
    gatewayBaseUrl: process.env.TUTTI_REMOTE_GATEWAY_URL,
    oidcBaseUrl: process.env.TUTTI_REMOTE_OIDC_URL
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  process.stderr.write(
    `Remote client live smoke failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
