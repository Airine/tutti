#!/usr/bin/env node

import { pathToFileURL } from "node:url";

import { parseJsonSseStream } from "../../../scripts/new-api-contract-sse.mjs";

const assignmentId = "assignment-local-demo";
const proxyOrigin = new URL("http://127.0.0.1:18085/");
const openAIModel = "gpt-5.5";
const anthropicModel = "gpt-5.5";
const deniedModel = "model-not-authorized-by-assignment";
const maximumServiceTokenInputBytes = 4 * 1024;
const requestTimeoutMs = 120_000;

if (isMainModule()) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Live New API proxy smoke failed."}\n`
    );
    process.exitCode = 1;
  });
}

export async function main({
  fetchImpl = globalThis.fetch,
  stdin = process.stdin,
  stdout = process.stdout
} = {}) {
  const serviceToken = await readServiceToken(stdin);
  const result = await runLiveNewAPIProxySmoke({ fetchImpl, serviceToken });
  const serialized = JSON.stringify(result);
  requireCondition(
    !serialized.includes(serviceToken),
    "Smoke evidence leaked its service token."
  );
  stdout.write(`${serialized}\n`);
  return result;
}

export async function runLiveNewAPIProxySmoke({ fetchImpl, serviceToken }) {
  requireCondition(typeof fetchImpl === "function", "Fetch is unavailable.");
  requireCondition(
    validServiceToken(serviceToken),
    "Runtime service token is invalid."
  );

  const openAIStreaming = await checkOpenAIStreaming(fetchImpl, serviceToken);
  const openAICancellation = await checkOpenAICancellation(
    fetchImpl,
    serviceToken
  );
  const openAIToolCall = await checkOpenAIToolCall(fetchImpl, serviceToken);
  const anthropicStreaming = await checkAnthropicStreaming(
    fetchImpl,
    serviceToken
  );
  const anthropicToolCall = await checkAnthropicToolCall(
    fetchImpl,
    serviceToken
  );
  const modelAllowlist = await checkModelAllowlist(fetchImpl, serviceToken);

  return Object.freeze({
    assignmentId,
    contract: "tutti.assignment-vm.new-api-forwarding",
    modelAllowlist,
    protocols: {
      anthropicMessages: {
        streaming: anthropicStreaming,
        toolCall: anthropicToolCall
      },
      openAIResponses: {
        cancellation: openAICancellation,
        streaming: openAIStreaming,
        toolCall: openAIToolCall
      }
    },
    schemaVersion: 1,
    status: "passed"
  });
}

async function checkOpenAIToolCall(fetchImpl, serviceToken) {
  const response = await postProtocol(fetchImpl, serviceToken, "responses", {
    input: responsesInput(
      "Call the required synthetic contract tool exactly once."
    ),
    model: openAIModel,
    stream: true,
    tool_choice: { name: "contract_probe", type: "function" },
    tools: [
      {
        description: "Returns a synthetic transport-contract marker.",
        name: "contract_probe",
        parameters: {
          additionalProperties: false,
          properties: { marker: { type: "string" } },
          required: ["marker"],
          type: "object"
        },
        strict: true,
        type: "function"
      }
    ]
  });
  const requestId = requireUpstreamRequestId(response);
  requireEventStream(response);
  let completed = false;
  let toolCallObserved = false;
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (event.event === "response.completed") completed = true;
    const candidates = [
      event.value?.item,
      ...(Array.isArray(event.value?.response?.output)
        ? event.value.response.output
        : [])
    ];
    if (
      candidates.some(
        (item) =>
          item?.type === "function_call" && item.name === "contract_probe"
      )
    ) {
      toolCallObserved = true;
    }
    rejectOpenAITerminalFailure(event.event);
  }
  requireCondition(
    completed && toolCallObserved,
    "OpenAI tool-call contract failed."
  );
  return Object.freeze({ observed: true, requestId });
}

async function checkOpenAIStreaming(fetchImpl, serviceToken) {
  const response = await postProtocol(fetchImpl, serviceToken, "responses", {
    input: responsesInput(
      "Reply with a short synthetic acknowledgement for a transport contract test."
    ),
    model: openAIModel,
    stream: true
  });
  const requestId = requireUpstreamRequestId(response);
  requireEventStream(response);
  let created = false;
  let completed = false;
  let deltaCount = 0;
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (event.event === "response.created") created = true;
    if (
      event.event === "response.output_text.delta" &&
      typeof event.value.delta === "string" &&
      event.value.delta.length > 0
    ) {
      deltaCount += 1;
    }
    if (event.event === "response.completed") completed = true;
    rejectOpenAITerminalFailure(event.event);
  }
  requireCondition(
    created && completed && deltaCount > 0,
    "OpenAI stream contract failed."
  );
  return Object.freeze({ deltaCount, requestId });
}

async function checkOpenAICancellation(fetchImpl, serviceToken) {
  const controller = new AbortController();
  const response = await postProtocol(
    fetchImpl,
    serviceToken,
    "responses",
    {
      input: responsesInput(
        "Generate a long synthetic numbered sequence for a client cancellation transport test."
      ),
      model: openAIModel,
      stream: true
    },
    controller.signal
  );
  const requestId = requireUpstreamRequestId(response);
  requireEventStream(response);
  const iterator = parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      requireCondition(
        !next.done,
        "OpenAI cancellation stream ended before a delta."
      );
      const event = next.value;
      if (
        !event.ignored &&
        !event.done &&
        event.event === "response.output_text.delta" &&
        typeof event.value.delta === "string" &&
        event.value.delta.length > 0
      ) {
        controller.abort(
          new DOMException("Contract probe aborted", "AbortError")
        );
        break;
      }
      rejectOpenAITerminalFailure(event.event);
    }
    await expectAbort(iterator);
  } finally {
    await iterator.return?.();
  }
  return Object.freeze({ abortedAfterDelta: true, requestId });
}

async function checkAnthropicStreaming(fetchImpl, serviceToken) {
  const response = await postProtocol(fetchImpl, serviceToken, "messages", {
    max_tokens: 64,
    messages: [
      {
        content:
          "Reply with a short synthetic acknowledgement for a transport contract test.",
        role: "user"
      }
    ],
    model: anthropicModel,
    stream: true
  });
  const requestId = requireUpstreamRequestId(response);
  requireEventStream(response);
  let messageStart = false;
  let messageStop = false;
  let deltaCount = 0;
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (event.event === "message_start") messageStart = true;
    if (
      event.event === "content_block_delta" &&
      event.value.delta?.type === "text_delta" &&
      typeof event.value.delta.text === "string" &&
      event.value.delta.text.length > 0
    ) {
      deltaCount += 1;
    }
    if (event.event === "message_stop") messageStop = true;
    if (event.event === "error" || event.value?.type === "error") {
      throw new Error("Anthropic stream returned an error event.");
    }
  }
  requireCondition(
    messageStart && messageStop && deltaCount > 0,
    "Anthropic stream contract failed."
  );
  return Object.freeze({ deltaCount, requestId });
}

async function checkAnthropicToolCall(fetchImpl, serviceToken) {
  const response = await postProtocol(fetchImpl, serviceToken, "messages", {
    max_tokens: 128,
    messages: [
      {
        content: "Call the required synthetic contract tool exactly once.",
        role: "user"
      }
    ],
    model: anthropicModel,
    stream: true,
    tool_choice: { name: "contract_probe", type: "tool" },
    tools: [
      {
        description: "Returns a synthetic transport-contract marker.",
        input_schema: {
          additionalProperties: false,
          properties: { marker: { type: "string" } },
          required: ["marker"],
          type: "object"
        },
        name: "contract_probe"
      }
    ]
  });
  const requestId = requireUpstreamRequestId(response);
  requireEventStream(response);
  let messageStop = false;
  let toolCallObserved = false;
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (
      event.event === "content_block_start" &&
      event.value?.content_block?.type === "tool_use" &&
      event.value.content_block.name === "contract_probe"
    ) {
      toolCallObserved = true;
    }
    if (event.event === "message_stop") messageStop = true;
    if (event.event === "error" || event.value?.type === "error") {
      throw new Error("Anthropic tool-call stream returned an error event.");
    }
  }
  requireCondition(
    messageStop && toolCallObserved,
    "Anthropic tool-call contract failed."
  );
  return Object.freeze({ observed: true, requestId });
}

async function checkModelAllowlist(fetchImpl, serviceToken) {
  const response = await postProtocol(
    fetchImpl,
    serviceToken,
    "responses",
    {
      input: responsesInput("Synthetic denied-model policy probe."),
      model: deniedModel,
      stream: true
    },
    undefined,
    403
  );
  await response.body?.cancel();
  return Object.freeze({ deniedStatus: 403 });
}

function responsesInput(text) {
  return [
    {
      content: [{ text, type: "input_text" }],
      role: "user"
    }
  ];
}

async function postProtocol(
  fetchImpl,
  serviceToken,
  protocol,
  body,
  signal,
  expectedStatus = 200
) {
  const assignmentToken = await issueAssignmentToken(fetchImpl, serviceToken);
  const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
  const contractSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  let response;
  try {
    response = await fetchImpl(
      new URL(`assignments/${assignmentId}/v1/${protocol}`, proxyOrigin),
      {
        body: JSON.stringify(body),
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${assignmentToken}`,
          "Content-Type": "application/json",
          ...(protocol === "messages"
            ? { "anthropic-version": "2023-06-01" }
            : {})
        },
        method: "POST",
        redirect: "error",
        signal: contractSignal
      }
    );
  } catch {
    throw new Error(`Assignment VM ${protocol} request failed.`);
  }
  requireCondition(
    response instanceof Response,
    "Proxy returned an invalid response."
  );
  if (response.status !== expectedStatus) {
    throw new Error(
      `Assignment VM ${protocol} returned HTTP ${response.status} ` +
        `(error=${await readSafeFailureCode(response)}, ` +
        `requestId=${readSafeFailureRequestId(response)}).`
    );
  }
  Object.defineProperty(response, "contractSignal", {
    configurable: false,
    enumerable: false,
    value: contractSignal,
    writable: false
  });
  return response;
}

async function readSafeFailureCode(response) {
  const maximumBytes = 4 * 1024;
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength;
      if (bytes > maximumBytes) {
        return "oversized";
      }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const candidates = [
      typeof body?.error === "string" ? body.error : undefined,
      body?.error?.code,
      body?.error?.type,
      body?.code,
      body?.type
    ];
    return (
      candidates.find(
        (value) =>
          typeof value === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
      ) ?? "unknown"
    );
  } catch {
    return "unreadable";
  }
}

function readSafeFailureRequestId(response) {
  for (const name of [
    "x-oneapi-request-id",
    "x-request-id",
    "request-id",
    "x-tutti-request-id"
  ]) {
    const value = response.headers.get(name);
    if (
      typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
    ) {
      return value;
    }
  }
  return "none";
}

async function issueAssignmentToken(fetchImpl, serviceToken) {
  let response;
  try {
    response = await fetchImpl(
      new URL(`internal/v1/assignments/${assignmentId}/tokens`, proxyOrigin),
      {
        body: "{}",
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          "Content-Type": "application/json"
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000)
      }
    );
  } catch {
    throw new Error("Assignment VM token exchange request failed.");
  }
  requireCondition(
    response instanceof Response && response.status === 201,
    "Assignment VM token exchange was rejected."
  );
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error("Assignment VM token exchange returned malformed JSON.");
  }
  requireCondition(
    isPlainObject(body) &&
      Object.keys(body).sort().join(",") ===
        "assignmentId,expiresAt,token,tokenType" &&
      body.assignmentId === assignmentId &&
      body.tokenType === "Bearer" &&
      typeof body.token === "string" &&
      /^[A-Za-z0-9_-]{20,1800}\.[A-Za-z0-9_-]{43}$/u.test(body.token) &&
      Number.isFinite(Date.parse(body.expiresAt)),
    "Assignment VM token exchange scope is invalid."
  );
  return body.token;
}

function requireUpstreamRequestId(response) {
  const value = response.headers.get("x-oneapi-request-id");
  requireCondition(
    typeof value === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value),
    "Response did not contain a direct New API request ID."
  );
  return value;
}

function requireEventStream(response) {
  requireCondition(
    /^text\/event-stream(?:\s*;|$)/iu.test(
      response.headers.get("content-type") ?? ""
    ),
    "Proxy response is not an event stream."
  );
}

async function expectAbort(iterator) {
  try {
    await iterator.next();
  } catch (error) {
    requireCondition(
      error?.name === "AbortError",
      "Proxy cancellation failed."
    );
    return;
  }
  throw new Error("Proxy stream continued after cancellation.");
}

function rejectOpenAITerminalFailure(eventName) {
  if (
    eventName === "response.failed" ||
    eventName === "response.incomplete" ||
    eventName === "error"
  ) {
    throw new Error("OpenAI stream returned a terminal failure.");
  }
}

async function readServiceToken(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    requireCondition(
      bytes <= maximumServiceTokenInputBytes,
      "Runtime service token input is too large."
    );
    chunks.push(chunk);
  }
  const encoded = Buffer.concat(chunks).toString("ascii").trim();
  requireCondition(
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      encoded
    ),
    "Runtime service token encoding is invalid."
  );
  const decoded = Buffer.from(encoded, "base64");
  requireCondition(
    decoded.toString("base64") === encoded &&
      validServiceToken(decoded.toString("utf8")),
    "Runtime service token is invalid."
  );
  return decoded.toString("utf8");
}

function validServiceToken(value) {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{16,256}$/u.test(value);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function isMainModule() {
  return (
    Boolean(process.argv[1]) &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}
