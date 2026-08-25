import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";

import {
  assertAssignmentTokenExchangeScope,
  decodeAssignmentTokenExchangeError
} from "./new-api-contract.mjs";

const exchangePath = "/internal/v1/assignment-token-exchange";
const requestTimeoutMs = 30_000;
const exchangeTimeoutMs = 5_000;
const maximumExchangeResponseBytes = 32 * 1024;
const expectedNewAPIOrigin = "https://api.singularity-x.ai:9443";
const expectedExchangeOrigin =
  "https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443";

/**
 * Reads the only supported production routing. Returning null deliberately
 * preserves the synthetic reference fixture unless every mTLS input is set.
 */
export function readNewAPIForwarderConfig(environment = process.env) {
  const values = [
    "NEW_API_BASE_URL",
    "NEW_API_EXCHANGE_URL",
    "NEW_API_MTLS_CA_FILE",
    "NEW_API_MTLS_CERT_FILE",
    "NEW_API_MTLS_KEY_FILE",
    "NEW_API_RUNTIME_SESSION_ID"
  ].map((name) => [name, environment[name]?.trim() ?? ""]);
  if (values.every(([, value]) => value === "")) return null;
  if (values.some(([, value]) => value === "")) {
    throw new Error("incomplete New API LLM proxy configuration");
  }
  const configured = Object.fromEntries(values);
  if (
    configured.NEW_API_BASE_URL !== expectedNewAPIOrigin ||
    configured.NEW_API_EXCHANGE_URL !== expectedExchangeOrigin
  ) {
    throw new Error("New API LLM proxy origin is not approved");
  }
  const tls = {
    ca: readPrivateTLSFile(configured.NEW_API_MTLS_CA_FILE),
    cert: readPrivateTLSFile(configured.NEW_API_MTLS_CERT_FILE),
    key: readPrivateTLSFile(configured.NEW_API_MTLS_KEY_FILE),
    minVersion: "TLSv1.3"
  };
  return Object.freeze({
    apiOrigin: new URL(configured.NEW_API_BASE_URL),
    assignmentId: readAssignmentId(environment.ASSIGNMENT_ID),
    exchangeOrigin: new URL(configured.NEW_API_EXCHANGE_URL),
    runtimeSessionId: readRuntimeSessionId(
      configured.NEW_API_RUNTIME_SESSION_ID
    ),
    tls
  });
}

export function createNewAPIForwarder(config, { request = httpsRequest } = {}) {
  if (config === null) return null;
  return Object.freeze({
    async forward({ clientRequest, clientResponse, input, protocol }) {
      const token = await exchangeAssignmentToken(
        config,
        protocol,
        input.model,
        request
      );
      return forwardRequest({
        clientRequest,
        clientResponse,
        config,
        input,
        protocol,
        request,
        token
      });
    }
  });
}

async function exchangeAssignmentToken(config, protocol, model, request) {
  const correlationId = `llm-${randomBytes(16).toString("hex")}`;
  const exchangeRequest = {
    audience: "new-api",
    correlationId,
    requestedProtocols: [
      protocol === "responses" ? "openai-responses" : "anthropic-messages"
    ],
    schemaVersion: 1
  };
  const response = await requestJson({
    body: JSON.stringify(exchangeRequest),
    headers: { "Content-Type": "application/json" },
    origin: config.exchangeOrigin,
    path: exchangePath,
    request,
    timeoutMs: exchangeTimeoutMs,
    tls: config.tls
  });
  if (response.status !== 201) {
    let failure;
    try {
      failure = decodeAssignmentTokenExchangeError(JSON.parse(response.body));
    } catch {
      throw new Error("New API assignment exchange failed");
    }
    throw new NewAPIAssignmentExchangeError(failure.requestId);
  }
  let body;
  try {
    body = JSON.parse(response.body);
  } catch {
    throw new Error("New API assignment exchange returned malformed JSON");
  }
  return validateNewAPIExchangeResponse(
    body,
    config.assignmentId,
    config.runtimeSessionId,
    protocol,
    model,
    exchangeRequest
  );
}

export class NewAPIAssignmentExchangeError extends Error {
  constructor(requestId) {
    super("New API assignment exchange failed");
    this.name = "NewAPIAssignmentExchangeError";
    this.requestId = requestId;
  }
}

export function validateNewAPIExchangeResponse(
  body,
  assignmentId,
  runtimeSessionId,
  protocol,
  model,
  exchangeRequest = {
    audience: "new-api",
    correlationId: "llm-validation",
    requestedProtocols: [
      protocol === "responses" ? "openai-responses" : "anthropic-messages"
    ],
    schemaVersion: 1
  }
) {
  let response;
  try {
    response = assertAssignmentTokenExchangeScope({
      request: exchangeRequest,
      response: body
    });
  } catch {
    throw new Error("New API assignment exchange scope mismatch");
  }
  if (
    response.assignmentId !== assignmentId ||
    response.runtimeSessionId !== runtimeSessionId ||
    !response.allowedModels.includes(model)
  ) {
    throw new Error("New API assignment exchange scope mismatch");
  }
  return response.accessToken;
}

function forwardRequest({
  clientRequest,
  clientResponse,
  config,
  input,
  protocol,
  request,
  token
}) {
  const endpoint = new URL(
    protocol === "responses" ? "/v1/responses" : "/v1/messages",
    config.apiOrigin
  );
  const body = JSON.stringify(normalizeUpstreamInput(input, protocol));
  return new Promise((resolve, reject) => {
    const upstream = request(
      endpoint,
      {
        headers: upstreamHeaders(clientRequest.headers, body, token),
        method: "POST",
        rejectUnauthorized: true,
        timeout: requestTimeoutMs
      },
      (upstreamResponse) => {
        clientResponse.writeHead(
          upstreamResponse.statusCode ?? 502,
          safeResponseHeaders(upstreamResponse.headers)
        );
        upstreamResponse.pipe(clientResponse);
        upstreamResponse.once("error", reject);
        upstreamResponse.once("end", resolve);
      }
    );
    const abort = () => upstream.destroy();
    clientRequest.once("aborted", abort);
    clientResponse.once("close", abort);
    upstream.once("timeout", () =>
      upstream.destroy(new Error("New API request timed out"))
    );
    upstream.once("error", reject);
    upstream.end(body);
  });
}

function normalizeUpstreamInput(input, protocol) {
  if (protocol !== "responses" || input.max_output_tokens === undefined) {
    return input;
  }
  // New API's current Responses compatibility route rejects this otherwise
  // standard field. The short assignment token remains the authoritative
  // server-side output/quota bound, so omit the client hint at this hop.
  const { max_output_tokens: _maximumOutputTokens, ...normalized } = input;
  return normalized;
}

function upstreamHeaders(headers, body, token) {
  const result = {
    Accept: "text/event-stream",
    Authorization: `Bearer ${token}`,
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json"
  };
  for (const name of ["anthropic-version", "anthropic-beta"]) {
    const value = headers[name];
    if (typeof value === "string" && /^[A-Za-z0-9,._ -]{1,512}$/u.test(value)) {
      result[name] = value;
    }
  }
  return result;
}

function safeResponseHeaders(headers) {
  const result = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  for (const name of [
    "content-type",
    "request-id",
    "x-oneapi-request-id",
    "x-request-id"
  ]) {
    const value = headers[name];
    if (typeof value === "string" && value.length <= 512) result[name] = value;
  }
  return result;
}

function requestJson({ body, headers, origin, path, request, timeoutMs, tls }) {
  return new Promise((resolve, reject) => {
    const upstream = request(
      new URL(path, origin),
      {
        ...tls,
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        method: "POST",
        rejectUnauthorized: true,
        timeout: timeoutMs
      },
      async (response) => {
        const chunks = [];
        let bytes = 0;
        try {
          for await (const chunk of response) {
            bytes += chunk.length;
            if (bytes > maximumExchangeResponseBytes) {
              response.destroy();
              throw new Error(
                "New API assignment exchange response is too large"
              );
            }
            chunks.push(chunk);
          }
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            status: response.statusCode
          });
        } catch (error) {
          reject(error);
        }
      }
    );
    upstream.once("timeout", () =>
      upstream.destroy(new Error("New API exchange timed out"))
    );
    upstream.once("error", reject);
    upstream.end(body);
  });
}

function readPrivateTLSFile(path) {
  if (!path.startsWith("/") || path.includes("\0")) {
    throw new Error("New API mTLS file path is invalid");
  }
  const value = readFileSync(path);
  if (value.length === 0 || value.length > 1024 * 1024) {
    throw new Error("New API mTLS file is invalid");
  }
  return value;
}

function readAssignmentId(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)
  ) {
    throw new Error("New API assignment identity is invalid");
  }
  return value;
}

function readRuntimeSessionId(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)
  ) {
    throw new Error("New API runtime session identity is invalid");
  }
  return value;
}
