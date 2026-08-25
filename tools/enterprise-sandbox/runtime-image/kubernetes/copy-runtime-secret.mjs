#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const targetNamespace = "tutti-assignment-local-demo-runtime";
const requiredRuntimeKeys = Object.freeze([
  "llm-token-exchange-token",
  "llm-token-secret",
  "runner-token",
  "tuttid-token"
]);
const optionalNewAPIExchangeKeys = Object.freeze([
  "new-api-exchange-ca.pem",
  "new-api-exchange-client-cert.pem",
  "new-api-exchange-client-key.pem",
  "new-api-exchange-runtime-session-id"
]);
const requiredMTLSKeys = Object.freeze([
  "ca.pem",
  "client-cert.pem",
  "client-key.pem",
  "server-cert.pem",
  "server-key.pem"
]);

export function createAssignmentRuntimeSecret(input) {
  const source = readSecret(input.source, "tutti-sandbox-runtime");
  const bundleSha256 = readDigest(input.bundleSha256);
  const runtimeImagesSha256 = readDigest(input.runtimeImagesSha256);
  const data = selectData(source.data, requiredRuntimeKeys);
  Object.assign(
    data,
    selectOptionalData(source.data, optionalNewAPIExchangeKeys)
  );
  data["bundle.sha256"] = encode(bundleSha256);
  data["runtime-images.sha256"] = encode(runtimeImagesSha256);
  return createSecret("assignment-runtime-identity", data);
}

function selectOptionalData(data, keys) {
  const present = keys.filter((key) => data[key] !== undefined);
  if (present.length === 0) return {};
  requireCondition(
    present.length === keys.length,
    "New API exchange identity must include CA, client certificate, client key, and runtime session together."
  );
  return selectData(data, keys);
}

export function createAssignmentRunnerMTLSSecret(input) {
  const source = readSecret(input.source, "tutti-runner-mtls");
  return createSecret(
    "assignment-runner-mtls",
    selectData(source.data, requiredMTLSKeys)
  );
}

function createSecret(name, data) {
  return {
    apiVersion: "v1",
    data,
    kind: "Secret",
    metadata: {
      labels: {
        "app.kubernetes.io/part-of": "tutti-enterprise-sandbox",
        "tutti.singularity-x.ai/assignment": "assignment-local-demo"
      },
      name,
      namespace: targetNamespace
    },
    type: "Opaque"
  };
}

function readSecret(value, expectedName) {
  requireCondition(
    isPlainObject(value) &&
      value.apiVersion === "v1" &&
      value.kind === "Secret" &&
      value.metadata?.name === expectedName &&
      isPlainObject(value.data),
    `Expected source Secret ${expectedName}.`
  );
  return value;
}

function selectData(data, keys) {
  return Object.fromEntries(
    keys.map((key) => {
      const value = data[key];
      requireCondition(
        typeof value === "string" &&
          value.length >= 4 &&
          value.length <= 1_400_000 &&
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
            value
          ),
        `Source Secret key ${key} is missing or invalid.`
      );
      return [key, value];
    })
  );
}

function readDigest(value) {
  requireCondition(
    typeof value === "string" && /^[a-f0-9]{64}$/u.test(value),
    "Artifact digest is invalid."
  );
  return value;
}

function encode(value) {
  return Buffer.from(value, "ascii").toString("base64");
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

async function main() {
  const [kind, ...arguments_] = process.argv.slice(2);
  const sourceText = await readFile("/dev/stdin", "utf8");
  let source;
  try {
    source = JSON.parse(sourceText);
  } catch {
    throw new Error("Source Secret is invalid JSON.");
  }
  let result;
  if (kind === "runtime" && arguments_.length === 2) {
    result = createAssignmentRuntimeSecret({
      bundleSha256: arguments_[0],
      runtimeImagesSha256: arguments_[1],
      source
    });
  } else if (kind === "mtls" && arguments_.length === 0) {
    result = createAssignmentRunnerMTLSSecret({ source });
  } else {
    throw new Error(
      "Usage: copy-runtime-secret.mjs runtime <bundle-sha256> <runtime-images-sha256> | mtls"
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(
      `Assignment runtime Secret copy failed: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}
