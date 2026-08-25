#!/usr/bin/env node
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const fixedRunnerExecutionImage =
  "alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1";
const runnerExecutionImage = readRunnerExecutionImage();
const gatewayHostPort = readSimulationPort(
  process.env.TUTTI_SIM_GATEWAY_PORT ?? "8080",
  "Gateway host port",
);
const defaultGatewayBaseUrl = `http://127.0.0.1:${gatewayHostPort}`;

function readRunnerExecutionImage() {
  const override = process.env.TUTTI_SIM_EXECUTION_IMAGE?.trim();
  if (!override) return fixedRunnerExecutionImage;
  if (
    process.env.TUTTI_REFERENCE_LOCAL_IMAGE !== "1" ||
    override !== "alpine:3.22.1"
  ) {
    throw new Error("invalid reference local execution image override");
  }
  return override;
}

const checks = [
  {
    name: "gateway health",
    url: `${defaultGatewayBaseUrl}/health`,
    expect: '"status":"ok"',
  },
  {
    name: "oidc discovery",
    url: "http://localhost:8081/.well-known/openid-configuration",
    expect: '"issuer"',
  },
  {
    name: "juicefs gateway",
    url: "http://localhost:9002/minio/health/live",
    expect: "",
  },
  {
    name: "runnerd health",
    url: "http://localhost:8082/health",
    expect: '"status":"ok"',
  },
  {
    name: "gitlab-broker health",
    url: "http://localhost:8083/health",
    expect: '"status":"ok"',
  },
  {
    name: "hsm health",
    url: "http://localhost:8084/health",
    expect: '"status":"ok"',
  },
  {
    name: "llm proxy health",
    url: "http://localhost:8085/health",
    expect: '"status":"ok"',
  },
];

async function curl(url, options = {}) {
  const args = ["--noproxy", "*", "-fsS", url];
  if (options.auth) {
    args.unshift("-H", `Authorization: Bearer ${options.auth}`);
  }
  const { stdout } = await execFileAsync("curl", args, { encoding: "utf8" });
  return stdout;
}

async function fetchJson(url, options = {}) {
  const { timeoutMs = 5_000, ...fetchOptions } = options;
  const response = await fetch(url, {
    ...fetchOptions,
    redirect: fetchOptions.redirect ?? "error",
    signal: fetchOptions.signal ?? AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json();
  return { body, response };
}

function calculateAccessTokenHash(accessToken) {
  const digest = createHash("sha256").update(accessToken, "utf8").digest();
  return digest.subarray(0, digest.byteLength / 2).toString("base64url");
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("token is not a compact JWT");
  }
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
}

function verifyEs256Jwt(token, publicJwk) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return false;
  }
  return verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
    {
      dsaEncoding: "ieee-p1363",
      key: createPublicKey({ format: "jwk", key: publicJwk }),
    },
    Buffer.from(parts[2], "base64url"),
  );
}

function requireSafeBearerToken(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 2_048 ||
    containsASCIIControlCharacter(value)
  ) {
    throw new Error(`${label} is not a bounded bearer token`);
  }
  return value;
}

function containsASCIIControlCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function quoteGitConfigValue(value) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

async function expectGitFailure(runGit, arguments_, label) {
  try {
    await runGit(arguments_);
  } catch {
    return;
  }
  throw new Error(`${label} unexpectedly succeeded`);
}

function readRemoteRevision(output, reference) {
  const match = output
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .find(([, candidate]) => candidate === reference);
  if (!match || !/^[0-9a-f]{40,64}$/u.test(match[0])) {
    throw new Error(`Git did not return ${reference}`);
  }
  return match[0];
}

export async function checkGitSmartHttpFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const sandboxBranch =
    options.sandboxBranch ?? "sandbox/intern-local/assignment-local-demo";
  const brokerToken = requireSafeBearerToken(
    options.brokerToken ?? "fixture-gitlab-broker-token",
    "brokerToken",
  );
  const mergeRequestBearerToken = requireSafeBearerToken(
    options.mergeRequestBearerToken ?? brokerToken,
    "mergeRequestBearerToken",
  );
  const brokerBaseUrl = new URL(
    options.brokerBaseUrl ?? "http://localhost:8083",
  );
  const remoteUrl = new URL(
    `/assignments/${assignmentId}/git/smart/fixed-project.git`,
    brokerBaseUrl,
  ).href;
  const mergeRequestEnsureUrl =
    options.mergeRequestEnsureUrl ??
    new URL(`/assignments/${assignmentId}/git/mr/ensure`, brokerBaseUrl).href;
  const controlPlaneEnvelope = options.controlPlaneEnvelope === true;
  const root = await mkdtemp(join(tmpdir(), "tutti-compose-git-smoke-"));
  const clonePath = join(root, "project");
  const configPath = join(root, "gitconfig");
  const wrongTokenConfigPath = join(root, "gitconfig-wrong-token");
  const gitEnvironment = (path) => ({
    ...process.env,
    GIT_CONFIG_GLOBAL: path,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  const writeBearerConfig = (path, token) =>
    writeFile(
      path,
      `[http]\n\tproxy =\n\textraHeader = ${quoteGitConfigValue(`Authorization: Bearer ${token}`)}\n`,
      { mode: 0o600 },
    );

  try {
    await Promise.all([
      writeBearerConfig(configPath, brokerToken),
      writeBearerConfig(wrongTokenConfigPath, "wrong-token"),
    ]);
    const runGit = (arguments_, config = configPath) =>
      execFileAsync("git", arguments_, {
        encoding: "utf8",
        env: gitEnvironment(config),
        maxBuffer: 4 * 1_024 * 1_024,
      });

    await expectGitFailure(
      (arguments_) => runGit(arguments_, wrongTokenConfigPath),
      ["ls-remote", remoteUrl],
      "wrong-token Smart HTTP request",
    );
    await expectGitFailure(
      runGit,
      ["ls-remote", remoteUrl.replace(assignmentId, "assignment-other")],
      "foreign-assignment Smart HTTP request",
    );

    await runGit(["clone", "-q", "--", remoteUrl, clonePath]);
    for (const arguments_ of [
      ["-C", clonePath, "config", "user.email", "intern@example.invalid"],
      ["-C", clonePath, "config", "user.name", "Enterprise Intern"],
      [
        "-C",
        clonePath,
        "checkout",
        "-q",
        "-b",
        "assignment-work",
        "--track",
        `origin/${sandboxBranch}`,
      ],
    ]) {
      await runGit(arguments_);
    }

    const fileName = `compose-smoke-${randomUUID()}.txt`;
    await writeFile(join(clonePath, fileName), "sandbox change\n");
    await runGit(["-C", clonePath, "add", "--", fileName]);
    await runGit([
      "-C",
      clonePath,
      "commit",
      "-q",
      "-m",
      "compose Smart HTTP smoke",
    ]);
    const { stdout: revisionOutput } = await runGit([
      "-C",
      clonePath,
      "rev-parse",
      "HEAD",
    ]);
    const revision = revisionOutput.trim();
    if (!/^[0-9a-f]{40,64}$/u.test(revision)) {
      throw new Error("Git produced an invalid sandbox revision");
    }
    await runGit([
      "-C",
      clonePath,
      "push",
      "-q",
      "origin",
      `HEAD:refs/heads/${sandboxBranch}`,
    ]);

    const mainReference = "refs/heads/main";
    const sandboxReference = `refs/heads/${sandboxBranch}`;
    const { stdout: mainBeforeOutput } = await runGit([
      "ls-remote",
      remoteUrl,
      mainReference,
    ]);
    const mainBefore = readRemoteRevision(mainBeforeOutput, mainReference);
    await expectGitFailure(
      runGit,
      ["-C", clonePath, "push", "origin", `HEAD:${mainReference}`],
      "protected-main push",
    );
    const { stdout: mainAfterOutput } = await runGit([
      "ls-remote",
      remoteUrl,
      mainReference,
    ]);
    if (readRemoteRevision(mainAfterOutput, mainReference) !== mainBefore) {
      throw new Error("protected main changed after a rejected push");
    }

    const { stdout: sandboxBeforeOutput } = await runGit([
      "ls-remote",
      remoteUrl,
      sandboxReference,
    ]);
    if (
      readRemoteRevision(sandboxBeforeOutput, sandboxReference) !== revision
    ) {
      throw new Error("sandbox branch does not contain the pushed revision");
    }
    await runGit(["-C", clonePath, "reset", "--hard", "HEAD^"]);
    await expectGitFailure(
      runGit,
      [
        "-C",
        clonePath,
        "push",
        "--force",
        "origin",
        `HEAD:${sandboxReference}`,
      ],
      "non-fast-forward sandbox push",
    );
    const { stdout: sandboxAfterOutput } = await runGit([
      "ls-remote",
      remoteUrl,
      sandboxReference,
    ]);
    if (readRemoteRevision(sandboxAfterOutput, sandboxReference) !== revision) {
      throw new Error("sandbox changed after a rejected non-fast-forward push");
    }

    const mergeRequestIdempotencyKey = `compose-smart-http-${revision}`;
    const ensured = await fetchJson(mergeRequestEnsureUrl, {
      body: JSON.stringify(
        controlPlaneEnvelope
          ? {
              assignmentId,
              correlation: {
                correlationId: `compose-smart-http-${randomUUID()}`,
              },
              idempotencyKey: mergeRequestIdempotencyKey,
            }
          : {},
      ),
      headers: {
        Authorization: `Bearer ${mergeRequestBearerToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": mergeRequestIdempotencyKey,
      },
      method: "POST",
    });
    const projection =
      ensured.body.projection ?? ensured.body.mergeRequest ?? null;
    if (
      ![200, 201].includes(ensured.response.status) ||
      (ensured.body.assignmentId ?? projection?.assignmentId) !==
        assignmentId ||
      projection?.sourceBranch !== sandboxBranch ||
      projection?.targetBranch !== "main" ||
      projection?.sourceRevision !== revision ||
      !["applied", "replayed"].includes(ensured.body.receipt?.outcome)
    ) {
      throw new Error("MR ensure did not bind the pushed sandbox revision");
    }

    return { mainRevision: mainBefore, revision };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function runDocker(arguments_, timeout = 30_000) {
  return execFileAsync("docker", arguments_, {
    encoding: "utf8",
    maxBuffer: 4 * 1_024 * 1_024,
    timeout,
  });
}

async function listRunnerContainerIds(launchId) {
  const { stdout } = await runDocker([
    "ps",
    "--all",
    "--filter",
    `label=tutti.sim.launch=${launchId}`,
    "--format",
    "{{.ID}}",
  ]);
  return stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);
}

async function forceRemoveRunnerContainers(launchId) {
  const containerIds = await listRunnerContainerIds(launchId).catch(() => []);
  if (containerIds.length > 0) {
    await runDocker(["rm", "--force", ...containerIds]).catch(() => {});
  }
}

async function waitForRunnerContainerRemoval(launchId) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await listRunnerContainerIds(launchId)).length === 0) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error("runner child container was not removed after stop");
}

export async function checkRunnerDockerFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const bearerToken = requireSafeBearerToken(
    options.bearerToken ?? "fixture-runner-token",
    "runnerBearerToken",
  );
  const baseUrl = new URL(options.baseUrl ?? "http://localhost:8082");
  const launchId = `compose-smoke-${randomUUID()}`;
  const startUrl = new URL(`/assignments/${assignmentId}/processes`, baseUrl);
  let processId;
  let processIsActive = false;
  const start = () =>
    fetchJson(startUrl, {
      body: JSON.stringify({ launchId }),
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      timeoutMs: 15_000,
    });
  const stop = () =>
    fetchJson(
      new URL(`/assignments/${assignmentId}/processes/${processId}`, baseUrl),
      {
        headers: { Authorization: `Bearer ${bearerToken}` },
        method: "DELETE",
        timeoutMs: 15_000,
      },
    );

  try {
    try {
      await runDocker(["image", "inspect", runnerExecutionImage]);
    } catch {
      await runDocker(["pull", runnerExecutionImage], 120_000);
    }

    const started = await start();
    if (
      started.response.status !== 201 ||
      started.body.assignmentId !== assignmentId ||
      started.body.launchId !== launchId ||
      started.body.runtimeSessionId !== launchId ||
      started.body.state !== "active" ||
      !/^proc-[0-9a-f]{32}$/u.test(started.body.processId)
    ) {
      throw new Error("runner did not create the fixed launch generation");
    }
    processId = started.body.processId;
    processIsActive = true;

    const replayed = await start();
    if (
      replayed.response.status !== 200 ||
      replayed.body.processId !== processId ||
      replayed.body.state !== "active"
    ) {
      throw new Error("runner did not replay the active launch generation");
    }

    const containerIds = await listRunnerContainerIds(launchId);
    if (containerIds.length !== 1) {
      throw new Error("runner launch does not own exactly one child container");
    }
    const { stdout: inspectionOutput } = await runDocker([
      "inspect",
      containerIds[0],
    ]);
    const inspections = JSON.parse(inspectionOutput);
    const inspection = inspections[0];
    if (
      inspections.length !== 1 ||
      inspection?.Config?.Image !== runnerExecutionImage ||
      inspection?.Config?.User !== "65532:65532" ||
      inspection?.Config?.Labels?.["tutti.sim.assignment"] !== assignmentId ||
      inspection?.Config?.Labels?.["tutti.sim.launch"] !== launchId ||
      inspection?.Config?.Labels?.["tutti.sim.process"] !== processId ||
      inspection?.HostConfig?.NetworkMode !== "none" ||
      inspection?.HostConfig?.ReadonlyRootfs !== true ||
      inspection?.HostConfig?.PidsLimit !== 64 ||
      inspection?.HostConfig?.Memory !== 64 * 1_024 * 1_024 ||
      inspection?.HostConfig?.NanoCpus !== 250_000_000 ||
      !inspection?.HostConfig?.CapDrop?.includes("ALL") ||
      !inspection?.HostConfig?.SecurityOpt?.some((value) =>
        ["no-new-privileges", "no-new-privileges:true"].includes(value),
      )
    ) {
      throw new Error("runner child container restrictions are incomplete");
    }

    const stopped = await stop();
    if (
      stopped.response.status !== 200 ||
      stopped.body.processId !== processId ||
      stopped.body.state !== "exited"
    ) {
      throw new Error("runner did not stop the launch generation");
    }
    processIsActive = false;
    await waitForRunnerContainerRemoval(launchId);

    const exitedReplay = await start();
    if (
      exitedReplay.response.status !== 200 ||
      exitedReplay.body.processId !== processId ||
      exitedReplay.body.state !== "exited" ||
      (await listRunnerContainerIds(launchId)).length !== 0
    ) {
      throw new Error("runner did not retain the exited generation tombstone");
    }
  } finally {
    if (processIsActive && processId) {
      await stop().catch(() => {});
    }
    await forceRemoveRunnerContainers(launchId);
  }
}

function consumeFixtureWebSocket(websocketUrl) {
  return new Promise((resolveMessages, rejectMessage) => {
    const socket = new WebSocket(websocketUrl);
    const messages = [];
    const timeout = setTimeout(() => {
      socket.close();
      rejectMessage(new Error("Gateway WebSocket fixture timed out"));
    }, 5_000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ sequence: 1, type: "fixture.probe" }));
    });
    socket.addEventListener("message", (event) => {
      if (messages.length >= 2 || typeof event.data !== "string") {
        socket.close();
        return;
      }
      try {
        messages.push(JSON.parse(event.data));
      } catch {
        socket.close();
      }
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timeout);
      if (event.code !== 1000 || messages.length !== 2) {
        rejectMessage(
          new Error("Gateway WebSocket fixture closed incorrectly"),
        );
        return;
      }
      resolveMessages(messages);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      rejectMessage(new Error("Gateway WebSocket fixture failed"));
    });
  });
}

function consumePreviewWebSocket(websocketUrl) {
  return new Promise((resolveMessage, rejectMessage) => {
    const socket = new WebSocket(websocketUrl);
    const timeout = setTimeout(() => {
      socket.close();
      rejectMessage(new Error("Gateway preview WebSocket timed out"));
    }, 5_000);
    socket.addEventListener("message", (event) => {
      clearTimeout(timeout);
      if (typeof event.data !== "string") {
        socket.close();
        rejectMessage(new Error("Gateway preview WebSocket returned binary data"));
        return;
      }
      try {
        resolveMessage(JSON.parse(event.data));
      } catch {
        rejectMessage(new Error("Gateway preview WebSocket returned invalid JSON"));
      }
      socket.close(1000, "done");
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      rejectMessage(new Error("Gateway preview WebSocket failed"));
    });
  });
}

function expectFixtureWebSocketRejection(websocketUrl) {
  return new Promise((resolveRejection, rejectRejection) => {
    const socket = new WebSocket(websocketUrl);
    const timeout = setTimeout(() => {
      socket.close();
      rejectRejection(new Error("replayed Gateway ticket did not settle"));
    }, 5_000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      socket.close();
      rejectRejection(
        new Error("Gateway accepted a replayed WebSocket ticket"),
      );
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      resolveRejection();
    });
  });
}

export async function checkGatewayWebSocketFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const bearerToken = requireSafeBearerToken(
    options.bearerToken ?? "fixture",
    "gatewayBearerToken",
  );
  const route = options.route ?? "events";
  if (!["events", "terminal"].includes(route)) {
    throw new Error("Gateway WebSocket route is invalid");
  }
  const baseUrl = new URL(options.baseUrl ?? defaultGatewayBaseUrl);
  const issued = await fetchJson(
    new URL(`/api/v1/assignments/${assignmentId}/ws-ticket`, baseUrl),
    {
      body: JSON.stringify({ route }),
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  if (
    issued.response.status !== 201 ||
    typeof issued.body.websocketUrl !== "string" ||
    typeof issued.body.ticket !== "string" ||
    new URL(issued.body.websocketUrl).searchParams.get("ticket") !==
      issued.body.ticket
  ) {
    throw new Error("Gateway did not issue a bounded WebSocket ticket");
  }

  const messages = await consumeFixtureWebSocket(issued.body.websocketUrl);
  const [ready, echo] = messages;
  if (
    ready?.assignmentId !== assignmentId ||
    ready?.route !== route ||
    ready?.sequence !== 1 ||
    ready?.type !== "fixture.ready" ||
    ready?.upstream !== "tuttid" ||
    Object.keys(ready).sort().join(",") !==
      "assignmentId,route,sequence,type,upstream" ||
    echo?.assignmentId !== assignmentId ||
    echo?.route !== route ||
    echo?.sequence !== 2 ||
    echo?.type !== "fixture.echo" ||
    echo?.upstream !== "tuttid" ||
    Object.keys(echo).sort().join(",") !==
      "assignmentId,route,sequence,type,upstream"
  ) {
    throw new Error("Gateway WebSocket proxy escaped its fixed scope");
  }
  await expectFixtureWebSocketRejection(issued.body.websocketUrl);
}

export async function checkPreviewProxyFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const gatewayBaseUrl = new URL(
    options.gatewayBaseUrl ?? defaultGatewayBaseUrl,
  );
  const token = requireSafeBearerToken(
    options.bearerToken ?? "fixture",
    "preview bearer token",
  );
  const resolveUrl = new URL(
    `/api/v1/assignments/${assignmentId}/preview-url`,
    gatewayBaseUrl,
  );
  const resolved = await fetchJson(resolveUrl, {
    body: JSON.stringify({ path: "", port: 4173 }),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  if (
    resolved.response.status !== 201 ||
    typeof resolved.body?.url !== "string" ||
    typeof resolved.body?.expiresAt !== "string"
  ) {
    throw new Error("Gateway did not issue a bounded preview URL");
  }
  const previewUrl = new URL(resolved.body.url);
  if (
    previewUrl.origin !== gatewayBaseUrl.origin ||
    !previewUrl.pathname.startsWith(`/preview/${assignmentId}/port/4173/`) ||
    !previewUrl.searchParams.has("ticket")
  ) {
    throw new Error("Gateway preview URL escaped its assignment prefix");
  }
  const page = await fetch(previewUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const pageBody = await page.text();
  const cookie = page.headers.get("set-cookie") ?? "";
  if (
    page.status !== 200 ||
    !pageBody.includes("Tutti Sandbox Preview") ||
    !cookie.includes("tutti-preview-ticket=")
  ) {
    throw new Error("Gateway preview proxy did not serve the assignment page");
  }
  const asset = await fetch(
    new URL(`/preview/${assignmentId}/port/4173/assets/app.js`, gatewayBaseUrl),
    {
      headers: { Cookie: cookie.split(";")[0] },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (
    asset.status !== 200 ||
    !(await asset.text()).includes("Remote localhost preview")
  ) {
    throw new Error("Gateway preview proxy did not retain its scoped ticket");
  }
  const previewSocketTicket = await fetchJson(resolveUrl, {
    body: JSON.stringify({ path: "ws", port: 4173 }),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  const previewSocketUrl = new URL(previewSocketTicket.body.url);
  previewSocketUrl.protocol = previewSocketUrl.protocol === "https:" ? "wss:" : "ws:";
  const previewMessage = await consumePreviewWebSocket(previewSocketUrl);
  if (
    previewMessage?.type !== "preview.ready" ||
    previewMessage?.source !== "preview-fixture"
  ) {
    throw new Error("Gateway preview WebSocket escaped its runner dispatch");
  }
  const denied = await fetch(
    new URL(`/preview/${assignmentId}/port/4173/`, gatewayBaseUrl),
    { redirect: "error", signal: AbortSignal.timeout(5_000) },
  );
  if (denied.status !== 401) {
    throw new Error("Gateway preview proxy accepted a missing ticket");
  }
  const unavailable = await fetchJson(resolveUrl, {
    body: JSON.stringify({ path: "", port: 4174 }),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  if (unavailable.response.status !== 201) {
    throw new Error("Gateway did not issue a second preview port ticket");
  }
  const unavailablePage = await fetch(unavailable.body.url, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (unavailablePage.status !== 502) {
    throw new Error(
      "Gateway preview dispatch ignored the requested assignment port",
    );
  }
  await fetch(
    new URL(
      `/api/v1/assignments/${assignmentId}/desktop-session`,
      gatewayBaseUrl,
    ),
    {
      headers: { Authorization: `Bearer ${token}` },
      method: "DELETE",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const revoked = await fetch(previewUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (revoked.status !== 401) {
    throw new Error("Gateway did not revoke preview tickets with the session");
  }
}

export async function checkLlmProxyFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const gatewayBearerToken = requireSafeBearerToken(
    options.gatewayBearerToken ?? "fixture",
    "gatewayBearerToken",
  );
  const gatewayBaseUrl = new URL(
    options.gatewayBaseUrl ?? defaultGatewayBaseUrl,
  );
  const proxyBaseUrl = new URL(options.proxyBaseUrl ?? "http://localhost:8085");
  const promptCanary = "prompt-canary-must-not-return";
  const exchange = await fetchJson(
    new URL(`/api/v1/assignments/${assignmentId}/llm-token`, gatewayBaseUrl),
    {
      body: "{}",
      headers: {
        Authorization: `Bearer ${gatewayBearerToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  if (
    exchange.response.status !== 201 ||
    exchange.body.tokenType !== "Bearer" ||
    typeof exchange.body.token !== "string" ||
    exchange.body.token.split(".").length !== 2
  ) {
    throw new Error("Gateway did not exchange a bounded LLM token");
  }
  const assignmentToken = exchange.body.token;
  const request = (path, body, token = assignmentToken) =>
    fetch(new URL(path, proxyBaseUrl), {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });

  const denied = await request(`/assignments/${assignmentId}/v1/responses`, {
    input: promptCanary,
    model: "forbidden-model",
    stream: true,
  });
  if (
    denied.status !== 403 ||
    (await denied.json()).error !== "model_not_allowed"
  ) {
    throw new Error("LLM proxy accepted a denied model");
  }

  const responses = await request(`/assignments/${assignmentId}/v1/responses`, {
    input: promptCanary,
    include: ["reasoning.encrypted_content"],
    instructions: "Return a concise answer.",
    model: "codex-sim",
    parallel_tool_calls: false,
    reasoning: { effort: "medium" },
    store: false,
    stream: true,
  });
  const responsesRequestId = responses.headers.get("x-request-id") ?? "";
  const responsesBody = await responses.text();
  if (
    responses.status !== 200 ||
    !/^responses-req-[a-f0-9]{24}$/u.test(responsesRequestId) ||
    !responsesBody.includes("response.output_text.delta") ||
    responsesBody.includes(promptCanary)
  ) {
    throw new Error("LLM proxy returned an invalid Responses stream");
  }

  const messages = await request(`/assignments/${assignmentId}/v1/messages`, {
    max_tokens: 64,
    messages: [{ content: promptCanary, role: "user" }],
    model: "claude-sim",
    system: "Return a concise answer.",
    temperature: 0,
    tools: [],
    stream: true,
  });
  const messagesRequestId = messages.headers.get("request-id") ?? "";
  const messagesBody = await messages.text();
  if (
    messages.status !== 200 ||
    !/^messages-req-[a-f0-9]{24}$/u.test(messagesRequestId) ||
    !messagesBody.includes("content_block_delta") ||
    messagesBody.includes(promptCanary)
  ) {
    throw new Error("LLM proxy returned an invalid Messages stream");
  }

  const foreign = await request("/assignments/assignment-other/v1/responses", {
    input: promptCanary,
    model: "codex-sim",
    stream: true,
  });
  if (foreign.status !== 403) {
    throw new Error("LLM proxy accepted a foreign assignment");
  }
  const tamperedToken = `${assignmentToken.slice(0, -1)}${assignmentToken.endsWith("A") ? "B" : "A"}`;
  const tampered = await request(
    `/assignments/${assignmentId}/v1/responses`,
    { input: promptCanary, model: "codex-sim", stream: true },
    tamperedToken,
  );
  if (tampered.status !== 401) {
    throw new Error("LLM proxy accepted a tampered assignment token");
  }

  if (options.expiryDelayMs !== undefined) {
    if (
      !Number.isSafeInteger(options.expiryDelayMs) ||
      options.expiryDelayMs < 100 ||
      options.expiryDelayMs > 5_000
    ) {
      throw new Error("LLM expiry delay is invalid");
    }
    await new Promise((resolveWait) =>
      setTimeout(resolveWait, options.expiryDelayMs),
    );
    const expired = await request(`/assignments/${assignmentId}/v1/responses`, {
      input: promptCanary,
      model: "codex-sim",
      stream: true,
    });
    const expiredBody = await expired.json();
    if (
      expired.status !== 401 ||
      expiredBody.error !== "assignment_token_expired"
    ) {
      throw new Error("LLM proxy accepted an expired assignment token");
    }
  }

  return {
    messagesRequestId,
    responsesRequestId,
    sensitiveCanaries: [assignmentToken, promptCanary],
  };
}

export async function checkOutputPromotionFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-local-demo";
  const gatewayBaseUrl = new URL(
    options.gatewayBaseUrl ?? defaultGatewayBaseUrl,
  );
  const userToken = requireSafeBearerToken(
    options.userToken ?? "fixture",
    "output promotion user token",
  );
  const adminToken = requireSafeBearerToken(
    options.adminToken ?? "fixture-admin-token",
    "output promotion admin token",
  );
  const requestKey = `compose-promotion-request-${randomUUID()}`;
  const requestUrl = new URL(
    `/api/v1/assignments/${assignmentId}/output-promotions`,
    gatewayBaseUrl,
  );
  const promotionRequest = {
    assignmentId,
    contentSha256: `sha256:${"a".repeat(64)}`,
    correlation: { correlationId: `compose-promotion-${randomUUID()}` },
    expectedAssignmentVersion: 1,
    idempotencyKey: requestKey,
    outputPath: `/workspace/outputs/${assignmentId}/compose-result.json`,
  };
  const post = (url, token, body, idempotencyKey) =>
    fetchJson(url, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      method: "POST",
    });

  const requested = await post(
    requestUrl,
    userToken,
    promotionRequest,
    requestKey,
  );
  if (
    requested.response.status !== 201 ||
    requested.body.promotion?.status !== "requested" ||
    requested.body.receipt?.operation !== "output-promotion-request" ||
    requested.body.receipt?.outcome !== "applied" ||
    requested.body.promotion?.auditRecordId !==
      requested.body.receipt?.auditRecordId
  ) {
    throw new Error("Gateway did not create a bound output promotion");
  }
  const replayed = await post(
    requestUrl,
    userToken,
    promotionRequest,
    requestKey,
  );
  if (
    replayed.response.status !== 200 ||
    replayed.body.receipt?.outcome !== "replayed" ||
    replayed.body.promotion?.id !== requested.body.promotion.id ||
    replayed.body.receipt?.auditRecordId !==
      requested.body.receipt.auditRecordId
  ) {
    throw new Error("Gateway did not replay the output promotion");
  }

  const decisionKey = `compose-promotion-decision-${randomUUID()}`;
  const decisionUrl = new URL(
    `${requestUrl.pathname}/${requested.body.promotion.id}/decision`,
    gatewayBaseUrl,
  );
  const decision = {
    assignmentId,
    correlation: { correlationId: `compose-decision-${randomUUID()}` },
    decision: "approve",
    expectedVersion: 1,
    idempotencyKey: decisionKey,
    promotionId: requested.body.promotion.id,
  };
  const denied = await post(decisionUrl, userToken, decision, decisionKey);
  if (denied.response.status !== 403) {
    throw new Error("Gateway allowed the assignment user to approve output");
  }
  const approved = await post(decisionUrl, adminToken, decision, decisionKey);
  if (
    approved.response.status !== 200 ||
    approved.body.promotion?.status !== "approved" ||
    approved.body.promotion?.version !== 2 ||
    approved.body.receipt?.operation !== "output-promotion-decision" ||
    typeof approved.body.promotion?.targetDatasetVersion !== "string"
  ) {
    throw new Error("Gateway did not approve the output promotion");
  }

  const audit = await post(
    new URL(`/api/v1/assignments/${assignmentId}/audit/query`, gatewayBaseUrl),
    adminToken,
    { assignmentId, categories: ["output-promotion"], limit: 10 },
  );
  const auditText = JSON.stringify(audit.body);
  if (
    audit.response.status !== 200 ||
    audit.body.records?.length !== 2 ||
    audit.body.records[0]?.action !== "request" ||
    audit.body.records[1]?.action !== "approve" ||
    auditText.includes("compose-result.json") ||
    auditText.includes("sha256:")
  ) {
    throw new Error("Gateway output-promotion audit was not metadata-only");
  }
}

export async function checkAssignmentLifecycleFlow(options = {}) {
  const assignmentId = options.assignmentId ?? "assignment-lifecycle-demo";
  const gatewayBaseUrl = new URL(
    options.gatewayBaseUrl ?? defaultGatewayBaseUrl,
  );
  const bearerToken = requireSafeBearerToken(
    options.bearerToken ?? "fixture",
    "lifecycle bearer token",
  );
  const lifecycleUrl = new URL(
    `/api/v1/assignments/${assignmentId}/lifecycle`,
    gatewayBaseUrl,
  );
  const post = (body, idempotencyKey) =>
    fetchJson(lifecycleUrl, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      method: "POST",
    });
  const transitions = [
    ["provision", "draft", "provisioning"],
    ["mark-ready", "provisioning", "ready"],
    ["start", "ready", "running"],
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
    ["close", "running", "closed"],
    ["retain", "closed", "retained"],
    ["delete", "retained", "deleted"],
  ];
  let version = 0;
  for (const [
    index,
    [action, expectedState, targetState],
  ] of transitions.entries()) {
    const idempotencyKey = `compose-lifecycle-${action}-${randomUUID()}`;
    const body = {
      action,
      assignmentId,
      correlation: { correlationId: `compose-lifecycle-${randomUUID()}` },
      expectedState,
      expectedVersion: version,
      idempotencyKey,
    };
    const result = await post(body, idempotencyKey);
    if (
      result.response.status !== 201 ||
      result.body.assignment?.state !== targetState ||
      result.body.assignment?.version !== version + 1 ||
      result.body.receipt?.outcome !== "applied" ||
      result.body.receipt?.fromState !== expectedState ||
      result.body.receipt?.toState !== targetState
    ) {
      throw new Error(`Gateway lifecycle transition failed: ${action}`);
    }
    if (index === 0) {
      const replayed = await post(body, idempotencyKey);
      if (
        replayed.response.status !== 200 ||
        replayed.body.receipt?.outcome !== "replayed" ||
        replayed.body.assignment?.version !== 1
      ) {
        throw new Error("Gateway lifecycle did not replay the first mutation");
      }
      const staleKey = `compose-lifecycle-stale-${randomUUID()}`;
      const stale = await post({ ...body, idempotencyKey: staleKey }, staleKey);
      if (
        stale.response.status !== 409 ||
        stale.body.error !== "assignment_version_conflict"
      ) {
        throw new Error("Gateway lifecycle accepted a stale version");
      }
    }
    version += 1;
  }
  if (version !== 8)
    throw new Error("Gateway lifecycle ended at the wrong version");
}

export async function checkOidcPkceFlow(options = {}) {
  const oidcBaseUrl = new URL(options.oidcBaseUrl ?? "http://localhost:8081");
  if (!oidcBaseUrl.pathname.endsWith("/")) {
    oidcBaseUrl.pathname += "/";
  }
  const clientId = options.clientId ?? "tutti-enterprise-local";
  const redirectUri = options.redirectUri ?? "tutti-enterprise://callback";
  const verifier = "v".repeat(64);
  const challenge = createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  const authorizeUrl = new URL("oauth/authorize", oidcBaseUrl);
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: "smoke-nonce",
    redirect_uri: redirectUri,
    response_type: "code",
    state: "smoke-state",
  });
  const authorize = await fetch(authorizeUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
  });
  if (authorize.status !== 302) {
    throw new Error(`authorization returned ${authorize.status}`);
  }
  const redirectUrl = new URL(authorize.headers.get("location"));
  if (redirectUrl.searchParams.get("state") !== "smoke-state") {
    throw new Error("authorization state did not round-trip");
  }
  const code = redirectUrl.searchParams.get("code");
  if (!code) {
    throw new Error("authorization code is missing");
  }

  const tokenUrl = new URL("oauth/token", oidcBaseUrl);
  const createTokenBody = (codeVerifier) =>
    new URLSearchParams({
      client_id: clientId,
      code,
      code_verifier: codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    });
  const rejected = await fetchJson(tokenUrl, {
    body: createTokenBody("x".repeat(64)),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  if (
    rejected.response.status !== 400 ||
    rejected.body.error !== "invalid_grant"
  ) {
    throw new Error("OIDC accepted an invalid PKCE verifier");
  }

  const issued = await fetchJson(tokenUrl, {
    body: createTokenBody(verifier),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  if (issued.response.status !== 200) {
    throw new Error(`token exchange returned ${issued.response.status}`);
  }
  const jwks = await fetchJson(new URL(".well-known/jwks.json", oidcBaseUrl));
  const publicJwk = jwks.body.keys?.find((key) => key.kid === "sim-key-1");
  if (
    !publicJwk ||
    !verifyEs256Jwt(issued.body.access_token, publicJwk) ||
    !verifyEs256Jwt(issued.body.id_token, publicJwk)
  ) {
    throw new Error("OIDC token signature is invalid");
  }
  const idTokenPayload = decodeJwtPayload(issued.body.id_token);
  if (
    idTokenPayload.nonce !== "smoke-nonce" ||
    idTokenPayload.at_hash !==
      calculateAccessTokenHash(issued.body.access_token)
  ) {
    throw new Error("OIDC ID token binding is invalid");
  }

  const refreshBody = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: issued.body.refresh_token,
  });
  const refreshed = await fetchJson(tokenUrl, {
    body: refreshBody,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  if (
    refreshed.response.status !== 200 ||
    refreshed.body.refresh_token === issued.body.refresh_token
  ) {
    throw new Error("OIDC refresh token did not rotate");
  }
  const replay = await fetchJson(tokenUrl, {
    body: refreshBody,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  if (replay.response.status !== 400 || replay.body.error !== "invalid_grant") {
    throw new Error("OIDC accepted a rotated refresh token");
  }
}

function readSimulationPort(value, label) {
  if (typeof value !== "string" || !/^\d{1,5}$/u.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) {
    throw new Error(`${label} is invalid`);
  }
  return parsed;
}

async function main() {
  let failures = 0;
  for (const check of checks) {
    try {
      const body = await curl(check.url);
      if (check.expect && !body.includes(check.expect)) {
        console.error(
          `FAIL ${check.name}: expected ${check.expect}, got ${body}`,
        );
        failures += 1;
      } else {
        console.log(`PASS ${check.name}`);
      }
    } catch (error) {
      console.error(`FAIL ${check.name}: ${error.message}`);
      failures += 1;
    }
  }

  try {
    const assignment = await curl(
      `${defaultGatewayBaseUrl}/api/v1/assignments/assignment-local-demo`,
      {
        auth: "fixture",
      },
    );
    const parsed = JSON.parse(assignment);
    if (
      parsed.assignmentId !== "assignment-local-demo" ||
      Object.hasOwn(parsed, "oidcSubject")
    ) {
      throw new Error("unexpected assignment response");
    }
    const bootstrap = JSON.parse(
      await curl(`${defaultGatewayBaseUrl}/api/v1/desktop/bootstrap`, {
        auth: "fixture",
      }),
    );
    const apiBaseUrl = `${defaultGatewayBaseUrl}/api/v1/assignments/assignment-local-demo`;
    if (
      bootstrap.assignmentId !== "assignment-local-demo" ||
      bootstrap.apiBaseUrl !== apiBaseUrl ||
      bootstrap.wsTicketUrl !== `${apiBaseUrl}/ws-ticket-v1` ||
      bootstrap.previewBaseUrl !==
        `${defaultGatewayBaseUrl}/preview/assignment-local-demo/` ||
      bootstrap.schemaVersion !== 1 ||
      Object.hasOwn(bootstrap, "oidcSubject") ||
      Object.hasOwn(bootstrap, "assignmentRoot")
    ) {
      throw new Error("unexpected desktop bootstrap response");
    }
    console.log("PASS subject-bound desktop bootstrap with bearer token");
  } catch (error) {
    console.error(`FAIL assignment resolution: ${error.message}`);
    failures += 1;
  }

  try {
    await checkPreviewProxyFlow();
    console.log(
      "PASS assignment localhost preview ticket, runner port-aware HTTP/WS dispatch, cookie scope, and revocation",
    );
  } catch (error) {
    console.error(`FAIL localhost preview flow: ${error.message}`);
    failures += 1;
  }

  try {
    await Promise.all([
      checkGatewayWebSocketFlow({ route: "events" }),
      checkGatewayWebSocketFlow({ route: "terminal" }),
    ]);
    console.log(
      "PASS assignment-scoped event/terminal WebSocket frames and ticket replay rejection",
    );
  } catch (error) {
    console.error(`FAIL Gateway WebSocket flow: ${error.message}`);
    failures += 1;
  }

  try {
    await checkRunnerDockerFlow();
    console.log(
      "PASS runner starts one restricted Docker child and retains an exited tombstone",
    );
  } catch (error) {
    console.error(`FAIL runner Docker flow: ${error.message}`);
    failures += 1;
  }

  try {
    await checkLlmProxyFlow();
    console.log(
      "PASS Gateway short-token exchange and synthetic Responses/Messages streams",
    );
  } catch (error) {
    console.error(`FAIL LLM proxy flow: ${error.message}`);
    failures += 1;
  }

  try {
    const idempotencyKey = `compose-smoke-mr-ensure-${randomUUID()}`;
    const ensure = () =>
      fetchJson(
        `${defaultGatewayBaseUrl}/api/v1/assignments/assignment-local-demo/merge-request/ensure`,
        {
          body: JSON.stringify({
            assignmentId: "assignment-local-demo",
            correlation: {
              correlationId: `compose-smoke-mr-${idempotencyKey}`,
            },
            idempotencyKey,
          }),
          headers: {
            Authorization: "Bearer fixture",
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          method: "POST",
        },
      );
    const ensured = await ensure();
    if (
      ensured.response.status !== 201 ||
      ensured.body.projection?.assignmentId !== "assignment-local-demo" ||
      ensured.body.projection?.sourceBranch !==
        "sandbox/intern-local/assignment-local-demo" ||
      ensured.body.projection?.targetBranch !== "main" ||
      ensured.body.receipt?.operation !== "merge-request-ensure" ||
      ensured.body.receipt?.outcome !== "applied" ||
      ensured.body.projection?.auditRecordId !==
        ensured.body.receipt?.auditRecordId
    ) {
      throw new Error("unexpected merge-request ensure response");
    }
    const replayed = await ensure();
    if (
      replayed.response.status !== 200 ||
      replayed.body.receipt?.outcome !== "replayed" ||
      replayed.body.projection?.sourceRevision !==
        ensured.body.projection.sourceRevision ||
      replayed.body.receipt?.auditRecordId !==
        ensured.body.receipt.auditRecordId
    ) {
      throw new Error("merge-request ensure did not replay idempotently");
    }
    console.log(
      "PASS Gateway service-authenticated fixed MR ensure and replay",
    );
  } catch (error) {
    console.error(`FAIL merge-request ensure: ${error.message}`);
    failures += 1;
  }

  try {
    await checkOutputPromotionFlow();
    console.log(
      "PASS assignment output promotion, manager approval, replay, and metadata-only audit",
    );
  } catch (error) {
    console.error(`FAIL output promotion flow: ${error.message}`);
    failures += 1;
  }

  try {
    await checkAssignmentLifecycleFlow();
    console.log(
      "PASS assignment lifecycle state machine, CAS conflict, and replay",
    );
  } catch (error) {
    console.error(`FAIL assignment lifecycle flow: ${error.message}`);
    failures += 1;
  }

  try {
    await checkGitSmartHttpFlow({
      controlPlaneEnvelope: true,
      mergeRequestBearerToken: "fixture",
      mergeRequestEnsureUrl: `${defaultGatewayBaseUrl}/api/v1/assignments/assignment-local-demo/merge-request/ensure`,
    });
    console.log(
      "PASS authenticated Smart HTTP sandbox push, branch guards, and Gateway MR binding",
    );
  } catch (error) {
    console.error(`FAIL Git Smart HTTP flow: ${error.message}`);
    failures += 1;
  }

  try {
    await checkOidcPkceFlow();
    console.log(
      "PASS OIDC Authorization Code + S256 PKCE and refresh rotation",
    );
  } catch (error) {
    console.error(`FAIL OIDC PKCE flow: ${error.message}`);
    failures += 1;
  }

  try {
    const unauthenticated = await fetch(
      `${defaultGatewayBaseUrl}/api/v1/assignments/assignment-local-demo`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (unauthenticated.status !== 401) {
      throw new Error(`expected 401, got ${unauthenticated.status}`);
    }
    console.log("PASS gateway rejects a missing bearer token");
  } catch (error) {
    console.error(`FAIL gateway bearer rejection: ${error.message}`);
    failures += 1;
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

const entryPath = process.argv[1];
if (entryPath && pathToFileURL(resolve(entryPath)).href === import.meta.url) {
  void main().catch((error) => {
    console.error(`FAIL simulation smoke: ${error.message}`);
    process.exitCode = 1;
  });
}
