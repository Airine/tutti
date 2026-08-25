import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  main,
  runLiveNewAPIProxySmoke
} from "../enterprise-sandbox/runtime-image/kubernetes/live-new-api-smoke.mjs";

const serviceToken = "fixture-runtime-service-token";
const assignmentToken = `${"a".repeat(20)}.${"b".repeat(43)}`;
const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

test("live smoke reaches only the selected KubeVirt launcher Pod through kubectl", async () => {
  const wrapper = await readFile(
    join(
      repositoryRoot,
      "tools",
      "enterprise-sandbox",
      "runtime-image",
      "kubernetes",
      "run-live-new-api-smoke.sh"
    ),
    "utf8"
  );

  assert.match(
    wrapper,
    /kubevirt\.io=virt-launcher,app\.kubernetes\.io\/component=assignment-vm,tutti\.singularity-x\.ai\/assignment=assignment-local-demo/u
  );
  assert.match(wrapper, /kubectl[^\n]*port-forward/u);
  assert.match(wrapper, /remote_port=\$\(\(20000 \+ RANDOM % 20000\)\)/u);
  assert.match(wrapper, /pkill -TERM -f/u);
  assert.match(
    wrapper,
    /\^pod\/virt-launcher-assignment-local-demo-runtime-\[a-z0-9\]\+\$/u
  );
  assert.doesNotMatch(wrapper, /virtctl/u);
  assert.doesNotMatch(wrapper, /(?:create|apply)[^\n]*service/iu);
});

test("live assignment VM New API smoke validates upstream streams without exposing credentials", async () => {
  const calls = [];
  const result = await runLiveNewAPIProxySmoke({
    fetchImpl: createFetchFixture(calls),
    serviceToken
  });

  assert.equal(result.status, "passed");
  assert.equal(result.protocols.openAIResponses.streaming.deltaCount, 1);
  assert.equal(
    result.protocols.openAIResponses.cancellation.abortedAfterDelta,
    true
  );
  assert.equal(result.protocols.openAIResponses.toolCall.observed, true);
  assert.equal(result.protocols.anthropicMessages.streaming.deltaCount, 1);
  assert.equal(result.protocols.anthropicMessages.toolCall.observed, true);
  assert.equal(result.modelAllowlist.deniedStatus, 403);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(serviceToken, "u"));
  assert.doesNotMatch(JSON.stringify(result), new RegExp(assignmentToken, "u"));
  assert.equal(calls.filter((call) => call.kind === "exchange").length, 6);
  assert.equal(calls.filter((call) => call.kind === "protocol").length, 6);
});

test("live assignment VM New API smoke reads only the selected service token field from stdin", async () => {
  let output = "";
  const encoded = Buffer.from(serviceToken).toString("base64");
  const result = await main({
    fetchImpl: createFetchFixture([]),
    stdin: Readable.from([Buffer.from(encoded)]),
    stdout: { write: (value) => (output += value) }
  });
  assert.equal(result.status, "passed");
  assert.equal(JSON.parse(output).contract, result.contract);
  assert.doesNotMatch(output, new RegExp(serviceToken, "u"));

  await assert.rejects(
    () =>
      main({
        fetchImpl: createFetchFixture([]),
        stdin: Readable.from([Buffer.from("not-base64!")]),
        stdout: { write: () => undefined }
      }),
    /service token encoding/u
  );
});

test("live assignment VM New API smoke reports only bounded failure metadata", async () => {
  const fetchImpl = async (url) => {
    if (new URL(url).pathname.endsWith("/tokens")) {
      return Response.json(
        {
          assignmentId: "assignment-local-demo",
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          token: assignmentToken,
          tokenType: "Bearer"
        },
        { status: 201 }
      );
    }
    return Response.json(
      {
        detail: serviceToken,
        error: "invalid_protocol_request"
      },
      {
        headers: { "x-request-id": "request-safe-1" },
        status: 400
      }
    );
  };

  await assert.rejects(
    () => runLiveNewAPIProxySmoke({ fetchImpl, serviceToken }),
    (error) => {
      assert.match(
        error.message,
        /HTTP 400 \(error=invalid_protocol_request, requestId=request-safe-1\)/u
      );
      assert.doesNotMatch(error.message, new RegExp(serviceToken, "u"));
      return true;
    }
  );
});

test("contract-test identity projection keeps certificate material off command arguments", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-new-api-projection-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const kubectl = join(directory, "kubectl");
  const log = join(directory, "kubectl.log");
  const values = {
    ca: Buffer.from("fixture-ca").toString("base64"),
    certificate: Buffer.from("fixture-certificate").toString("base64"),
    key: Buffer.from("fixture-private-key").toString("base64"),
    runtimeSession: Buffer.from("runtime-local-demo").toString("base64")
  };
  await writeFile(
    kubectl,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >>"$FAKE_KUBECTL_LOG"
case "$*" in
  "config current-context") printf '%s\\n' orbstack ;;
  *jsonpath=*client-cert*) printf '%s' "$FAKE_CERT" ;;
  *jsonpath=*client-key*|*jsonpath=*key*) printf '%s' "$FAKE_KEY" ;;
  *jsonpath=*runtime-session-id*) printf '%s' "$FAKE_RUNTIME_SESSION" ;;
  *jsonpath=*ca*) printf '%s' "$FAKE_CA" ;;
  *" patch secret "*) cat >/dev/null ;;
  *" get secret "*) ;;
  *) printf 'unexpected fake kubectl call: %s\\n' "$*" >&2; exit 2 ;;
esac
`
  );
  await chmod(kubectl, 0o755);
  const script = join(
    repositoryRoot,
    "tools",
    "enterprise-sandbox",
    "runtime-image",
    "kubernetes",
    "project-contract-test-new-api-identity.sh"
  );
  const scriptText = await readFile(script, "utf8");
  const environment = {
    ...process.env,
    FAKE_CA: values.ca,
    FAKE_CERT: values.certificate,
    FAKE_KEY: values.key,
    FAKE_KUBECTL_LOG: log,
    FAKE_RUNTIME_SESSION: values.runtimeSession,
    KUBECTL: kubectl
  };

  const installed = await execFileAsync("bash", [script, "install"], {
    env: environment
  });
  const removed = await execFileAsync("bash", [script, "remove"], {
    env: environment
  });
  const commandLog = await readFile(log, "utf8");
  assert.match(installed.stdout, /identity install completed/u);
  assert.match(removed.stdout, /identity remove completed/u);
  assert.match(commandLog, /--patch-file=\/dev\/stdin/u);
  assert.match(
    scriptText,
    /kubectl\.kubernetes\.io\/last-applied-configuration":null/u
  );
  assert.match(
    commandLog,
    /patch secret tutti-sandbox-runtime --type=merge --patch-file=\/dev\/stdin/u
  );
  assert.match(
    commandLog,
    /patch secret assignment-runtime-identity --type=merge --patch-file=\/dev\/stdin/u
  );
  for (const value of Object.values(values)) {
    assert.doesNotMatch(commandLog, new RegExp(value, "u"));
    assert.doesNotMatch(installed.stdout, new RegExp(value, "u"));
    assert.doesNotMatch(removed.stdout, new RegExp(value, "u"));
  }
});

function createFetchFixture(calls) {
  let requestId = 0;
  return async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/tokens")) {
      assert.equal(options.headers.Authorization, `Bearer ${serviceToken}`);
      calls.push({ kind: "exchange", path });
      return Response.json(
        {
          assignmentId: "assignment-local-demo",
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          token: assignmentToken,
          tokenType: "Bearer"
        },
        { status: 201 }
      );
    }

    const body = JSON.parse(options.body);
    assert.equal(options.headers.Authorization, `Bearer ${assignmentToken}`);
    calls.push({ kind: "protocol", model: body.model, path });
    if (body.model === "model-not-authorized-by-assignment") {
      return Response.json({ error: "model_not_allowed" }, { status: 403 });
    }

    requestId += 1;
    const headers = {
      "content-type": "text/event-stream",
      "x-oneapi-request-id": `new-api-request-${requestId}`
    };
    if (path.endsWith("/messages")) {
      if (Array.isArray(body.tools)) {
        return new Response(
          sse([
            ["message_start", { type: "message_start" }],
            [
              "content_block_start",
              {
                content_block: {
                  id: "toolu_contract",
                  input: {},
                  name: "contract_probe",
                  type: "tool_use"
                },
                index: 0,
                type: "content_block_start"
              }
            ],
            ["message_stop", { type: "message_stop" }]
          ]),
          { headers, status: 200 }
        );
      }
      return new Response(
        sse([
          ["message_start", { type: "message_start" }],
          [
            "content_block_delta",
            {
              delta: { text: "ok", type: "text_delta" },
              type: "content_block_delta"
            }
          ],
          ["message_stop", { type: "message_stop" }]
        ]),
        { headers, status: 200 }
      );
    }
    if (Array.isArray(body.tools)) {
      return new Response(
        sse([
          ["response.created", { type: "response.created" }],
          [
            "response.output_item.added",
            {
              item: {
                arguments: "",
                call_id: "call_contract",
                name: "contract_probe",
                type: "function_call"
              },
              type: "response.output_item.added"
            }
          ],
          [
            "response.completed",
            {
              response: {
                output: [
                  {
                    arguments: '{"marker":"ok"}',
                    call_id: "call_contract",
                    name: "contract_probe",
                    type: "function_call"
                  }
                ]
              },
              type: "response.completed"
            }
          ]
        ]),
        { headers, status: 200 }
      );
    }
    if (JSON.stringify(body.input).includes("client cancellation")) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              sse([
                ["response.created", { type: "response.created" }],
                [
                  "response.output_text.delta",
                  { delta: "1", type: "response.output_text.delta" }
                ]
              ])
            )
          );
          options.signal.addEventListener(
            "abort",
            () => controller.error(options.signal.reason),
            { once: true }
          );
        }
      });
      return new Response(stream, { headers, status: 200 });
    }
    return new Response(
      sse([
        ["response.created", { type: "response.created" }],
        [
          "response.output_text.delta",
          { delta: "ok", type: "response.output_text.delta" }
        ],
        ["response.completed", { type: "response.completed" }]
      ]),
      { headers, status: 200 }
    );
  };
}

function sse(events) {
  return events
    .map(
      ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    )
    .join("");
}
