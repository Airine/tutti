#!/usr/bin/env node
import { randomUUID } from "node:crypto";

const assignmentId = process.env.ASSIGNMENT_ID ?? "assignment-local-demo";
const tuttidUrl = process.env.TUTTID_URL ?? "http://tuttid-full:4545";
const tuttidToken = process.env.TUTTID_TOKEN;
const provider = process.env.AGENT_PROVIDER ?? "codex";
const model = process.env.AGENT_MODEL ?? "gpt-5.5";
const prompt =
  process.env.AGENT_PROMPT ??
  "用一句简短的中文回答：一加一等于几？不要输出 TUTTI_AGENT_RUNTIME_OK。";

if (!tuttidToken) throw new Error("TUTTID_TOKEN is required");

const headers = {
  Authorization: `Bearer ${tuttidToken}`,
  "Content-Type": "application/json"
};
const sessionBaseUrl = `${tuttidUrl}/v1/workspaces/${encodeURIComponent(assignmentId)}/agent-sessions`;
const sessionId = randomUUID();

await requestJson(sessionBaseUrl, {
  body: JSON.stringify({
    agentSessionId: sessionId,
    agentTargetId: `local:${provider}`,
    cwd: "/workspace",
    initialContent: [{ type: "text", text: prompt }],
    model
  }),
  method: "POST"
});

try {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const [sessionBody, messagePage] = await Promise.all([
      requestJson(`${sessionBaseUrl}/${encodeURIComponent(sessionId)}`),
      requestJson(
        `${sessionBaseUrl}/${encodeURIComponent(sessionId)}/messages?order=asc&limit=100`
      )
    ]);
    const messages = Array.isArray(messagePage.messages)
      ? messagePage.messages
      : [];
    const completed = messages.find(
      (message) =>
        message?.role === "assistant" &&
        message?.status === "completed" &&
        typeof message?.payload?.content === "string"
    );
    if (completed) {
      const output = completed.payload.content.trim();
      if (!output || output === "TUTTI_AGENT_RUNTIME_OK") {
        throw new Error("Agent returned the synthetic fixture output");
      }
      process.stdout.write(
        `${JSON.stringify({ assignmentId, model, output, provider, sessionId, status: "ok" })}\n`
      );
      process.exit(0);
    }
    const status = sessionBody.session?.status;
    if (status === "failed" || status === "canceled") {
      throw new Error(
        `Agent session ended with ${status}: ${JSON.stringify(messages).slice(0, 4_096)}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error("Agent inference timed out");
} finally {
  await requestJson(`${sessionBaseUrl}/${encodeURIComponent(sessionId)}`, {
    method: "DELETE"
  }).catch(() => undefined);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers,
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `tuttid request failed with status ${response.status}: ${body.slice(0, 1_024)}`
    );
  }
  return body ? JSON.parse(body) : {};
}
