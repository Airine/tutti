import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import {
  main,
  readCredentialFromStdin,
  runNewApiContract
} from "./new-api-contract.mjs";
import { parseJsonSseStream } from "./new-api-contract-sse.mjs";

const config = Object.freeze({
  anthropicModel: "claude-contract-allowed",
  baseUrl: "https://api.singularity-x.ai:9443",
  deniedModel: "policy-denied-model",
  openAIModel: "gpt-contract-allowed",
  token: "short-lived-canary-token"
});

test("New API contract verifies both streaming protocols without retaining content", async () => {
  const requests = [];
  let clockTick = 0;
  let stdout = "";
  const evidence = await main(
    [
      "--openai-model",
      config.openAIModel,
      "--anthropic-model",
      config.anthropicModel,
      "--denied-model",
      config.deniedModel
    ],
    {
      clock: () => clockTick++,
      fetchImpl: createContractFetch(requests),
      stdin: Readable.from([`${config.token}\n`]),
      stdout: { write: (chunk) => (stdout += chunk) }
    }
  );

  assert.equal(evidence.status, "passed");
  assert.equal(evidence.contract, "tutti.new-api.dual-protocol");
  assert.equal(evidence.baseOrigin, "https://api.singularity-x.ai:9443");
  assert.equal(evidence.credentialSource, "stdin");
  assert.equal(evidence.protocols.openAIResponses.streaming.deltaCount, 1);
  assert.equal(
    evidence.protocols.openAIResponses.toolCall.argumentDeltaCount,
    2
  );
  assert.equal(
    evidence.protocols.openAIResponses.cancellation.abortedAfterDelta,
    true
  );
  assert.equal(
    evidence.protocols.openAIResponses.modelAllowlist.deniedStatus,
    403
  );
  assert.equal(evidence.protocols.anthropicMessages.streaming.deltaCount, 1);
  assert.equal(
    evidence.protocols.anthropicMessages.toolCall.argumentDeltaCount,
    2
  );
  assert.equal(
    evidence.protocols.anthropicMessages.cancellation.abortedAfterDelta,
    true
  );
  assert.equal(
    evidence.protocols.anthropicMessages.modelAllowlist.deniedStatus,
    403
  );
  assert.equal(requests.length, 8);
  assert.deepEqual(
    requests.map(({ check, protocol }) => `${protocol}:${check}`),
    [
      "openai:streaming",
      "openai:tool_call",
      "openai:cancellation",
      "openai:model_allowlist",
      "anthropic:streaming",
      "anthropic:tool_call",
      "anthropic:cancellation",
      "anthropic:model_allowlist"
    ]
  );
  for (const request of requests) {
    assert.equal(request.authorization, `Bearer ${config.token}`);
    assert.equal(request.redirect, "error");
    assert.equal(request.method, "POST");
  }
  assert.equal(requests[4].anthropicVersion, "2023-06-01");

  assert.deepEqual(JSON.parse(stdout), evidence);
  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, /short-lived-canary-token/u);
  assert.doesNotMatch(serialized, /synthetic acknowledgement/u);
  assert.doesNotMatch(serialized, /"probe":"tutti-contract"/u);
});

test("New API contract fails closed when a denied model is not rejected", async () => {
  const fetchImpl = createContractFetch([], { deniedStatus: 404 });
  await assert.rejects(
    runNewApiContract(config, { fetchImpl, requestTimeoutMs: 5_000 }),
    (error) =>
      error.code === "unexpected_status" &&
      error.protocol === "openai-responses" &&
      error.check === "modelAllowlist"
  );
});

test("New API contract requires the fixed HTTPS origin and a distinct denied model", async () => {
  await assert.rejects(
    runNewApiContract(
      { ...config, baseUrl: "http://api.example.test" },
      { fetchImpl: createContractFetch([]), requestTimeoutMs: 5_000 }
    ),
    (error) => error.code === "invalid_base_url"
  );
  await assert.rejects(
    runNewApiContract(
      { ...config, baseUrl: "https://lookalike.example.test" },
      { fetchImpl: createContractFetch([]), requestTimeoutMs: 5_000 }
    ),
    (error) => error.code === "invalid_base_url"
  );
  await assert.rejects(
    runNewApiContract(
      { ...config, deniedModel: config.openAIModel },
      { fetchImpl: createContractFetch([]), requestTimeoutMs: 5_000 }
    ),
    (error) => error.code === "invalid_denied_model"
  );
});

test("New API credential reader accepts one bounded stdin line only", async () => {
  assert.equal(
    await readCredentialFromStdin(Readable.from(["temporary-token\r\n"])),
    "temporary-token"
  );
  await assert.rejects(
    readCredentialFromStdin({ isTTY: true }),
    (error) => error.code === "credential_input_required"
  );
  await assert.rejects(
    readCredentialFromStdin(Readable.from(["token-one\ntoken-two\n"])),
    (error) => error.code === "credential_invalid"
  );
  await assert.rejects(
    readCredentialFromStdin(Readable.from([Buffer.alloc(16 * 1024 + 3, 97)])),
    (error) => error.code === "credential_too_large"
  );
  await assert.rejects(
    readCredentialFromStdin(Readable.from([Buffer.from([0xc3, 0x28])])),
    (error) => error.code === "credential_invalid_encoding"
  );
});

test("New API CLI help does not read stdin and secret flags are rejected", async () => {
  let help = "";
  const result = await main(["--", "--help"], {
    stdin: { isTTY: true },
    stdout: { write: (chunk) => (help += chunk) }
  });
  assert.equal(result, null);
  assert.match(help, /credential is accepted only on standard input/iu);

  await assert.rejects(
    main(["--token", "must-not-appear"], {
      stdin: Readable.from(["unused-token"]),
      stdout: { write() {} }
    }),
    (error) =>
      error.code === "invalid_argument" &&
      !error.message.includes("must-not-appear")
  );
  await assert.rejects(
    main(["--base-url", "https://redirect.example.test"], {
      stdin: Readable.from(["unused-token"]),
      stdout: { write() {} }
    }),
    (error) => error.code === "invalid_argument"
  );
  await assert.rejects(
    main(["--openai-model", "model-one", "--openai-model", "model-two"], {
      stdin: Readable.from(["unused-token"]),
      stdout: { write() {} }
    }),
    (error) => error.code === "invalid_argument"
  );
});

test("bounded SSE parser handles fragmented CRLF and multiline JSON", async () => {
  const encoded = new TextEncoder().encode(
    'event: ping\r\ndata: {"type":\r\ndata: "ping"}\r\n\r\ndata: [DONE]\n\n'
  );
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoded.slice(0, 17));
      controller.enqueue(encoded.slice(17, 41));
      controller.enqueue(encoded.slice(41));
      controller.close();
    }
  });
  const events = [];
  for await (const event of parseJsonSseStream(body)) {
    events.push(event);
  }
  assert.deepEqual(events, [
    { event: "ping", value: { type: "ping" } },
    { done: true, event: "" }
  ]);
});

test("bounded SSE parser rejects oversized and mismatched events", async () => {
  await assert.rejects(
    collectEvents(streamFromText("data: 12345678901234567\n\n"), {
      eventBytes: 16,
      lineCharacters: 32,
      totalBytes: 32
    }),
    /SSE event exceeds the byte limit/u
  );
  await assert.rejects(
    collectEvents(
      streamFromText('event: expected\ndata: {"type":"different"}\n\n')
    ),
    /does not match/u
  );
});

test("bounded SSE parser stops before yielding buffered events after cancellation", async () => {
  const controller = new AbortController();
  const iterator = parseJsonSseStream(
    streamFromText(
      'event: first\ndata: {"type":"first"}\n\n' +
        'event: second\ndata: {"type":"second"}\n\n'
    ),
    { signal: controller.signal }
  )[Symbol.asyncIterator]();

  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { event: "first", value: { type: "first" } }
  });
  controller.abort(new DOMException("Contract probe aborted", "AbortError"));
  await assert.rejects(
    iterator.next(),
    (error) => error?.name === "AbortError"
  );
});

function createContractFetch(requests, { deniedStatus = 403 } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const protocol = url.pathname === "/v1/responses" ? "openai" : "anthropic";
    assert.equal(url.origin, "https://api.singularity-x.ai:9443");
    assert.ok(
      url.pathname === "/v1/responses" || url.pathname === "/v1/messages"
    );
    const prompt =
      protocol === "openai" ? body.input : body.messages?.[0]?.content;
    const check =
      body.model === config.deniedModel
        ? "model_allowlist"
        : body.tools
          ? "tool_call"
          : prompt.includes("client cancellation")
            ? "cancellation"
            : "streaming";
    const headers = new Headers(init.headers);
    requests.push({
      anthropicVersion: headers.get("anthropic-version"),
      authorization: headers.get("authorization"),
      check,
      method: init.method,
      protocol,
      redirect: init.redirect
    });
    validateRequestBody(protocol, check, body);
    const requestId = `${protocol}-${check}-request`;
    if (check === "model_allowlist") {
      return new Response('{"error":"denied"}', {
        headers: { "x-oneapi-request-id": requestId },
        status: deniedStatus
      });
    }
    return sseResponse(
      protocol === "openai" ? openAIEvents(check) : anthropicEvents(check),
      requestId
    );
  };
}

function validateRequestBody(protocol, check, body) {
  assert.equal(body.stream === true, check !== "model_allowlist");
  assert.ok(
    Number.isSafeInteger(
      protocol === "openai" ? body.max_output_tokens : body.max_tokens
    )
  );
  if (check === "tool_call") {
    assert.equal(body.tools.length, 1);
    assert.equal(body.tools[0].name, "record_contract_probe");
    assert.deepEqual(
      protocol === "openai" ? body.tool_choice : body.tool_choice,
      protocol === "openai"
        ? { name: "record_contract_probe", type: "function" }
        : { name: "record_contract_probe", type: "tool" }
    );
  }
}

function openAIEvents(check) {
  if (check === "tool_call") {
    return [
      { type: "response.created" },
      {
        delta: '{"probe":',
        item_id: "item-contract",
        type: "response.function_call_arguments.delta"
      },
      {
        delta: '"tutti-contract"}',
        item_id: "item-contract",
        type: "response.function_call_arguments.delta"
      },
      {
        arguments: '{"probe":"tutti-contract"}',
        item_id: "item-contract",
        name: "record_contract_probe",
        type: "response.function_call_arguments.done"
      },
      { type: "response.completed" }
    ];
  }
  const events = [
    { type: "response.created" },
    { delta: "ack", type: "response.output_text.delta" }
  ];
  if (check !== "cancellation") {
    events.push({ type: "response.completed" });
  }
  return events;
}

function anthropicEvents(check) {
  if (check === "tool_call") {
    return [
      { message: { content: [] }, type: "message_start" },
      {
        content_block: {
          id: "tool-contract",
          input: {},
          name: "record_contract_probe",
          type: "tool_use"
        },
        index: 0,
        type: "content_block_start"
      },
      {
        delta: { partial_json: '{"probe":', type: "input_json_delta" },
        index: 0,
        type: "content_block_delta"
      },
      {
        delta: {
          partial_json: '"tutti-contract"}',
          type: "input_json_delta"
        },
        index: 0,
        type: "content_block_delta"
      },
      { index: 0, type: "content_block_stop" },
      { delta: { stop_reason: "tool_use" }, type: "message_delta" },
      { type: "message_stop" }
    ];
  }
  const events = [
    { message: { content: [] }, type: "message_start" },
    {
      content_block: { text: "", type: "text" },
      index: 0,
      type: "content_block_start"
    },
    {
      delta: { text: "ack", type: "text_delta" },
      index: 0,
      type: "content_block_delta"
    }
  ];
  if (check !== "cancellation") {
    events.push(
      { index: 0, type: "content_block_stop" },
      { delta: { stop_reason: "end_turn" }, type: "message_delta" },
      { type: "message_stop" }
    );
  }
  return events;
}

function sseResponse(events, requestId) {
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      )
      .join(""),
    {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "x-oneapi-request-id": requestId
      },
      status: 200
    }
  );
}

function streamFromText(text) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    }
  });
}

async function collectEvents(body, limits) {
  const result = [];
  for await (const event of parseJsonSseStream(body, { limits })) {
    result.push(event);
  }
  return result;
}
