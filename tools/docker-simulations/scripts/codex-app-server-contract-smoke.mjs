#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const assignmentId = readIdentifier(
  process.env.ASSIGNMENT_ID ?? "assignment-local-demo",
);
const proxyBaseUrl = readUrl(
  process.env.LLM_PROXY_URL ?? "http://127.0.0.1:8085",
);
const exchangeToken = readServiceToken(
  process.env.LLM_TOKEN_EXCHANGE_TOKEN ?? "fixture-llm-exchange-token",
);
const binary = process.env.TUTTI_CODEX_BINARY ?? "codex";
const model = readModel(process.env.CODEX_MODEL ?? "gpt-5.5");
const home = join(
  tmpdir(),
  `tutti-codex-contract-${process.pid}-${Date.now().toString(36)}`,
);
const workspace = join(home, "workspace");
const codexHome = join(home, "codex");
const providerBaseUrl = `${proxyBaseUrl}/assignments/${assignmentId}/v1`;

await mkdir(workspace, { recursive: true });
await mkdir(codexHome, { recursive: true });

try {
  const assignmentToken = await exchangeAssignmentToken();
  const child = spawn(
    binary,
    [
      "app-server",
      "-c",
      'model_provider="tutti_sandbox"',
      "-c",
      'model_providers.tutti_sandbox.name="Tutti Sandbox"',
      "-c",
      `model_providers.tutti_sandbox.base_url=${JSON.stringify(providerBaseUrl)}`,
      "-c",
      'model_providers.tutti_sandbox.env_key="OPENAI_API_KEY"',
      "-c",
      'model_providers.tutti_sandbox.wire_api="responses"',
    ],
    {
      cwd: workspace,
      env: {
        HOME: home,
        CODEX_HOME: codexHome,
        OPENAI_API_KEY: assignmentToken,
        PATH: process.env.PATH,
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const protocol = createProtocol(child);
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    await protocol.call("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: {
        name: "tutti-codex-contract-smoke",
        title: "Tutti Enterprise",
        version: "0.1.0",
      },
    });
    child.stdin.write(
      `${JSON.stringify({ method: "initialized", params: {} })}\n`,
    );
    const thread = await protocol.call("thread/start", {
      approvalPolicy: "never",
      cwd: workspace,
      model,
      sandbox: "danger-full-access",
    });
    const threadId = thread?.thread?.id;
    if (typeof threadId !== "string" || threadId.length === 0) {
      throw new Error("thread/start did not return a thread id");
    }
    await protocol.call("turn/start", {
      approvalPolicy: "never",
      input: [
        {
          text: "Reply with exactly TUTTI_AGENT_RUNTIME_OK and do not use tools.",
          type: "text",
        },
      ],
      model,
      sandboxPolicy: { type: "dangerFullAccess" },
      threadId,
    });
    const completed = await protocol.completed;
    if (
      completed?.turn?.status !== "completed" ||
      !protocol.text.includes("synthetic-output")
    ) {
      throw new Error("Codex completed without the expected synthetic output");
    }
    process.stdout.write(
      `${JSON.stringify({
        assignmentId,
        model,
        provider: "tutti_sandbox",
        protocol: "responses_sse",
        status: "ok",
        text: protocol.text,
      })}\n`,
    );
  } finally {
    clearTimeout(timeout);
    child.kill("SIGTERM");
  }
} finally {
  await rm(home, { force: true, recursive: true });
}

function createProtocol(child) {
  let buffer = "";
  let nextId = 1;
  let completedResolve;
  let completedReject;
  const completed = new Promise((resolve, reject) => {
    completedResolve = resolve;
    completedReject = reject;
  });
  const waiters = new Map();
  const textParts = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    while (true) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        completedReject(new Error("Codex emitted invalid JSON-RPC"));
        return;
      }
      if (message.id !== undefined && waiters.has(String(message.id))) {
        const waiter = waiters.get(String(message.id));
        waiters.delete(String(message.id));
        if (message.error)
          waiter.reject(new Error("Codex JSON-RPC request failed"));
        else waiter.resolve(message.result);
        continue;
      }
      if (message.method === "turn/completed") completedResolve(message.params);
      if (message.method === "item/agentMessage/delta") {
        const delta = message.params?.delta;
        if (typeof delta === "string") textParts.push(delta);
      }
      if (message.id !== undefined && message.method) {
        child.stdin.write(
          `${JSON.stringify({ id: message.id, result: { decision: "decline" } })}\n`,
        );
      }
    }
  });
  child.once("error", () =>
    completedReject(new Error("Codex process failed to start")),
  );
  child.once("exit", (code) => {
    if (code !== 0)
      completedReject(new Error("Codex app-server exited before completion"));
  });
  return {
    completed,
    get text() {
      return textParts.join("");
    },
    call(method, params) {
      const id = nextId++;
      const result = new Promise((resolve, reject) => {
        waiters.set(String(id), { reject, resolve });
      });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      return result;
    },
  };
}

async function exchangeAssignmentToken() {
  const response = await fetch(
    `${proxyBaseUrl}/internal/v1/assignments/${assignmentId}/tokens`,
    {
      body: "{}",
      headers: {
        Authorization: `Bearer ${exchangeToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!response.ok) throw new Error("LLM token exchange failed");
  const body = await response.json();
  if (
    body?.assignmentId !== assignmentId ||
    body?.tokenType !== "Bearer" ||
    typeof body.token !== "string"
  ) {
    throw new Error("LLM token exchange returned an invalid token shape");
  }
  return body.token;
}

function readIdentifier(value) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)) {
    throw new Error("invalid ASSIGNMENT_ID");
  }
  return value;
}

function readUrl(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("invalid LLM_PROXY_URL");
  }
  return url.toString().replace(/\/$/u, "");
}

function readServiceToken(value) {
  if (!/^[A-Za-z0-9._~-]{20,256}$/u.test(value)) {
    throw new Error("invalid LLM_TOKEN_EXCHANGE_TOKEN");
  }
  return value;
}

function readModel(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw new Error("invalid CODEX_MODEL");
  }
  return value;
}
