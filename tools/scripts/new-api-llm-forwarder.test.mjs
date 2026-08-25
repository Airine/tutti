import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createNewAPIForwarder,
  NewAPIAssignmentExchangeError,
  readNewAPIForwarderConfig,
  validateNewAPIExchangeResponse
} from "../docker-simulations/llm-proxy/new-api-forward.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("New API contract adapter resolves from the assignment runtime bundle layout", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-new-api-bundle-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const proxyDirectory = join(directory, "opt", "tutti", "llm-proxy");
  const contractDirectory = join(
    directory,
    "opt",
    "enterprise-sandbox",
    "new-api-token-exchange"
  );
  await Promise.all([
    mkdir(proxyDirectory, { recursive: true }),
    mkdir(contractDirectory, { recursive: true })
  ]);
  await Promise.all([
    copyFile(
      join(
        repositoryRoot,
        "docker-simulations",
        "llm-proxy",
        "new-api-contract.mjs"
      ),
      join(proxyDirectory, "new-api-contract.mjs")
    ),
    copyFile(
      join(
        repositoryRoot,
        "docker-simulations",
        "llm-proxy",
        "new-api-forward.mjs"
      ),
      join(proxyDirectory, "new-api-forward.mjs")
    ),
    copyFile(
      join(
        repositoryRoot,
        "enterprise-sandbox",
        "new-api-token-exchange",
        "contract.mjs"
      ),
      join(contractDirectory, "contract.mjs")
    )
  ]);

  const bundled = await import(
    `${pathToFileURL(join(proxyDirectory, "new-api-forward.mjs")).href}?bundle-layout`
  );
  assert.equal(typeof bundled.validateNewAPIExchangeResponse, "function");
});

test("New API LLM forwarder is disabled unless complete approved mTLS config is present", async (t) => {
  assert.equal(readNewAPIForwarderConfig({}), null);
  assert.throws(
    () =>
      readNewAPIForwarderConfig({ NEW_API_BASE_URL: "https://example.test" }),
    /incomplete/u
  );

  const directory = await mkdtemp(join(tmpdir(), "tutti-new-api-forwarder-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const files = await Promise.all(
    ["ca.pem", "cert.pem", "key.pem"].map(async (name) => {
      const path = join(directory, name);
      await writeFile(path, `fixture-${name}`);
      return path;
    })
  );
  const [ca, cert, key] = files;
  const environment = {
    ASSIGNMENT_ID: "assignment-local-demo",
    NEW_API_BASE_URL: "https://api.singularity-x.ai:9443",
    NEW_API_EXCHANGE_URL:
      "https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443",
    NEW_API_MTLS_CA_FILE: ca,
    NEW_API_MTLS_CERT_FILE: cert,
    NEW_API_MTLS_KEY_FILE: key,
    NEW_API_RUNTIME_SESSION_ID: "runtime-local-demo"
  };
  const config = readNewAPIForwarderConfig(environment);
  assert.equal(config.assignmentId, "assignment-local-demo");
  assert.equal(config.runtimeSessionId, "runtime-local-demo");
  assert.equal(config.tls.minVersion, "TLSv1.3");
  assert.throws(
    () =>
      readNewAPIForwarderConfig({
        ...environment,
        NEW_API_BASE_URL: "https://another-api.example"
      }),
    /not approved/u
  );
});

test("New API LLM forwarder uses mTLS only for exchange and streams the upstream response", async () => {
  const calls = [];
  const request = (url, options, callback) => {
    const upstream = new EventEmitter();
    upstream.end = (body) => {
      calls.push({ body, options, url: url.toString() });
      const index = calls.length - 1;
      if (index === 0) {
        const response = Readable.from([
          Buffer.from(
            JSON.stringify({
              accessToken: "a".repeat(48),
              allowedModels: ["glm-4.5"],
              allowedProtocols: ["openai-responses"],
              assignmentId: "assignment-local-demo",
              audience: "new-api",
              auditRecordId: "audit-contract",
              exchangeId: "exchange-contract",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              oidcSubject: "subject-contract",
              policyVersion: 1,
              runtimeSessionId: "runtime-local-demo",
              schemaVersion: 1,
              tokenType: "Bearer"
            })
          )
        ]);
        response.statusCode = 201;
        response.headers = {};
        callback(response);
        return;
      }
      const response = Readable.from([
        Buffer.from("event: response.completed\\ndata: {}\\n\\n")
      ]);
      response.statusCode = 200;
      response.headers = { "content-type": "text/event-stream" };
      callback(response);
    };
    upstream.destroy = () => {};
    return upstream;
  };
  const forwarder = createNewAPIForwarder(
    {
      apiOrigin: new URL("https://api.singularity-x.ai:9443"),
      assignmentId: "assignment-local-demo",
      exchangeOrigin: new URL(
        "https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443"
      ),
      runtimeSessionId: "runtime-local-demo",
      tls: {
        ca: Buffer.from("fixture-ca"),
        cert: Buffer.from("fixture-cert"),
        key: Buffer.from("fixture-key"),
        minVersion: "TLSv1.3"
      }
    },
    { request }
  );
  const clientRequest = new EventEmitter();
  clientRequest.headers = {};
  const clientResponse = new PassThrough();
  let headers;
  clientResponse.writeHead = (status, value) => {
    headers = { status, value };
    return clientResponse;
  };
  const output = [];
  clientResponse.on("data", (chunk) => output.push(chunk));

  await forwarder.forward({
    clientRequest,
    clientResponse,
    input: {
      input: "contract",
      max_output_tokens: 4_096,
      model: "glm-4.5",
      stream: true
    },
    protocol: "responses"
  });

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /assignment-token-exchange$/u);
  assert.equal(calls[0].options.cert.toString(), "fixture-cert");
  assert.match(calls[1].url, /api\.singularity-x\.ai:9443\/v1\/responses$/u);
  assert.equal(calls[1].options.cert, undefined);
  assert.equal(calls[1].options.key, undefined);
  assert.equal(calls[1].options.ca, undefined);
  assert.equal(JSON.parse(calls[1].body).model, "glm-4.5");
  assert.equal(JSON.parse(calls[1].body).max_output_tokens, undefined);
  assert.equal(headers.status, 200);
  assert.equal(headers.value["content-type"], "text/event-stream");
  assert.match(Buffer.concat(output).toString("utf8"), /response\.completed/u);
});

test("New API LLM forwarder preserves only the opaque exchange failure correlation", async () => {
  const requestId = `req_${"a".repeat(32)}`;
  let calls = 0;
  const request = (_url, _options, callback) => {
    const upstream = new EventEmitter();
    upstream.end = () => {
      calls += 1;
      const response = Readable.from([
        Buffer.from(JSON.stringify({ error: "policy_denied", requestId }))
      ]);
      response.statusCode = 403;
      response.headers = {};
      callback(response);
    };
    return upstream;
  };
  const forwarder = createNewAPIForwarder(
    {
      apiOrigin: new URL("https://api.singularity-x.ai:9443"),
      assignmentId: "assignment-local-demo",
      exchangeOrigin: new URL(
        "https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443"
      ),
      runtimeSessionId: "runtime-local-demo",
      tls: {
        ca: Buffer.from("fixture-ca"),
        cert: Buffer.from("fixture-cert"),
        key: Buffer.from("fixture-key"),
        minVersion: "TLSv1.3"
      }
    },
    { request }
  );

  await assert.rejects(
    () =>
      forwarder.forward({
        clientRequest: new EventEmitter(),
        clientResponse: new PassThrough(),
        input: { input: "contract", model: "glm-4.5", stream: true },
        protocol: "responses"
      }),
    (error) =>
      error instanceof NewAPIAssignmentExchangeError &&
      error.requestId === requestId &&
      error.message === "New API assignment exchange failed"
  );
  assert.equal(calls, 1);
});

test("New API LLM forwarder accepts only a bounded assignment exchange scope", () => {
  const response = {
    accessToken: "a".repeat(48),
    allowedModels: ["glm-4.5"],
    allowedProtocols: ["openai-responses"],
    assignmentId: "assignment-local-demo",
    audience: "new-api",
    auditRecordId: "audit-contract",
    exchangeId: "exchange-contract",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    oidcSubject: "subject-contract",
    policyVersion: 1,
    runtimeSessionId: "runtime-local-demo",
    schemaVersion: 1,
    tokenType: "Bearer"
  };
  assert.equal(
    validateNewAPIExchangeResponse(
      response,
      "assignment-local-demo",
      "runtime-local-demo",
      "responses",
      "glm-4.5"
    ),
    response.accessToken
  );
  assert.throws(
    () =>
      validateNewAPIExchangeResponse(
        { ...response, allowedProtocols: ["anthropic-messages"] },
        "assignment-local-demo",
        "runtime-local-demo",
        "responses",
        "glm-4.5"
      ),
    /scope mismatch/u
  );
  assert.throws(
    () =>
      validateNewAPIExchangeResponse(
        response,
        "assignment-local-demo",
        "runtime-local-demo",
        "responses",
        "not-allowed"
      ),
    /scope mismatch/u
  );
  assert.throws(
    () =>
      validateNewAPIExchangeResponse(
        {
          ...response,
          expiresAt: new Date(Date.now() + 301_000).toISOString()
        },
        "assignment-local-demo",
        "runtime-local-demo",
        "responses",
        "glm-4.5"
      ),
    /scope mismatch/u
  );
  assert.throws(() => {
    const { auditRecordId: _auditRecordId, ...missingAudit } = response;
    return validateNewAPIExchangeResponse(
      missingAudit,
      "assignment-local-demo",
      "runtime-local-demo",
      "responses",
      "glm-4.5"
    );
  }, /scope mismatch/u);
  assert.throws(
    () =>
      validateNewAPIExchangeResponse(
        response,
        "assignment-local-demo",
        "another-runtime",
        "responses",
        "glm-4.5"
      ),
    /scope mismatch/u
  );
});
