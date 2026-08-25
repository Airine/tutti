#!/usr/bin/env node
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { URL } from "node:url";

import {
  createNewAPIForwarder,
  NewAPIAssignmentExchangeError,
  readNewAPIForwarderConfig
} from "./new-api-forward.mjs";

const port = readPort(process.env.PORT ?? "8085");
const assignmentId = readIdentifier(
  process.env.ASSIGNMENT_ID ?? "assignment-local-demo"
);
const tokenSecret = readTokenSecret(
  process.env.LLM_TOKEN_SECRET ?? "fixture-llm-token-secret-32-bytes"
);
const tokenExchangeSecret = readServiceToken(
  process.env.LLM_TOKEN_EXCHANGE_TOKEN ?? "fixture-llm-exchange-token"
);
const tokenTtlMs = readTokenTtl(process.env.LLM_TOKEN_TTL_MS ?? "30000");
const maximumRequestBodyBytes = 128 * 1024;
const maximumContentCharacters = 64 * 1024;
const maximumProtocolValueDepth = 16;
const syntheticOutput = "TUTTI_AGENT_RUNTIME_OK";
const modelsByProtocol = Object.freeze({
  messages: readModelAllowlist(process.env.LLM_MESSAGES_MODELS ?? "claude-sim"),
  responses: readModelAllowlist(process.env.LLM_RESPONSES_MODELS ?? "codex-sim")
});
const newApiForwarder = createNewAPIForwarder(readNewAPIForwarderConfig());

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(data);
}

function authorize(request, expectedAssignmentId) {
  const authorization = request.headers.authorization ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{20,1800}\.[A-Za-z0-9_-]{43})$/u.exec(
    authorization
  );
  if (!match) throw new HttpError(401, "missing_assignment_token");
  const claims = verifyToken(match[1]);
  if (claims.assignmentId !== expectedAssignmentId) {
    throw new HttpError(403, "assignment_token_scope_mismatch");
  }
}

function authorizeTokenExchange(request) {
  const authorization = request.headers.authorization ?? "";
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(authorization);
  if (!match) throw new HttpError(401, "missing_service_token");
  const actual = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(tokenExchangeSecret, "utf8");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(403, "invalid_service_token");
  }
}

function issueAssignmentToken(expectedAssignmentId) {
  const now = Date.now();
  const claims = {
    assignmentId: expectedAssignmentId,
    audience: "tutti-sim-llm-proxy",
    expiresAt: now + tokenTtlMs,
    issuedAt: now,
    tokenId: randomBytes(16).toString("hex")
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url"
  );
  const signature = createHmac("sha256", tokenSecret)
    .update(payload, "ascii")
    .digest("base64url");
  return {
    assignmentId: expectedAssignmentId,
    expiresAt: new Date(claims.expiresAt).toISOString(),
    token: `${payload}.${signature}`,
    tokenType: "Bearer"
  };
}

function verifyToken(token) {
  const [payload, encodedSignature] = token.split(".");
  const expectedSignature = createHmac("sha256", tokenSecret)
    .update(payload, "ascii")
    .digest();
  const signature = Buffer.from(encodedSignature, "base64url");
  if (
    signature.length !== expectedSignature.length ||
    signature.toString("base64url") !== encodedSignature ||
    !timingSafeEqual(signature, expectedSignature)
  ) {
    throw new HttpError(401, "invalid_assignment_token");
  }

  let claims;
  try {
    const decoded = Buffer.from(payload, "base64url");
    if (decoded.toString("base64url") !== payload || decoded.length > 1_024) {
      throw new Error("invalid token encoding");
    }
    claims = JSON.parse(decoded.toString("utf8"));
  } catch {
    throw new HttpError(401, "invalid_assignment_token");
  }
  if (
    claims === null ||
    typeof claims !== "object" ||
    Array.isArray(claims) ||
    Object.getPrototypeOf(claims) !== Object.prototype ||
    Object.keys(claims).sort().join(",") !==
      "assignmentId,audience,expiresAt,issuedAt,tokenId" ||
    claims.audience !== "tutti-sim-llm-proxy" ||
    !isIdentifier(claims.assignmentId) ||
    !Number.isSafeInteger(claims.issuedAt) ||
    !Number.isSafeInteger(claims.expiresAt) ||
    claims.expiresAt - claims.issuedAt < 100 ||
    claims.expiresAt - claims.issuedAt > 60_000 ||
    claims.issuedAt > Date.now() + 5_000 ||
    typeof claims.tokenId !== "string" ||
    !/^[a-f0-9]{32}$/u.test(claims.tokenId)
  ) {
    throw new HttpError(401, "invalid_assignment_token");
  }
  if (claims.expiresAt < Date.now()) {
    throw new HttpError(401, "assignment_token_expired");
  }
  return claims;
}

async function readProtocolRequest(request, protocol) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? ""
    )
  ) {
    throw new HttpError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumRequestBodyBytes) {
      tooLarge = true;
    } else {
      chunks.push(chunk);
    }
  }
  if (tooLarge) throw new HttpError(413, "request_too_large");
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype
  ) {
    throw new HttpError(400, "invalid_protocol_request");
  }
  if (
    typeof input.model !== "string" ||
    !modelsByProtocol[protocol].has(input.model)
  ) {
    throw new HttpError(403, "model_not_allowed");
  }
  if (input.stream !== true) {
    throw new HttpError(400, "stream_required");
  }
  if (protocol === "responses") validateResponsesRequest(input);
  else validateMessagesRequest(input);
  return input;
}

function validateResponsesRequest(input) {
  const allowedKeys = new Set([
    "client_metadata",
    "include",
    "input",
    "instructions",
    "max_output_tokens",
    "metadata",
    "model",
    "output_config",
    "parallel_tool_calls",
    "prompt_cache_key",
    "reasoning",
    "service_tier",
    "store",
    "stream",
    "temperature",
    "text",
    "tool_choice",
    "tools",
    "top_p",
    "truncation"
  ]);
  const failures = [];
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    failures.push("unknown_keys");
  }
  if (
    input.client_metadata !== undefined &&
    !isBoundedValue(input.client_metadata)
  )
    failures.push("client_metadata");
  if (!isRequiredBoundedValue(input.input)) failures.push("input");
  if (input.instructions !== undefined && !isBoundedString(input.instructions))
    failures.push("instructions");
  for (const key of [
    "include",
    "metadata",
    "reasoning",
    "text",
    "tool_choice",
    "tools"
  ]) {
    if (input[key] !== undefined && !isBoundedValue(input[key])) {
      failures.push(key);
    }
  }
  if (
    input.truncation !== undefined &&
    !["auto", "disabled"].includes(input.truncation)
  )
    failures.push("truncation");
  if (input.store !== undefined && typeof input.store !== "boolean") {
    failures.push("store");
  }
  if (
    input.parallel_tool_calls !== undefined &&
    typeof input.parallel_tool_calls !== "boolean"
  )
    failures.push("parallel_tool_calls");
  if (!optionalBoundedNumber(input.max_output_tokens, 1, 32_768)) {
    failures.push("max_output_tokens");
  }
  if (!optionalBoundedNumber(input.temperature, 0, 2)) {
    failures.push("temperature");
  }
  if (!optionalBoundedNumber(input.top_p, 0, 1)) failures.push("top_p");
  if (failures.length > 0) {
    console.warn(
      `[sim-llm-proxy] Responses request rejected keys=${Object.keys(input).sort().join(",")} failures=${failures.join(",")}`
    );
    throw new HttpError(400, "invalid_protocol_request");
  }
}

function validateMessagesRequest(input) {
  const allowedKeys = new Set([
    "max_tokens",
    "messages",
    "metadata",
    "model",
    "output_config",
    "stop_sequences",
    "stream",
    "system",
    "temperature",
    "thinking",
    "tool_choice",
    "tools",
    "top_k",
    "top_p"
  ]);
  const failures = [];
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    failures.push("unknown_keys");
  }
  if (
    !Number.isSafeInteger(input.max_tokens) ||
    input.max_tokens < 1 ||
    input.max_tokens > 32_768
  ) {
    failures.push("max_tokens");
  }
  if (
    !Array.isArray(input.messages) ||
    input.messages.length < 1 ||
    input.messages.length > 64
  ) {
    failures.push("messages");
  }
  for (const key of [
    "metadata",
    "output_config",
    "stop_sequences",
    "system",
    "thinking",
    "tool_choice",
    "tools"
  ]) {
    if (input[key] !== undefined && !isBoundedValue(input[key])) {
      failures.push(key);
    }
  }
  if (!optionalBoundedNumber(input.temperature, 0, 1)) {
    failures.push("temperature");
  }
  if (!optionalBoundedNumber(input.top_k, 0, 1_000)) {
    failures.push("top_k");
  }
  if (!optionalBoundedNumber(input.top_p, 0, 1)) failures.push("top_p");
  if (failures.length > 0) {
    console.warn(
      `[sim-llm-proxy] Messages request rejected keys=${Object.keys(input).sort().join(",")} failures=${failures.join(",")}`
    );
    throw new HttpError(400, "invalid_protocol_request");
  }
  for (const [index, message] of input.messages.entries()) {
    if (
      message === null ||
      typeof message !== "object" ||
      Array.isArray(message) ||
      Object.getPrototypeOf(message) !== Object.prototype ||
      !["assistant", "user"].includes(message.role) ||
      !isRequiredBoundedValue(message.content) ||
      Object.keys(message).some((key) => !["content", "role"].includes(key))
    ) {
      console.warn(
        `[sim-llm-proxy] Messages content rejected index=${index} keys=${message && typeof message === "object" && !Array.isArray(message) ? Object.keys(message).sort().join(",") : "non_object"}`
      );
      throw new HttpError(400, "invalid_protocol_request");
    }
  }
}

function optionalBoundedNumber(value, minimum, maximum) {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= minimum &&
      value <= maximum)
  );
}

function isBoundedString(value) {
  return typeof value === "string" && value.length <= maximumContentCharacters;
}

function isBoundedValue(value, depth = 0) {
  if (depth > maximumProtocolValueDepth) return false;
  if (typeof value === "string") {
    return isBoundedString(value);
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return (
      value.length <= 64 &&
      value.every((item) => isBoundedValue(item, depth + 1))
    );
  }
  if (
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length <= 64 &&
    keys.every(
      (key) =>
        /^[$A-Za-z0-9_.-]{1,128}$/u.test(key) &&
        isBoundedValue(value[key], depth + 1)
    )
  );
}

function isRequiredBoundedValue(value) {
  if (typeof value === "string")
    return value.length > 0 && isBoundedString(value);
  if (Array.isArray(value)) {
    return value.length > 0 && isBoundedValue(value);
  }
  if (value !== null && typeof value === "object") {
    return Object.keys(value).length > 0 && isBoundedValue(value);
  }
  return false;
}

function sendSyntheticStream(response, protocol) {
  const requestId = `${protocol}-req-${randomBytes(12).toString("hex")}`;
  const headers = {
    "Cache-Control": "no-store",
    Connection: "close",
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  };
  if (protocol === "responses") headers["x-request-id"] = requestId;
  else headers["request-id"] = requestId;
  response.writeHead(200, headers);
  if (protocol === "responses") {
    const itemId = `${requestId}-msg`;
    const responseInProgress = {
      id: requestId,
      model: "synthetic",
      object: "response",
      output: [],
      status: "in_progress"
    };
    const responseCompleted = {
      ...responseInProgress,
      output: [
        {
          content: [
            {
              annotations: [],
              text: syntheticOutput,
              type: "output_text"
            }
          ],
          id: itemId,
          role: "assistant",
          status: "completed",
          type: "message"
        }
      ],
      status: "completed"
    };
    writeSse(response, "response.created", {
      response: responseInProgress,
      type: "response.created"
    });
    writeSse(response, "response.output_item.added", {
      item: {
        content: [],
        id: itemId,
        role: "assistant",
        status: "in_progress",
        type: "message"
      },
      output_index: 0,
      type: "response.output_item.added"
    });
    writeSse(response, "response.content_part.added", {
      content_index: 0,
      item_id: itemId,
      output_index: 0,
      part: { annotations: [], text: "", type: "output_text" },
      type: "response.content_part.added"
    });
    writeSse(response, "response.output_text.delta", {
      content_index: 0,
      delta: syntheticOutput,
      item_id: itemId,
      output_index: 0,
      type: "response.output_text.delta"
    });
    writeSse(response, "response.output_text.done", {
      content_index: 0,
      item_id: itemId,
      output_index: 0,
      text: syntheticOutput,
      type: "response.output_text.done"
    });
    writeSse(response, "response.content_part.done", {
      content_index: 0,
      item_id: itemId,
      output_index: 0,
      part: {
        annotations: [],
        text: syntheticOutput,
        type: "output_text"
      },
      type: "response.content_part.done"
    });
    writeSse(response, "response.output_item.done", {
      item: responseCompleted.output[0],
      output_index: 0,
      type: "response.output_item.done"
    });
    writeSse(response, "response.completed", {
      response: responseCompleted,
      type: "response.completed"
    });
  } else {
    writeSse(response, "message_start", {
      message: {
        content: [],
        id: requestId,
        model: "synthetic",
        role: "assistant",
        stop_reason: null,
        stop_sequence: null,
        type: "message",
        usage: { input_tokens: 1, output_tokens: 0 }
      },
      type: "message_start"
    });
    writeSse(response, "content_block_start", {
      content_block: { text: "", type: "text" },
      index: 0,
      type: "content_block_start"
    });
    writeSse(response, "content_block_delta", {
      delta: { text: syntheticOutput, type: "text_delta" },
      index: 0,
      type: "content_block_delta"
    });
    writeSse(response, "content_block_stop", {
      index: 0,
      type: "content_block_stop"
    });
    writeSse(response, "message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      type: "message_delta",
      usage: { output_tokens: 1 }
    });
    writeSse(response, "message_stop", { type: "message_stop" });
  }
  response.end();
}

function writeSse(response, event, data) {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { status: "ok", scope: "tutti-sim-llm-proxy" });
      return;
    }
    const exchangeMatch =
      /^\/internal\/v1\/assignments\/([^/]+)\/tokens$/u.exec(url.pathname);
    if (request.method === "POST" && exchangeMatch && url.search === "") {
      authorizeTokenExchange(request);
      if (exchangeMatch[1] !== assignmentId) {
        throw new HttpError(403, "assignment_scope_mismatch");
      }
      await readEmptyJsonRequest(request);
      sendJson(response, 201, issueAssignmentToken(exchangeMatch[1]));
      return;
    }
    const match = /^\/assignments\/([^/]+)\/v1\/(responses|messages)$/u.exec(
      url.pathname
    );
    if (request.method !== "POST" || !match || url.search !== "") {
      throw new HttpError(404, "not_found");
    }
    authorize(request, match[1]);
    if (match[1] !== assignmentId) {
      throw new HttpError(403, "assignment_scope_mismatch");
    }
    const input = await readProtocolRequest(request, match[2]);
    if (newApiForwarder !== null) {
      await newApiForwarder.forward({
        clientRequest: request,
        clientResponse: response,
        input,
        protocol: match[2]
      });
      return;
    }
    sendSyntheticStream(response, match[2]);
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "llm_proxy_failed";
    if (error instanceof NewAPIAssignmentExchangeError) {
      response.setHeader("X-Tutti-Request-ID", error.requestId);
      sendJson(response, 502, {
        error: "llm_proxy_failed",
        requestId: error.requestId
      });
      return;
    }
    sendJson(response, status, { error: code });
  }
});

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-llm-proxy] listening on ${port}`);
});

function isIdentifier(value) {
  return (
    typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)
  );
}

function readIdentifier(value) {
  if (!isIdentifier(value)) throw new Error("invalid LLM proxy assignment");
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid LLM proxy port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) throw new Error("invalid LLM proxy port");
  return parsed;
}

function readTokenSecret(value) {
  if (!/^[A-Za-z0-9._~-]{32,128}$/u.test(value)) {
    throw new Error("invalid LLM token fixture secret");
  }
  return value;
}

function readServiceToken(value) {
  if (!/^[A-Za-z0-9._~-]{20,256}$/u.test(value)) {
    throw new Error("invalid LLM token exchange service token");
  }
  return value;
}

function readTokenTtl(value) {
  if (!/^\d{3,5}$/u.test(value)) throw new Error("invalid LLM token TTL");
  const parsed = Number(value);
  if (parsed < 1_000 || parsed > 60_000) {
    throw new Error("invalid LLM token TTL");
  }
  return parsed;
}

function readModelAllowlist(value) {
  const models = value.split(",");
  if (
    models.length < 1 ||
    models.length > 32 ||
    models.some(
      (model) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(model) ||
        model.trim() !== model
    ) ||
    new Set(models).size !== models.length
  ) {
    throw new Error("invalid LLM model allowlist");
  }
  return new Set(models);
}

async function readEmptyJsonRequest(request) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? ""
    )
  ) {
    throw new HttpError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 128) throw new HttpError(413, "request_too_large");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== 0
  ) {
    throw new HttpError(400, "invalid_token_request");
  }
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
