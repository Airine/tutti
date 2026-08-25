#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const namespace = process.env.TUTTI_SANDBOX_NAMESPACE ?? "tutti-sandbox-v1";
const localPort = readPort(
  process.env.TUTTI_SANDBOX_RESTART_VERIFY_PORT ?? "28080",
);
const baseUrl = `http://127.0.0.1:${localPort}`;
const assignmentId = "assignment-local-demo";
const idempotencyKey = `restart-${randomUUID()}`;
const requestBody = {
  assignmentId,
  correlation: { correlationId: `restart-${randomUUID()}` },
  idempotencyKey,
};

const bearerToken = await readSecretValue(
  "tutti-sandbox-runtime",
  "gateway-user-bearer",
);

const first = await withGatewayForward(() => ensureMergeRequest(201));

for (const deployment of ["control-plane", "gateway"]) {
  await execFileAsync(
    "kubectl",
    [
      "--namespace",
      namespace,
      "rollout",
      "restart",
      `deployment/${deployment}`,
    ],
    { encoding: "utf8" },
  );
  await execFileAsync(
    "kubectl",
    [
      "--namespace",
      namespace,
      "rollout",
      "status",
      `deployment/${deployment}`,
      "--timeout=3m",
    ],
    { encoding: "utf8" },
  );
}

const replay = await withGatewayForward(() => ensureMergeRequest(200));
if (
  first.receipt?.outcome !== "applied" ||
  replay.receipt?.outcome !== "replayed" ||
  replay.receipt?.auditRecordId !== first.receipt?.auditRecordId ||
  replay.projection?.sourceRevision !== first.projection?.sourceRevision ||
  replay.projection?.webUrl !== first.projection?.webUrl
) {
  throw new Error("Gateway restart did not replay the persisted MR receipt");
}

console.log(
  "PASS control-plane and Gateway restarts replay the persisted MR receipt without changing its audit identity",
);

async function ensureMergeRequest(expectedStatus) {
  const response = await fetch(
    `${baseUrl}/api/v1/assignments/${assignmentId}/merge-request/ensure`,
    {
      body: JSON.stringify(requestBody),
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  const body = await response.json();
  if (response.status !== expectedStatus) {
    throw new Error(
      `unexpected MR ensure status ${response.status}: ${body.error ?? "unknown"}`,
    );
  }
  return body;
}

async function withGatewayForward(callback) {
  const child = spawn(
    "kubectl",
    [
      "--namespace",
      namespace,
      "port-forward",
      "service/gateway",
      `${localPort}:8080`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4_096);
  });
  try {
    await waitForGateway(child);
    return await callback();
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr}` : ""}`,
    );
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("close", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

async function waitForGateway(child) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error("Gateway port-forward exited before becoming ready");
    }
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
    } catch {
      // Port-forward startup races are expected.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Gateway port-forward did not become ready");
}

async function readSecretValue(secretName, key) {
  const { stdout } = await execFileAsync(
    "kubectl",
    [
      "--namespace",
      namespace,
      "get",
      "secret",
      secretName,
      "--output",
      `jsonpath={.data.${key}}`,
    ],
    { encoding: "utf8", maxBuffer: 4_096 },
  );
  const value = Buffer.from(stdout, "base64").toString("utf8");
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Gateway bearer secret");
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) {
    throw new Error("invalid restart verification port");
  }
  const port = Number(value);
  if (port < 1_024 || port > 65_535) {
    throw new Error("invalid restart verification port");
  }
  return port;
}
