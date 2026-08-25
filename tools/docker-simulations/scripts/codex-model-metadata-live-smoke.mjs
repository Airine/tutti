#!/usr/bin/env node
import { randomUUID } from "node:crypto";

const assignmentId = process.env.ASSIGNMENT_ID ?? "assignment-local-demo";
const tuttidUrl = process.env.TUTTID_URL ?? "http://tuttid-full:4545";
const tuttidToken = process.env.TUTTID_TOKEN;
const models = (process.env.CODEX_MODELS ?? "k3,deepseek-v4-pro")
  .split(",")
  .map((model) => model.trim())
  .filter(Boolean);

if (!tuttidToken) throw new Error("TUTTID_TOKEN is required");
if (models.length === 0) throw new Error("CODEX_MODELS must contain a model");

const headers = {
  Authorization: `Bearer ${tuttidToken}`,
  "Content-Type": "application/json"
};
const sessionBaseUrl = `${tuttidUrl}/v1/workspaces/${encodeURIComponent(assignmentId)}/agent-sessions`;
const results = [];

for (const model of models) {
  results.push(await runModel(model));
}

process.stdout.write(
  `${JSON.stringify({ assignmentId, results, status: "ok" })}\n`
);

async function runModel(model) {
  const sessionId = randomUUID();
  const created = await requestJson(sessionBaseUrl, {
    body: JSON.stringify({
      agentSessionId: sessionId,
      agentTargetId: "local:codex",
      cwd: "/workspace",
      initialContent: [
        {
          type: "text",
          text: "Reply with exactly TUTTI_AGENT_RUNTIME_OK and do not use tools."
        }
      ],
      model
    }),
    method: "POST"
  });
  if (created.session?.id !== sessionId) {
    throw new Error(`${model}: tuttid did not preserve the session ID`);
  }

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const [session, messagePage] = await Promise.all([
      requestJson(`${sessionBaseUrl}/${encodeURIComponent(sessionId)}`),
      requestJson(
        `${sessionBaseUrl}/${encodeURIComponent(sessionId)}/messages?order=asc&limit=100`
      )
    ]);
    const messages = Array.isArray(messagePage.messages)
      ? messagePage.messages
      : [];
    const serializedMessages = JSON.stringify(messages);
    if (/Model metadata for .* not found/u.test(serializedMessages)) {
      throw new Error(`${model}: Codex used fallback model metadata`);
    }
    if (session.session?.status === "failed") {
      throw new Error(`${model}: Codex session failed`);
    }
    const completed = messages.some(
      (message) =>
        message?.role === "assistant" &&
        message?.status === "completed" &&
        typeof message?.payload?.content === "string" &&
        message.payload.content.includes("TUTTI_AGENT_RUNTIME_OK")
    );
    if (completed) return { model, sessionId, status: "completed" };
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error(`${model}: Codex session timed out`);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers,
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    throw new Error(`tuttid request failed with status ${response.status}`);
  }
  return response.json();
}
