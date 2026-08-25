#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import {
  maxCredentialBytes,
  parseArguments,
  readCredentialFromStdin,
  safeCliError,
  usage
} from "./new-api-contract-cli.mjs";
import { ContractFailure } from "./new-api-contract-errors.mjs";
import { parseJsonSseStream } from "./new-api-contract-sse.mjs";

const anthropicVersion = "2023-06-01";
const defaultRequestTimeoutMs = 30_000;
const newApiOrigin = "https://api.singularity-x.ai:9443/";
const probeValue = "tutti-contract";
const toolName = "record_contract_probe";

export { readCredentialFromStdin };

if (isMainModule()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${safeCliError(error)}\n`);
    process.exitCode = 1;
  });
}

export async function main(
  argv,
  {
    clock = Date.now,
    fetchImpl = globalThis.fetch,
    stdin = process.stdin,
    stdout = process.stdout
  } = {}
) {
  const options = parseArguments(argv);
  if (options.help) {
    stdout.write(usage());
    return null;
  }
  const token = await readCredentialFromStdin(stdin);
  const result = await runNewApiContract(
    {
      anthropicModel: options.anthropicModel,
      baseUrl: newApiOrigin,
      deniedModel: options.deniedModel,
      openAIModel: options.openAIModel,
      token
    },
    { clock, fetchImpl }
  );
  const evidence = { ...result, credentialSource: "stdin" };
  stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}

export async function runNewApiContract(
  config,
  {
    clock = Date.now,
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = defaultRequestTimeoutMs
  } = {}
) {
  const validated = validateConfig(config, requestTimeoutMs);
  if (typeof fetchImpl !== "function") {
    throw new ContractFailure("invalid_fetch", "New API fetch is unavailable");
  }
  const startedAt = clock();
  const openAI = await runProtocolChecks({
    checks: [
      ["streaming", () => checkOpenAIStreaming(validated, fetchImpl)],
      ["toolCall", () => checkOpenAIToolCall(validated, fetchImpl)],
      ["cancellation", () => checkOpenAICancellation(validated, fetchImpl)],
      ["modelAllowlist", () => checkOpenAIAllowlist(validated, fetchImpl)]
    ],
    clock,
    model: validated.openAIModel,
    protocol: "openai-responses"
  });
  const anthropic = await runProtocolChecks({
    checks: [
      ["streaming", () => checkAnthropicStreaming(validated, fetchImpl)],
      ["toolCall", () => checkAnthropicToolCall(validated, fetchImpl)],
      ["cancellation", () => checkAnthropicCancellation(validated, fetchImpl)],
      ["modelAllowlist", () => checkAnthropicAllowlist(validated, fetchImpl)]
    ],
    clock,
    model: validated.anthropicModel,
    protocol: "anthropic-messages"
  });
  const finishedAt = clock();

  return {
    baseOrigin: validated.baseUrl.origin,
    contract: "tutti.new-api.dual-protocol",
    durationMs: boundedDuration(startedAt, finishedAt),
    protocols: {
      anthropicMessages: anthropic,
      openAIResponses: openAI
    },
    schemaVersion: 1,
    status: "passed"
  };
}

async function runProtocolChecks({ checks, clock, model, protocol }) {
  const result = { model };
  for (const [name, check] of checks) {
    const startedAt = clock();
    try {
      const details = await check();
      result[name] = {
        ...details,
        durationMs: boundedDuration(startedAt, clock()),
        passed: true
      };
    } catch (error) {
      if (error instanceof ContractFailure) {
        throw error.withContext(protocol, name);
      }
      throw new ContractFailure(
        "request_failed",
        `New API ${protocol} ${name} contract failed`,
        protocol,
        name
      );
    }
  }
  return result;
}

async function checkOpenAIStreaming(config, fetchImpl) {
  const response = await postOpenAI(
    config,
    fetchImpl,
    {
      input:
        "Reply with a short synthetic acknowledgement for a transport contract test.",
      max_output_tokens: 64,
      model: config.openAIModel,
      stream: true
    },
    "streaming"
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let created = false;
  let deltaCount = 0;
  let completed = false;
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
  requireCheck(created && deltaCount > 0 && completed, "invalid_stream");
  return { deltaCount, requestId };
}

async function checkOpenAIToolCall(config, fetchImpl) {
  const response = await postOpenAI(
    config,
    fetchImpl,
    {
      input: `Call ${toolName} with probe set to ${probeValue}.`,
      max_output_tokens: 128,
      model: config.openAIModel,
      stream: true,
      tool_choice: { name: toolName, type: "function" },
      tools: [openAIToolDefinition()]
    },
    "tool_call"
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let argumentDeltaCount = 0;
  let completed = false;
  let observedName = "";
  let completedArguments = "";
  let streamedArguments = "";
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (event.event === "response.function_call_arguments.delta") {
      requireCheck(typeof event.value.delta === "string", "invalid_tool_call");
      streamedArguments += event.value.delta;
      argumentDeltaCount += 1;
    }
    if (event.event === "response.function_call_arguments.done") {
      observedName = stringValue(event.value.name);
      completedArguments = stringValue(event.value.arguments);
    }
    if (
      event.event === "response.output_item.done" &&
      isRecord(event.value.item) &&
      event.value.item.type === "function_call"
    ) {
      observedName ||= stringValue(event.value.item.name);
      completedArguments ||= stringValue(event.value.item.arguments);
    }
    if (event.event === "response.completed") completed = true;
    rejectOpenAITerminalFailure(event.event);
  }
  requireCheck(
    completed &&
      argumentDeltaCount > 0 &&
      observedName === toolName &&
      validProbeArguments(completedArguments || streamedArguments),
    "invalid_tool_call"
  );
  return { argumentDeltaCount, requestId, toolName };
}

async function checkOpenAICancellation(config, fetchImpl) {
  const controller = new AbortController();
  const response = await postOpenAI(
    config,
    fetchImpl,
    {
      input:
        "Generate a long synthetic numbered sequence for a client cancellation transport test.",
      max_output_tokens: 512,
      model: config.openAIModel,
      stream: true
    },
    "cancellation",
    controller.signal
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let deltaObserved = false;
  const iterator = parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      requireCheck(!next.done, "cancellation_stream_ended_early");
      const event = next.value;
      if (
        !event.ignored &&
        !event.done &&
        event.event === "response.output_text.delta" &&
        typeof event.value.delta === "string" &&
        event.value.delta.length > 0
      ) {
        deltaObserved = true;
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
  requireCheck(
    deltaObserved && controller.signal.aborted,
    "cancellation_failed"
  );
  return { abortedAfterDelta: true, requestId };
}

async function checkOpenAIAllowlist(config, fetchImpl) {
  const response = await postOpenAI(
    config,
    fetchImpl,
    {
      input: "Synthetic denied-model policy probe.",
      max_output_tokens: 16,
      model: config.deniedModel
    },
    "model_allowlist",
    undefined,
    403
  );
  const requestId = requireRequestId(response, config.token);
  await cancelBody(response.body);
  return { deniedStatus: 403, requestId };
}

async function checkAnthropicStreaming(config, fetchImpl) {
  const response = await postAnthropic(
    config,
    fetchImpl,
    {
      max_tokens: 64,
      messages: [
        {
          content:
            "Reply with a short synthetic acknowledgement for a transport contract test.",
          role: "user"
        }
      ],
      model: config.anthropicModel,
      stream: true
    },
    "streaming"
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let messageStart = false;
  let deltaCount = 0;
  let messageStop = false;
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
    rejectAnthropicError(event);
  }
  requireCheck(messageStart && deltaCount > 0 && messageStop, "invalid_stream");
  return { deltaCount, requestId };
}

async function checkAnthropicToolCall(config, fetchImpl) {
  const response = await postAnthropic(
    config,
    fetchImpl,
    {
      max_tokens: 128,
      messages: [
        {
          content: `Call ${toolName} with probe set to ${probeValue}.`,
          role: "user"
        }
      ],
      model: config.anthropicModel,
      stream: true,
      tool_choice: { name: toolName, type: "tool" },
      tools: [anthropicToolDefinition()]
    },
    "tool_call"
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let toolIndex = -1;
  let argumentDeltaCount = 0;
  let argumentsText = "";
  let toolStopped = false;
  let stopReasonObserved = false;
  let messageStopped = false;
  for await (const event of parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })) {
    if (event.ignored || event.done) continue;
    if (
      event.event === "content_block_start" &&
      event.value.content_block?.type === "tool_use" &&
      event.value.content_block.name === toolName &&
      Number.isSafeInteger(event.value.index)
    ) {
      toolIndex = event.value.index;
    }
    if (
      event.event === "content_block_delta" &&
      event.value.index === toolIndex &&
      event.value.delta?.type === "input_json_delta" &&
      typeof event.value.delta.partial_json === "string"
    ) {
      argumentsText += event.value.delta.partial_json;
      argumentDeltaCount += 1;
    }
    if (
      event.event === "content_block_stop" &&
      event.value.index === toolIndex
    ) {
      toolStopped = true;
    }
    if (
      event.event === "message_delta" &&
      event.value.delta?.stop_reason === "tool_use"
    ) {
      stopReasonObserved = true;
    }
    if (event.event === "message_stop") messageStopped = true;
    rejectAnthropicError(event);
  }
  requireCheck(
    toolIndex >= 0 &&
      argumentDeltaCount > 0 &&
      toolStopped &&
      stopReasonObserved &&
      messageStopped &&
      validProbeArguments(argumentsText),
    "invalid_tool_call"
  );
  return { argumentDeltaCount, requestId, toolName };
}

async function checkAnthropicCancellation(config, fetchImpl) {
  const controller = new AbortController();
  const response = await postAnthropic(
    config,
    fetchImpl,
    {
      max_tokens: 512,
      messages: [
        {
          content:
            "Generate a long synthetic numbered sequence for a client cancellation transport test.",
          role: "user"
        }
      ],
      model: config.anthropicModel,
      stream: true
    },
    "cancellation",
    controller.signal
  );
  const requestId = requireRequestId(response, config.token);
  requireEventStream(response);
  let deltaObserved = false;
  const iterator = parseJsonSseStream(response.body, {
    signal: response.contractSignal
  })[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await iterator.next();
      requireCheck(!next.done, "cancellation_stream_ended_early");
      const event = next.value;
      if (
        !event.ignored &&
        !event.done &&
        event.event === "content_block_delta" &&
        event.value.delta?.type === "text_delta" &&
        typeof event.value.delta.text === "string" &&
        event.value.delta.text.length > 0
      ) {
        deltaObserved = true;
        controller.abort(
          new DOMException("Contract probe aborted", "AbortError")
        );
        break;
      }
      rejectAnthropicError(event);
    }
    await expectAbort(iterator);
  } finally {
    await iterator.return?.();
  }
  requireCheck(
    deltaObserved && controller.signal.aborted,
    "cancellation_failed"
  );
  return { abortedAfterDelta: true, requestId };
}

async function checkAnthropicAllowlist(config, fetchImpl) {
  const response = await postAnthropic(
    config,
    fetchImpl,
    {
      max_tokens: 1,
      messages: [
        { content: "Synthetic denied-model policy probe.", role: "user" }
      ],
      model: config.deniedModel
    },
    "model_allowlist",
    undefined,
    403
  );
  const requestId = requireRequestId(response, config.token);
  await cancelBody(response.body);
  return { deniedStatus: 403, requestId };
}

function postOpenAI(
  config,
  fetchImpl,
  body,
  check,
  signal,
  expectedStatus = 200
) {
  return postJson(
    config,
    fetchImpl,
    "v1/responses",
    body,
    check,
    signal,
    expectedStatus,
    { Authorization: `Bearer ${config.token}` }
  );
}

function postAnthropic(
  config,
  fetchImpl,
  body,
  check,
  signal,
  expectedStatus = 200
) {
  return postJson(
    config,
    fetchImpl,
    "v1/messages",
    body,
    check,
    signal,
    expectedStatus,
    {
      "anthropic-version": anthropicVersion,
      Authorization: `Bearer ${config.token}`
    }
  );
}

async function postJson(
  config,
  fetchImpl,
  path,
  body,
  check,
  signal,
  expectedStatus,
  authenticationHeaders
) {
  const timeoutSignal = AbortSignal.timeout(config.requestTimeoutMs);
  const contractSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  let response;
  try {
    response = await fetchImpl(new URL(path, config.baseUrl), {
      body: JSON.stringify(body),
      headers: {
        ...authenticationHeaders,
        Accept: "text/event-stream, application/json",
        "Content-Type": "application/json"
      },
      method: "POST",
      redirect: "error",
      signal: contractSignal
    });
  } catch {
    throw new ContractFailure(
      "network_error",
      `New API ${check} request failed`
    );
  }
  if (!(response instanceof Response)) {
    throw new ContractFailure(
      "invalid_response",
      "New API returned an invalid response"
    );
  }
  if (response.status !== expectedStatus) {
    await cancelBody(response.body);
    throw new ContractFailure(
      "unexpected_status",
      `New API ${check} returned HTTP ${response.status}`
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

function requireRequestId(response, token) {
  const candidates = [
    response.headers.get("x-request-id"),
    response.headers.get("request-id"),
    response.headers.get("x-oneapi-request-id")
  ].filter((value) => value != null);
  const distinct = [...new Set(candidates)];
  requireCheck(distinct.length === 1, "invalid_request_id");
  const requestId = distinct[0];
  requireCheck(
    typeof requestId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestId) &&
      !requestId.includes(token),
    "invalid_request_id"
  );
  return requestId;
}

function requireEventStream(response) {
  const contentType = response.headers.get("content-type") ?? "";
  requireCheck(
    /^text\/event-stream(?:\s*;|$)/iu.test(contentType),
    "invalid_content_type"
  );
}

async function expectAbort(iterator) {
  try {
    await iterator.next();
  } catch (error) {
    requireCheck(error?.name === "AbortError", "cancellation_failed");
    return;
  }
  throw new ContractFailure(
    "cancellation_failed",
    "Stream did not stop after abort"
  );
}

function rejectOpenAITerminalFailure(eventName) {
  if (
    eventName === "response.failed" ||
    eventName === "response.incomplete" ||
    eventName === "error"
  ) {
    throw new ContractFailure("stream_failed", "OpenAI response stream failed");
  }
}

function rejectAnthropicError(event) {
  if (event.event === "error" || event.value?.type === "error") {
    throw new ContractFailure(
      "stream_failed",
      "Anthropic message stream failed"
    );
  }
}

function openAIToolDefinition() {
  return {
    description: "Record a fixed synthetic contract probe value.",
    name: toolName,
    parameters: probeSchema(),
    strict: true,
    type: "function"
  };
}

function anthropicToolDefinition() {
  return {
    description: "Record a fixed synthetic contract probe value.",
    input_schema: probeSchema(),
    name: toolName
  };
}

function probeSchema() {
  return {
    additionalProperties: false,
    properties: {
      probe: { enum: [probeValue], type: "string" }
    },
    required: ["probe"],
    type: "object"
  };
}

function validProbeArguments(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    value.probe === probeValue
  );
}

function validateConfig(config, requestTimeoutMs) {
  requireCheck(isRecord(config), "invalid_config");
  let baseUrl;
  try {
    baseUrl = new URL(config.baseUrl);
  } catch {
    throw new ContractFailure(
      "invalid_base_url",
      "New API base URL is invalid"
    );
  }
  requireCheck(
    baseUrl.protocol === "https:" &&
      baseUrl.href === newApiOrigin &&
      baseUrl.username === "" &&
      baseUrl.password === "" &&
      baseUrl.pathname === "/" &&
      baseUrl.search === "" &&
      baseUrl.hash === "",
    "invalid_base_url"
  );
  const openAIModel = validateIdentifier(config.openAIModel, "OpenAI model");
  const anthropicModel = validateIdentifier(
    config.anthropicModel,
    "Anthropic model"
  );
  const deniedModel = validateIdentifier(config.deniedModel, "denied model");
  requireCheck(
    deniedModel !== openAIModel && deniedModel !== anthropicModel,
    "invalid_denied_model"
  );
  requireCheck(
    typeof config.token === "string" &&
      config.token.length >= 8 &&
      Buffer.byteLength(config.token, "utf8") <= maxCredentialBytes &&
      /^[\x21-\x7e]+$/u.test(config.token),
    "invalid_credential"
  );
  requireCheck(
    Number.isSafeInteger(requestTimeoutMs) &&
      requestTimeoutMs >= 1_000 &&
      requestTimeoutMs <= 120_000,
    "invalid_timeout"
  );
  return {
    anthropicModel,
    baseUrl,
    deniedModel,
    openAIModel,
    requestTimeoutMs,
    token: config.token
  };
}

function validateIdentifier(value, label) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(value)
  ) {
    throw new ContractFailure("invalid_identifier", `${label} is invalid`);
  }
  return value;
}

function boundedDuration(startedAt, finishedAt) {
  const duration = finishedAt - startedAt;
  return Number.isFinite(duration) && duration >= 0
    ? Math.min(Math.round(duration), Number.MAX_SAFE_INTEGER)
    : 0;
}

function stringValue(value) {
  return typeof value === "string" ? value : "";
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireCheck(condition, code) {
  if (!condition) {
    throw new ContractFailure(code, "New API contract validation failed");
  }
}

async function cancelBody(body) {
  try {
    await body?.cancel();
  } catch {
    // The transport may already have closed a body that is intentionally ignored.
  }
}

function isMainModule() {
  return (
    process.argv[1] != null &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}
