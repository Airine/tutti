#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { promisify } from "node:util";
import { createAssignmentPreviewDispatch } from "./preview-dispatch.mjs";

const port = readPort(process.env.PORT ?? "8082");
const mtlsPort = readOptionalPort(process.env.MTLS_PORT);
const assignmentId = readIdentifier(
  process.env.ASSIGNMENT_ID ?? "assignment-local-demo"
);
const fixtureBearerToken = readFixtureToken(
  process.env.FIXTURE_BEARER_TOKEN ?? "fixture-runner-token"
);
const fixedExecutionImage =
  "alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1";
const executionImage = resolveExecutionImage();
const fixedTerminalImage =
  "docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659";
const terminalImage = resolveTerminalImage();
const workspaceHostPath = readWorkspaceHostPath(
  process.env.WORKSPACE_HOST_PATH ?? "/assignment/workspace"
);
const terminalDockerSocket = readOptionalTerminalDockerSocket(
  process.env.TERMINAL_DOCKER_SOCKET
);
const agentRuntimeImage = readOptionalRuntimeImage(
  process.env.TUTTI_AGENT_RUNTIME_IMAGE
);
const llmProxyUrl = readOptionalInternalUrl(process.env.LLM_PROXY_URL);
const llmTokenExchangeToken = readOptionalServiceToken(
  process.env.LLM_TOKEN_EXCHANGE_TOKEN
);
const childLlmBrokerUrl = readOptionalInternalUrl(
  process.env.CHILD_LLM_BROKER_URL
);
if ((llmProxyUrl === null) !== (llmTokenExchangeToken === null)) {
  throw new Error("incomplete runner LLM token exchange configuration");
}
const previewDispatch = createRunnerPreviewDispatch();
const execFileAsync = promisify(execFile);
const maximumRequestBodyBytes = 16 * 1024;
const maximumLlmRequestBodyBytes = 4 * 1024 * 1024;
const maximumGitRequestBytes = 3 * 1024 * 1024;
const maximumGenerations = 256;
const maximumSettledGenerations = 1_024;
const maximumTerminals = 32;
const maximumTerminalOutputBytes = 256 * 1024;
const maximumTerminalInputBytes = 64 * 1024;
const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const mtlsServerOptions = readMTLSServerOptions();

const processesById = new Map();
const processesByLaunch = new Map();
const startsByLaunch = new Map();
const stopsByProcess = new Map();
const fencedLaunches = new Set();
const settlementsByLaunch = new Map();
const settledGenerations = new Map();
const terminalsById = new Map();
const fixtureModelIds = Object.freeze([
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.5",
  "gpt-5.4",
  "deepseek-v4-pro",
  "deepseek-v4-flash",
  "kimi-for-coding",
  "kimi-for-coding-highspeed",
  "k3",
  "minimax-m3",
  "glm-5.2",
  "glm-5.1",
  "glm-5",
  "glm-5-turbo",
  "glm-4.7",
  "glm-4.6",
  "glm-4.5",
  "glm-4.5-air",
  "doubao-seed-evolving"
]);
const fixtureProviderModels = Object.freeze({
  claude: fixtureModelIds,
  codex: fixtureModelIds,
  opencode: fixtureModelIds,
  "claude-code": fixtureModelIds,
  pi: fixtureModelIds
});
const agentProcessPolicies = Object.freeze({
  codex: Object.freeze({
    executable: "codex",
    requestArguments: Object.freeze(["app-server"]),
    requestEnvironment: Object.freeze([
      "LD_PRELOAD=",
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ]),
    runnerEnvironment: Object.freeze([
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ])
  }),
  "claude-code": Object.freeze({
    executable: "claude-agent-acp",
    requestArguments: Object.freeze([]),
    requestEnvironment: Object.freeze([
      "LD_PRELOAD=",
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      "IS_SANDBOX=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ]),
    runnerEnvironment: Object.freeze([
      "TUTTI_HARNESS=claude-code",
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ])
  }),
  pi: Object.freeze({
    executable: "pi-acp",
    requestArguments: Object.freeze([]),
    requestEnvironment: Object.freeze([
      "LD_PRELOAD=",
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ]),
    runnerEnvironment: Object.freeze([
      "TUTTI_HARNESS=pi",
      "NO_BROWSER=1",
      "TUTTI_AGENT_ROUTING=1",
      `TUTTI_WORKSPACE_ID=${assignmentId}`
    ])
  })
});
const agentRuntimeConfigured =
  agentRuntimeImage !== null && llmProxyUrl !== null;
const codexModelCatalogPath =
  "/opt/tutti-agent-runtime/codex-model-catalog.json";

function resolveExecutionImage() {
  const override = process.env.TUTTI_EXECUTION_IMAGE?.trim();
  if (!override) return fixedExecutionImage;
  if (process.env.TUTTI_REFERENCE_LOCAL_IMAGE !== "1") {
    throw new Error(
      "TUTTI_EXECUTION_IMAGE override requires the explicit reference local-image flag"
    );
  }
  if (override !== "alpine:3.22.1") {
    throw new Error(
      "reference local execution image must be the checked-in alpine fixture tag"
    );
  }
  return override;
}

function resolveTerminalImage() {
  const override = process.env.TUTTI_TERMINAL_IMAGE?.trim();
  if (!override) return fixedTerminalImage;
  if (process.env.TUTTI_REFERENCE_LOCAL_IMAGE !== "1") {
    throw new Error(
      "TUTTI_TERMINAL_IMAGE override requires the explicit reference local-image flag"
    );
  }
  if (override !== "docker:29-dind") {
    throw new Error(
      "reference local terminal image must be the checked-in Docker fixture tag"
    );
  }
  return override;
}

async function runDocker(arguments_) {
  return execFileAsync("docker", arguments_, {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: 30_000
  });
}

function createRunnerPreviewDispatch() {
  const targetHost = process.env.PREVIEW_TARGET_HOST;
  const targetMode = process.env.PREVIEW_TARGET_MODE;
  if (targetHost !== undefined && targetMode !== undefined) {
    throw new Error(
      "runner preview target host and mode are mutually exclusive"
    );
  }
  if (targetMode !== undefined && targetMode !== "assignment-containers") {
    throw new Error("invalid runner preview target mode");
  }
  const shared = {
    assignmentId,
    authorize: (request) => isAuthorized(request.headers.authorization)
  };
  if (targetHost !== undefined && targetHost !== "") {
    return createAssignmentPreviewDispatch({ ...shared, targetHost });
  }
  if (targetMode === "assignment-containers") {
    return createAssignmentPreviewDispatch({
      ...shared,
      resolveTargetHost: resolveAssignmentContainerPreviewTarget
    });
  }
  return null;
}

async function resolveAssignmentContainerPreviewTarget() {
  let listed;
  try {
    listed = await runDocker([
      "ps",
      "-q",
      "--filter",
      `label=tutti.sim.assignment=${assignmentId}`
    ]);
  } catch {
    throw new Error("preview_target_unavailable");
  }
  const ids = listed.stdout.trim().split(/\s+/u).filter(Boolean);
  if (
    ids.length === 0 ||
    ids.length > maximumTerminals + maximumGenerations ||
    ids.some((value) => !/^[a-f0-9]{12,64}$/u.test(value))
  ) {
    throw new Error("preview_target_unavailable");
  }
  let inspected;
  try {
    inspected = JSON.parse((await runDocker(["inspect", ...ids])).stdout);
  } catch {
    throw new Error("preview_target_unavailable");
  }
  if (!Array.isArray(inspected)) throw new Error("preview_target_unavailable");
  const addresses = new Set();
  for (const container of inspected) {
    if (container?.State?.Running !== true) continue;
    const networks = container?.NetworkSettings?.Networks;
    if (!networks || typeof networks !== "object") continue;
    for (const network of Object.values(networks)) {
      const address = network?.IPAddress;
      if (isPrivateContainerAddress(address)) addresses.add(address);
    }
  }
  if (addresses.size !== 1) {
    throw new Error(
      addresses.size > 1
        ? "preview_target_ambiguous"
        : "preview_target_unavailable"
    );
  }
  return [...addresses][0];
}

function isPrivateContainerAddress(value) {
  if (typeof value !== "string" || !/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)) {
    return false;
  }
  const octets = value.split(".").map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  return (
    octets[0] === 10 ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
  );
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json"
  });
  response.end(data);
}

function requireAuth(request, response) {
  const authorization = request.headers.authorization ?? "";
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(authorization);
  if (!match) {
    sendJson(response, 401, { error: "missing_bearer_token" });
    return false;
  }
  if (!fixtureTokensEqual(match[1], fixtureBearerToken)) {
    sendJson(response, 403, { error: "invalid_bearer_token" });
    return false;
  }
  return true;
}

function fixtureTokensEqual(actual, expected) {
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest()
  );
}

async function readProcessInput(request) {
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
    if (bytes > maximumRequestBodyBytes) {
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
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
    throw new HttpError(400, "invalid_process_scope");
  }
  const keys = Object.keys(input).sort();
  if (keys.join(",") === "launchId") {
    if (typeof input.launchId !== "string" || !isIdentifier(input.launchId)) {
      throw new HttpError(400, "invalid_process_scope");
    }
    return { kind: "legacy", launchId: input.launchId };
  }
  const allowed = new Set([
    "attributes",
    "command",
    "metadata",
    "purpose",
    "runtimeSessionId"
  ]);
  if (keys.some((key) => !allowed.has(key))) {
    throw new HttpError(400, "invalid_process_scope");
  }
  if (
    typeof input.runtimeSessionId !== "string" ||
    !/^[A-Za-z0-9._~-]{1,256}$/u.test(input.runtimeSessionId)
  ) {
    throw new HttpError(400, "invalid_process_scope");
  }
  if (
    typeof input.purpose !== "undefined" &&
    (typeof input.purpose !== "string" || input.purpose.length > 128)
  ) {
    throw new HttpError(400, "invalid_process_scope");
  }
  const command = input.command;
  if (
    command === null ||
    typeof command !== "object" ||
    Array.isArray(command) ||
    Object.getPrototypeOf(command) !== Object.prototype ||
    typeof command.executable !== "string" ||
    command.executable.length < 1 ||
    command.executable.length > 512 ||
    !/^[A-Za-z0-9._/+:-]+$/u.test(command.executable)
  ) {
    throw new HttpError(400, "invalid_process_command");
  }
  const arguments_ = command.arguments ?? [];
  const environment = command.environment ?? [];
  if (
    !Array.isArray(arguments_) ||
    arguments_.length > 128 ||
    arguments_.some(
      (value) => typeof value !== "string" || value.length > 4096
    ) ||
    !Array.isArray(environment) ||
    environment.length > 128 ||
    environment.some(
      (value) =>
        typeof value !== "string" ||
        value.length > 4096 ||
        protectedProcessEnvironment(value)
    )
  ) {
    throw new HttpError(400, "invalid_process_command");
  }
  const cwd = normalizeProcessCwd(command.workingDirectory);
  const attributes = readProcessAttributes(input.attributes);
  const purpose = input.purpose ?? "";
  validateInteractiveProcessPolicy({
    arguments_,
    attributes,
    cwd,
    environment,
    executable: command.executable,
    purpose
  });
  return {
    attributes,
    command: {
      arguments: arguments_,
      environment,
      executable: command.executable,
      workingDirectory: cwd
    },
    kind: "interactive",
    metadata:
      input.metadata && typeof input.metadata === "object"
        ? input.metadata
        : {},
    purpose,
    runtimeSessionId: input.runtimeSessionId
  };
}

async function readProcessSettlementInput(request) {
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
    if (bytes > maximumRequestBodyBytes) {
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  const keys =
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.getPrototypeOf(input) === Object.prototype
      ? Object.keys(input).sort()
      : [];
  if (
    ![
      "metadata,runtimeSessionId",
      "expectedProcessId,metadata,runtimeSessionId"
    ].includes(keys.join(",")) ||
    typeof input.runtimeSessionId !== "string" ||
    !/^[A-Za-z0-9._~-]{1,256}$/u.test(input.runtimeSessionId) ||
    (input.expectedProcessId !== undefined &&
      (typeof input.expectedProcessId !== "string" ||
        input.expectedProcessId.length < 1 ||
        input.expectedProcessId.length > 256 ||
        containsControlCharacter(input.expectedProcessId))) ||
    input.metadata === null ||
    typeof input.metadata !== "object" ||
    Array.isArray(input.metadata) ||
    Object.getPrototypeOf(input.metadata) !== Object.prototype ||
    Object.keys(input.metadata).some(
      (key) => !["correlationId", "idempotencyKey"].includes(key)
    ) ||
    input.metadata.idempotencyKey !== input.runtimeSessionId ||
    (input.metadata.correlationId !== undefined &&
      (typeof input.metadata.correlationId !== "string" ||
        input.metadata.correlationId.length > 256))
  ) {
    console.warn(
      `[sim-runnerd] settlement input rejected keys=${keys.join(",")} metadataKeys=${Object.keys(
        input?.metadata ?? {}
      )
        .sort()
        .join(
          ","
        )} runtimeSessionShape=${typeof input?.runtimeSessionId} expectedProcessShape=${typeof input?.expectedProcessId}`
    );
    throw new HttpError(400, "invalid_process_settlement");
  }
  return {
    expectedProcessId: input.expectedProcessId,
    runtimeSessionId: input.runtimeSessionId
  };
}

function validateInteractiveProcessPolicy({
  arguments_,
  attributes,
  cwd,
  environment,
  executable,
  purpose
}) {
  const provider = attributes.provider;
  const policy = agentProcessPolicies[provider];
  if (
    purpose !== "agent" ||
    !policy ||
    executable !== policy.executable ||
    cwd !== "/workspace" ||
    !matchesFixedEnvironment(environment, policy.requestEnvironment) ||
    arguments_.length !== policy.requestArguments.length ||
    arguments_.some((value, index) => value !== policy.requestArguments[index])
  ) {
    throw new HttpError(400, "invalid_process_policy");
  }
}

function matchesFixedEnvironment(values, allowedValues) {
  if (values.length !== allowedValues.length) return false;
  const remaining = new Set(allowedValues);
  for (const value of values) {
    if (!remaining.delete(value)) return false;
  }
  return remaining.size === 0;
}

function protectedProcessEnvironment(value) {
  const separator = value.indexOf("=");
  if (separator < 1) return true;
  const name = value.slice(0, separator);
  return new Set([
    "DOCKER_HOST",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "HOME",
    "PATH"
  ]).has(name);
}

function normalizeProcessCwd(value) {
  if (value === undefined || value === null || value === "")
    return "/workspace";
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9._/-]+$/u.test(value)
  ) {
    throw new HttpError(400, "invalid_process_cwd");
  }
  const normalized = value.startsWith("/") ? value : `/workspace/${value}`;
  if (
    normalized !== "/workspace" &&
    (!normalized.startsWith("/workspace/") || normalized.includes(".."))
  ) {
    throw new HttpError(400, "invalid_process_cwd");
  }
  return normalized;
}

function readProcessAttributes(value) {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_process_attributes");
  }
  const entries = Object.entries(value);
  if (entries.length > 32)
    throw new HttpError(400, "invalid_process_attributes");
  const result = {};
  for (const [key, item] of entries) {
    if (
      !/^[A-Za-z0-9._-]{1,64}$/u.test(key) ||
      typeof item !== "string" ||
      item.length > 256
    ) {
      throw new HttpError(400, "invalid_process_attributes");
    }
    result[key] = item;
  }
  return result;
}

async function readGitInput(request) {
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
    if (bytes > maximumGitRequestBytes)
      throw new HttpError(413, "request_too_large");
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  const operations = new Set([
    "list-branches",
    "read-diff",
    "patch-support",
    "apply-patch"
  ]);
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !operations.has(input.operation)
  ) {
    throw new HttpError(400, "invalid_git_request");
  }
  const cwd = normalizeProcessCwd(input.cwd);
  if (input.operation !== "apply-patch")
    return { cwd, operation: input.operation };
  if (
    typeof input.diff !== "string" ||
    input.diff.length < 1 ||
    Buffer.byteLength(input.diff) > 2 * 1024 * 1024 ||
    input.diff.includes("\0") ||
    !["unstaged", "staged", "staged-and-unstaged"].includes(input.target)
  ) {
    throw new HttpError(400, "invalid_git_patch");
  }
  return {
    allowBinary: input.allowBinary === true,
    atomic: input.atomic === true,
    cwd,
    diff: input.diff,
    operation: input.operation,
    revert: input.revert === true,
    target: input.target
  };
}

function runWorkspaceGit(cwd, arguments_, stdin = "") {
  return new Promise((resolve, reject) => {
    const dockerArguments = [
      "run",
      "--rm",
      "--interactive",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "256m",
      "--cpus",
      "1",
      "--user",
      "1000:1000",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=16m",
      "--mount",
      `type=bind,src=${workspaceHostPath},dst=/workspace`,
      "--workdir",
      cwd,
      "--env",
      "HOME=/tmp",
      "--env",
      "GIT_CONFIG_COUNT=1",
      "--env",
      "GIT_CONFIG_KEY_0=safe.directory",
      "--env",
      "GIT_CONFIG_VALUE_0=/workspace",
      terminalImage,
      "git",
      "-C",
      cwd,
      ...arguments_
    ];
    const child = spawn("docker", dockerArguments, {
      env: {
        ...process.env,
        DOCKER_HOST: process.env.DOCKER_HOST ?? "tcp://docker-engine:2375"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const append = (target, chunk, current) => {
      if (
        !Buffer.isBuffer(chunk) ||
        current + chunk.length > maximumGitRequestBytes
      ) {
        child.kill("SIGKILL");
        return current;
      }
      target.push(Buffer.from(chunk));
      return current + chunk.length;
    };
    child.stdout.on("data", (chunk) => {
      stdoutBytes = append(stdout, chunk, stdoutBytes);
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes = append(stderr, chunk, stderrBytes);
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new HttpError(502, "git_execution_failed"));
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({
        exitCode: typeof code === "number" ? code : 1,
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdout: Buffer.concat(stdout).toString("utf8")
      });
    });
    child.stdin.end(stdin, "utf8");
  });
}

async function executeGitRequest(input) {
  const scope = { assignmentId, cwd: input.cwd };
  if (input.operation === "list-branches") {
    const branches = await runWorkspaceGit(input.cwd, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads"
    ]);
    const current = await runWorkspaceGit(input.cwd, [
      "branch",
      "--show-current"
    ]);
    if (branches.exitCode !== 0 || current.exitCode !== 0) {
      return { branches: { branches: [], currentBranch: "" }, scope };
    }
    const values = branches.stdout.split(/\r?\n/u).filter(Boolean);
    const currentBranch = current.stdout.trim();
    if (currentBranch && !values.includes(currentBranch))
      values.push(currentBranch);
    return { branches: { branches: values, currentBranch }, scope };
  }
  if (input.operation === "patch-support") {
    const root = await runWorkspaceGit(input.cwd, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (root.exitCode !== 0 || root.stdout.trim() !== input.cwd) {
      return {
        scope,
        support: { supported: false, root: "", errorCode: "not-git-repo" }
      };
    }
    return {
      scope,
      support: { supported: true, root: input.cwd, errorCode: "" }
    };
  }
  if (input.operation === "read-diff") {
    const root = await runWorkspaceGit(input.cwd, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (root.exitCode !== 0 || root.stdout.trim() !== input.cwd) {
      return {
        diff: {
          status: "not-git-repo",
          root: "",
          stagedPatch: "",
          unstagedPatch: "",
          untrackedPaths: []
        },
        scope
      };
    }
    const [staged, unstaged, untracked] = await Promise.all([
      runWorkspaceGit(input.cwd, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--cached"
      ]),
      runWorkspaceGit(input.cwd, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv"
      ]),
      runWorkspaceGit(input.cwd, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z"
      ])
    ]);
    if (
      staged.exitCode !== 0 ||
      unstaged.exitCode !== 0 ||
      untracked.exitCode !== 0
    ) {
      return {
        diff: {
          status: "not-git-repo",
          root: "",
          stagedPatch: "",
          unstagedPatch: "",
          untrackedPaths: []
        },
        scope
      };
    }
    return {
      diff: {
        status: "ready",
        root: input.cwd,
        stagedPatch: staged.stdout,
        unstagedPatch: unstaged.stdout,
        untrackedPaths: untracked.stdout.split("\0").filter(Boolean)
      },
      scope
    };
  }
  const root = await runWorkspaceGit(input.cwd, [
    "rev-parse",
    "--show-toplevel"
  ]);
  if (root.exitCode !== 0 || root.stdout.trim() !== input.cwd) {
    return {
      patch: {
        status: "error",
        appliedPaths: [],
        skippedPaths: [],
        conflictedPaths: [],
        errorCode: "not-git-repo"
      },
      scope
    };
  }
  const arguments_ = ["apply"];
  if (input.revert) arguments_.push("-R");
  if (input.allowBinary) arguments_.push("--binary");
  if (!input.atomic) arguments_.push("--3way");
  if (input.target === "staged") arguments_.push("--cached");
  if (input.target === "staged-and-unstaged") arguments_.push("--index");
  arguments_.push("-");
  const applied = await runWorkspaceGit(input.cwd, arguments_, input.diff);
  return {
    patch: {
      status: applied.exitCode === 0 ? "success" : "error",
      appliedPaths: [],
      skippedPaths: [],
      conflictedPaths: [],
      errorCode: ""
    },
    scope
  };
}

async function providerProjection(provider) {
  const now = new Date().toISOString();
  const ready =
    (await isAgentRuntimeAvailable()) &&
    Boolean(agentProcessPolicies[provider]);
  return {
    adapterInstalled: ready,
    assignmentId,
    authStatus: ready ? "authenticated" : "unknown",
    availability: ready ? "ready" : "not_installed",
    checkedAt: now,
    cliInstalled: ready,
    provider,
    reasonCode: ready ? "" : "runner_provider_not_installed"
  };
}

async function readTerminalInput(request) {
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
    if (bytes > maximumRequestBodyBytes) {
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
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
    throw new HttpError(400, "invalid_terminal_scope");
  }
  const allowedKeys = new Set([
    "cols",
    "cwd",
    "initialInput",
    "profileId",
    "rows",
    "sessionId"
  ]);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw new HttpError(400, "invalid_terminal_scope");
  }
  const cols =
    input.cols === undefined ? 120 : readTerminalDimension(input.cols);
  const rows =
    input.rows === undefined ? 36 : readTerminalDimension(input.rows);
  const cwd = normalizeWorkspaceCwd(input.cwd);
  const profileId = readOptionalTerminalText(input.profileId, 128);
  const sessionId = readOptionalTerminalText(input.sessionId, 256);
  if (sessionId !== "" && !/^[A-Za-z0-9._~-]+$/u.test(sessionId)) {
    throw new HttpError(400, "invalid_terminal_scope");
  }
  const initialInput = readOptionalTerminalText(
    input.initialInput,
    maximumTerminalInputBytes
  );
  return { cols, cwd, initialInput, profileId, rows, sessionId };
}

async function readResizeInput(request) {
  const input = await readTerminalInput(request);
  if (
    input.cwd !== "/workspace" ||
    input.initialInput !== "" ||
    input.profileId !== "" ||
    input.sessionId !== ""
  ) {
    throw new HttpError(400, "invalid_terminal_resize");
  }
  return { cols: input.cols, rows: input.rows };
}

function readTerminalDimension(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new HttpError(400, "invalid_terminal_dimensions");
  }
  return value;
}

function readOptionalTerminalText(value, maximumLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > maximumLength) {
    throw new HttpError(400, "invalid_terminal_scope");
  }
  return value;
}

function normalizeWorkspaceCwd(value) {
  if (value === undefined || value === null || value === "")
    return "/workspace";
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9._/-]+$/u.test(value)
  ) {
    throw new HttpError(400, "invalid_terminal_cwd");
  }
  const normalized = value.startsWith("/") ? value : `/workspace/${value}`;
  if (
    normalized !== "/workspace" &&
    (!normalized.startsWith("/workspace/") || normalized.includes(".."))
  ) {
    throw new HttpError(400, "invalid_terminal_cwd");
  }
  return normalized;
}

function shellCommand(executable, arguments_) {
  return [executable, ...arguments_].map(shellQuote).join(" ");
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function publicTerminal(record) {
  return {
    terminal: {
      cols: record.cols,
      createdAt: new Date(record.createdAt).toISOString(),
      cwd: record.cwd,
      endedAt: record.exitedAt ? new Date(record.exitedAt).toISOString() : null,
      id: record.terminalId,
      lastError: record.lastError,
      profileId: record.profileId || null,
      rows: record.rows,
      runtimeKind: "remote",
      status: record.state === "active" ? "running" : "exited",
      title: "Remote workspace terminal",
      updatedAt: new Date(record.updatedAt ?? record.createdAt).toISOString(),
      workspaceId: record.assignmentId
    }
  };
}

function publicTerminalList() {
  return {
    terminals: [...terminalsById.values()].map(
      (record) => publicTerminal(record).terminal
    ),
    workspaceId: assignmentId
  };
}

async function startGeneration(launchId) {
  const processId = `proc-${generationHash(launchId)}`;
  const containerName = `tutti-sim-runner-${generationHash(launchId)}`;
  let stdout;
  try {
    ({ stdout } = await runDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--label",
      `tutti.sim.assignment=${assignmentId}`,
      "--label",
      `tutti.sim.launch=${launchId}`,
      "--label",
      `tutti.sim.process=${processId}`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "64",
      "--memory",
      "64m",
      "--cpus",
      "0.25",
      "--user",
      "65532:65532",
      executionImage,
      "sleep",
      "3600"
    ]));
  } catch {
    throw new HttpError(502, "docker_start_failed");
  }
  const containerId = stdout.trim();
  if (!/^[a-f0-9]{12,64}$/u.test(containerId)) {
    throw new HttpError(502, "docker_start_failed");
  }
  const record = {
    assignmentId,
    containerId,
    containerName,
    createdAt: Date.now(),
    exitedAt: null,
    launchId,
    processId,
    state: "active"
  };
  processesById.set(processId, record);
  processesByLaunch.set(launchId, record);
  return record;
}

async function getOrStartGeneration(launchId) {
  const existing = processesByLaunch.get(launchId);
  if (existing) return { created: false, record: existing };
  const pending = startsByLaunch.get(launchId);
  if (pending) return { created: false, record: await pending };
  if (processesByLaunch.size >= maximumGenerations) {
    throw new HttpError(503, "generation_capacity_exceeded");
  }
  const start = startGeneration(launchId);
  startsByLaunch.set(launchId, start);
  try {
    return { created: true, record: await start };
  } finally {
    startsByLaunch.delete(launchId);
  }
}

async function getOrStartInteractiveProcess(input) {
  if (fencedLaunches.has(input.runtimeSessionId)) {
    throw new HttpError(409, "process_generation_settled");
  }
  const processId = `proc-${generationHash(input.runtimeSessionId)}`;
  const existing = processesById.get(processId);
  if (existing) {
    if (
      existing.attributes?.agentSessionId !== input.attributes.agentSessionId ||
      existing.attributes?.provider !== input.attributes.provider
    ) {
      throw new HttpError(409, "process_identity_conflict");
    }
    return { created: false, record: existing };
  }
  const pending = startsByLaunch.get(input.runtimeSessionId);
  if (pending) return { created: false, record: await pending };
  if (processesByLaunch.size >= maximumGenerations) {
    throw new HttpError(503, "generation_capacity_exceeded");
  }
  const start = startInteractiveProcess(input);
  startsByLaunch.set(input.runtimeSessionId, start);
  try {
    return { created: true, record: await start };
  } finally {
    startsByLaunch.delete(input.runtimeSessionId);
  }
}

async function startInteractiveProcess(input) {
  if (fencedLaunches.has(input.runtimeSessionId)) {
    throw new HttpError(409, "process_generation_settled");
  }
  if (!(await isAgentRuntimeAvailable())) {
    throw new HttpError(503, "agent_runtime_unavailable");
  }
  if (fencedLaunches.has(input.runtimeSessionId)) {
    throw new HttpError(409, "process_generation_settled");
  }
  const processId = `proc-${generationHash(input.runtimeSessionId)}`;
  const brokerToken = randomBytes(32).toString("base64url");
  const providerBaseUrl = childLlmBrokerUrl
    ? `${await resolveChildInternalUrl(childLlmBrokerUrl)}/internal/v1/agent-processes/${processId}/v1`
    : `${await resolveChildLlmProxyUrl()}/assignments/${assignmentId}/v1`;
  const providerToken = childLlmBrokerUrl
    ? brokerToken
    : await exchangeLlmToken();
  const agentRuntimeArguments = resolveAgentRuntimeArguments(
    input.attributes.provider,
    providerBaseUrl
  );
  const providerEnvironment = resolveAgentProviderEnvironment(
    input.attributes.provider,
    providerBaseUrl,
    providerToken
  );
  const existing = processesById.get(processId);
  if (existing) return { created: false, record: existing };
  if (processesByLaunch.size >= maximumGenerations) {
    throw new HttpError(503, "generation_capacity_exceeded");
  }
  const containerName = `tutti-sim-process-${generationHash(input.runtimeSessionId)}`;
  const dockerArguments = [
    "run",
    "--rm",
    "--interactive",
    "--name",
    containerName,
    "--label",
    `tutti.sim.assignment=${assignmentId}`,
    "--label",
    `tutti.sim.runtime-session=${input.runtimeSessionId}`,
    "--label",
    `tutti.sim.process=${processId}`,
    "--network",
    "bridge",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--memory",
    "256m",
    "--cpus",
    "1",
    "--user",
    "1000:1000",
    "--mount",
    `type=bind,src=${workspaceHostPath},dst=/workspace`,
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,noexec,size=64m",
    "--workdir",
    input.command.workingDirectory,
    "--env",
    "HOME=/tmp",
    "--env",
    "GIT_CONFIG_COUNT=1",
    "--env",
    "GIT_CONFIG_KEY_0=safe.directory",
    "--env",
    "GIT_CONFIG_VALUE_0=/workspace",
    "--env",
    "CODEX_HOME=/tmp/codex",
    "--env",
    `OPENAI_API_KEY=${providerToken}`,
    ...providerEnvironment.flatMap((value) => ["--env", value]),
    ...agentProcessPolicies[
      input.attributes.provider
    ].runnerEnvironment.flatMap((value) => ["--env", value]),
    agentRuntimeImage,
    ...agentRuntimeArguments
  ];
  const child = spawn("docker", dockerArguments, {
    env: {
      ...process.env,
      DOCKER_HOST: process.env.DOCKER_HOST ?? "tcp://docker-engine:2375"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const record = {
    assignmentId,
    child,
    command: input.command,
    containerName,
    createdAt: Date.now(),
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    launchId: input.runtimeSessionId,
    output: [],
    outputBytes: 0,
    processId,
    sequence: 0,
    socket: null,
    state: "active",
    runtimeSessionId: input.runtimeSessionId,
    kind: "interactive",
    attributes: { ...input.attributes },
    brokerToken
  };
  processesById.set(processId, record);
  processesByLaunch.set(input.runtimeSessionId, record);
  child.stdout.on("data", (chunk) =>
    appendProcessOutput(record, "stdout", chunk)
  );
  child.stderr.on("data", (chunk) =>
    appendProcessOutput(record, "stderr", chunk)
  );
  child.once("error", () => finishInteractiveProcess(record, 1));
  child.once("exit", (code, signal) =>
    finishInteractiveProcess(
      record,
      typeof code === "number" ? code : 1,
      signal
    )
  );
  return record;
}

function resolveAgentProviderEnvironment(
  provider,
  providerBaseUrl,
  providerToken
) {
  if (provider === "pi") {
    return [
      `TUTTI_PI_BASE_URL=${providerBaseUrl}`,
      "PI_CODING_AGENT_DIR=/tmp/pi-agent",
      "PI_CODING_AGENT_SESSION_DIR=/tmp/pi-sessions",
      "PI_OFFLINE=1",
      "PI_TELEMETRY=0"
    ];
  }
  if (provider !== "claude-code") return [];
  const anthropicBaseUrl = providerBaseUrl.replace(/\/v1\/?$/u, "");
  return [
    `ANTHROPIC_AUTH_TOKEN=${providerToken}`,
    `ANTHROPIC_BASE_URL=${anthropicBaseUrl}`,
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
  ];
}

function resolveAgentRuntimeArguments(provider, providerBaseUrl) {
  if (!agentProcessPolicies[provider]) {
    throw new HttpError(400, "invalid_process_policy");
  }
  if (provider !== "codex")
    return agentProcessPolicies[provider].requestArguments;
  const providerId = "tutti_sandbox";
  return [
    "app-server",
    "-c",
    `model_provider=${JSON.stringify(providerId)}`,
    "-c",
    `model_catalog_json=${JSON.stringify(codexModelCatalogPath)}`,
    "-c",
    `model_providers.${providerId}.name=${JSON.stringify("Tutti Sandbox")}`,
    "-c",
    `model_providers.${providerId}.base_url=${JSON.stringify(providerBaseUrl)}`,
    "-c",
    `model_providers.${providerId}.env_key=${JSON.stringify("OPENAI_API_KEY")}`,
    "-c",
    `model_providers.${providerId}.wire_api=${JSON.stringify("responses")}`
  ];
}

async function settleProcessGeneration(input) {
  const expectedProcessId = `proc-${generationHash(input.runtimeSessionId)}`;
  if (
    input.expectedProcessId !== undefined &&
    input.expectedProcessId !== expectedProcessId
  ) {
    throw new HttpError(409, "process_settlement_identity_conflict");
  }
  const settled = settledGenerations.get(input.runtimeSessionId);
  if (settled !== undefined) {
    if (settled !== (input.expectedProcessId ?? null)) {
      throw new HttpError(409, "process_settlement_identity_conflict");
    }
    return processSettlementProjection(input);
  }
  const pending = settlementsByLaunch.get(input.runtimeSessionId);
  if (pending) {
    await pending;
    const completed = settledGenerations.get(input.runtimeSessionId);
    if (completed !== (input.expectedProcessId ?? null)) {
      throw new HttpError(409, "process_settlement_identity_conflict");
    }
    return processSettlementProjection(input);
  }
  if (
    settledGenerations.size >= maximumSettledGenerations ||
    fencedLaunches.size >= maximumSettledGenerations
  ) {
    throw new HttpError(503, "process_settlement_capacity_exceeded");
  }

  fencedLaunches.add(input.runtimeSessionId);
  const settlement = performProcessSettlement(input, expectedProcessId);
  settlementsByLaunch.set(input.runtimeSessionId, settlement);
  try {
    await settlement;
    settledGenerations.set(
      input.runtimeSessionId,
      input.expectedProcessId ?? null
    );
    return processSettlementProjection(input);
  } finally {
    settlementsByLaunch.delete(input.runtimeSessionId);
  }
}

async function performProcessSettlement(input, expectedProcessId) {
  const pendingStart = startsByLaunch.get(input.runtimeSessionId);
  if (pendingStart) {
    await pendingStart.catch(() => undefined);
  }
  const record = processesByLaunch.get(input.runtimeSessionId);
  if (record && record.processId !== expectedProcessId) {
    throw new HttpError(409, "process_settlement_identity_conflict");
  }
  await reapDockerProcessGeneration(input.runtimeSessionId);
  if (record && record.state !== "exited") {
    finishInteractiveProcess(record, 137, "SIGKILL");
  }
  processesByLaunch.delete(input.runtimeSessionId);
  if (record) processesById.delete(record.processId);
}

async function reapDockerProcessGeneration(runtimeSessionId) {
  const filters = [
    "ps",
    "-aq",
    "--filter",
    `label=tutti.sim.assignment=${assignmentId}`,
    "--filter",
    `label=tutti.sim.runtime-session=${runtimeSessionId}`
  ];
  let result;
  try {
    result = await runDocker(filters);
  } catch {
    throw new HttpError(502, "process_settlement_failed");
  }
  const containerIds = result.stdout.trim().split(/\s+/u).filter(Boolean);
  if (
    containerIds.length > 1 ||
    containerIds.some((value) => !/^[a-f0-9]{12,64}$/u.test(value))
  ) {
    throw new HttpError(502, "process_settlement_failed");
  }
  if (containerIds.length === 1) {
    try {
      await runDocker(["rm", "--force", containerIds[0]]);
      result = await runDocker(filters);
    } catch {
      throw new HttpError(502, "process_settlement_failed");
    }
    if (result.stdout.trim() !== "") {
      throw new HttpError(502, "process_settlement_failed");
    }
  }
}

function processSettlementProjection(input) {
  return {
    ...(input.expectedProcessId === undefined
      ? {}
      : { expectedProcessId: input.expectedProcessId }),
    runtimeSessionId: input.runtimeSessionId,
    scopeId: assignmentId,
    sealed: true
  };
}

async function exchangeLlmToken() {
  if (llmProxyUrl === null || llmTokenExchangeToken === null) {
    throw new HttpError(503, "llm_token_exchange_unavailable");
  }
  let response;
  try {
    response = await fetch(
      `${llmProxyUrl}/internal/v1/assignments/${assignmentId}/tokens`,
      {
        body: "{}",
        headers: {
          Authorization: `Bearer ${llmTokenExchangeToken}`,
          "Content-Type": "application/json"
        },
        method: "POST",
        signal: AbortSignal.timeout(5_000)
      }
    );
  } catch {
    throw new HttpError(502, "llm_token_exchange_failed");
  }
  if (!response.ok) {
    await response.arrayBuffer();
    throw new HttpError(502, "llm_token_exchange_failed");
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "llm_token_exchange_failed");
  }
  if (
    body?.assignmentId !== assignmentId ||
    body?.tokenType !== "Bearer" ||
    typeof body.token !== "string" ||
    !/^[A-Za-z0-9_-]{20,1800}\.[A-Za-z0-9_-]{43}$/u.test(body.token)
  ) {
    throw new HttpError(502, "llm_token_exchange_failed");
  }
  return body.token;
}

async function resolveChildLlmProxyUrl() {
  if (llmProxyUrl === null) {
    throw new HttpError(503, "llm_proxy_unavailable");
  }
  const parsed = new URL(llmProxyUrl);
  if (/^[0-9a-f:.]+$/iu.test(parsed.hostname)) return llmProxyUrl;
  let address;
  try {
    address = (await lookup(parsed.hostname, { family: 4 })).address;
  } catch {
    throw new HttpError(503, "llm_proxy_unavailable");
  }
  parsed.hostname = address;
  return parsed.toString().replace(/\/$/u, "");
}

async function resolveChildInternalUrl(value) {
  const parsed = new URL(value);
  if (/^[0-9a-f:.]+$/iu.test(parsed.hostname)) {
    return value.replace(/\/$/u, "");
  }
  let address;
  try {
    address = (await lookup(parsed.hostname, { family: 4 })).address;
  } catch {
    throw new HttpError(503, "child_internal_service_unavailable");
  }
  parsed.hostname = address;
  return parsed.toString().replace(/\/$/u, "");
}

async function readLlmRequestBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumLlmRequestBodyBytes) {
      throw new HttpError(413, "llm_request_too_large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function authorizeAgentProcessBroker(request, record) {
  const value = request.headers.authorization ?? "";
  const expected = `Bearer ${record.brokerToken}`;
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

async function forwardAgentLlmRequest(request, response, record, protocol) {
  if (!authorizeAgentProcessBroker(request, record)) {
    throw new HttpError(401, "invalid_agent_process_broker_token");
  }
  if (record.state !== "active") {
    throw new HttpError(410, "agent_process_not_active");
  }
  const body = await readLlmRequestBody(request);
  const model = readAgentLlmModel(body);
  const send = async () => {
    const assignmentToken = await exchangeLlmToken();
    return fetch(`${llmProxyUrl}/assignments/${assignmentId}/v1/${protocol}`, {
      body,
      headers: {
        Accept: request.headers.accept ?? "text/event-stream",
        Authorization: `Bearer ${assignmentToken}`,
        "Content-Type": request.headers["content-type"] ?? "application/json"
      },
      method: "POST"
    });
  };
  let upstream = await send();
  if (upstream.status === 401) {
    await upstream.arrayBuffer();
    upstream = await send();
  }
  if (!upstream.ok) {
    console.warn(
      `[sim-runnerd] Agent LLM request failed process=${record.processId} protocol=${protocol} model=${model} status=${upstream.status} shape=${describeAgentLlmRequest(body)}`
    );
  }
  response.statusCode = upstream.status;
  for (const name of ["content-type", "cache-control", "x-request-id"]) {
    const value = upstream.headers.get(name);
    if (value !== null) response.setHeader(name, value);
  }
  if (upstream.body === null) {
    response.end();
    return;
  }
  Readable.fromWeb(upstream.body).pipe(response);
}

function describeAgentLlmRequest(body) {
  try {
    const input = JSON.parse(body.toString("utf8"));
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return "non_object";
    }
    const keys = Object.keys(input).sort().join(",");
    const messageCount = Array.isArray(input.messages)
      ? input.messages.length
      : -1;
    const contentKinds = Array.isArray(input.messages)
      ? [
          ...new Set(
            input.messages.flatMap((message) => {
              if (!Array.isArray(message?.content)) {
                return [typeof message?.content];
              }
              return message.content.map((item) =>
                typeof item?.type === "string" ? item.type : "unknown"
              );
            })
          )
        ]
          .sort()
          .join(",")
      : "none";
    return `keys:${keys};messages:${messageCount};content:${contentKinds}`;
  } catch {
    return "invalid_json";
  }
}

function readAgentLlmModel(body) {
  try {
    const input = JSON.parse(body.toString("utf8"));
    if (
      input !== null &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      typeof input.model === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.model)
    ) {
      return input.model;
    }
  } catch {
    // The LLM proxy remains authoritative for malformed request rejection.
  }
  return "invalid";
}

async function isAgentRuntimeAvailable() {
  if (!agentRuntimeConfigured || agentRuntimeImage === null) return false;
  try {
    const result = await runDocker(["image", "inspect", agentRuntimeImage]);
    return result.stdout.trim().startsWith("[");
  } catch {
    return false;
  }
}

function appendProcessOutput(record, type, chunk) {
  if (record.state !== "active" || !Buffer.isBuffer(chunk)) return;
  const remaining = maximumTerminalOutputBytes - record.outputBytes;
  if (remaining <= 0) return;
  const bytes = Buffer.from(chunk.subarray(0, remaining));
  record.output.push({ bytes, type });
  record.outputBytes += bytes.length;
  record.sequence += 1;
  sendProcessFrame(record, {
    bytesBase64: bytes.toString("base64"),
    seq: record.sequence,
    type
  });
  if (bytes.length < chunk.length) finishInteractiveProcess(record, 1);
}

function finishInteractiveProcess(record, code, signal = null) {
  if (record.state === "exited") return;
  record.exitedAt = Date.now();
  record.exitCode = code;
  record.exitSignal = signal;
  record.state = "exited";
  const stderr = summarizeProcessStderr(record);
  console.warn(
    `[sim-runnerd] Agent process exited assignment=${record.assignmentId} provider=${record.attributes?.provider ?? "unknown"} session=${record.attributes?.agentSessionId ?? "unknown"} process=${record.processId} code=${code} signal=${signal ?? "none"}${stderr ? ` stderr=${stderr}` : ""}`
  );
  sendProcessFrame(record, {
    exitCode: code,
    seq: record.sequence + 1,
    ...(signal ? { message: signal } : {}),
    type: "exit"
  });
  if (record.socket && !record.socket.destroyed) {
    record.socket.end(encodeWebSocketFrame(0x8, Buffer.from([0x03, 0xe8])));
  }
}

function summarizeProcessStderr(record) {
  const value = record.output
    .filter((entry) => entry.type === "stderr")
    .map((entry) => entry.bytes.toString("utf8"))
    .join("")
    .slice(-2_048)
    .replaceAll(/[\r\n\t]+/gu, " ")
    .replaceAll(/[^\x20-\x7e]/gu, "?")
    .replaceAll(
      /(?:api[_-]?key|authorization|bearer|token)\s*[=:]\s*\S+/giu,
      "[redacted]"
    )
    .trim();
  return JSON.stringify(value);
}

function sendProcessFrame(record, frame) {
  if (!record.socket || record.socket.destroyed) return;
  record.socket.write(
    encodeWebSocketFrame(0x1, Buffer.from(JSON.stringify(frame)))
  );
}

function attachProcessWebSocket(record, request, socket, head, afterSeq) {
  const key = request.headers["sec-websocket-key"];
  const accept = createHash("sha1")
    .update(`${key}${websocketGuid}`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n"),
    "ascii"
  );
  record.socket?.destroy();
  record.socket = socket;
  for (const output of record.output) {
    recordSequenceForOutput(record, output, afterSeq);
  }
  if (record.state === "exited") {
    sendProcessFrame(record, {
      exitCode: record.exitCode ?? 1,
      seq: record.sequence + 1,
      ...(record.exitSignal ? { message: record.exitSignal } : {}),
      type: "exit"
    });
  }
  installProcessProtocol(record, socket, head);
}

function recordSequenceForOutput(record, output, afterSeq) {
  const sequence = record.output.indexOf(output) + 1;
  if (sequence <= afterSeq) return;
  sendProcessFrame(record, {
    bytesBase64: output.bytes.toString("base64"),
    seq: sequence,
    type: output.type
  });
}

function installProcessProtocol(record, socket, initialData) {
  let buffered = Buffer.alloc(0);
  let settled = false;
  const close = (code = 1000) => {
    if (settled) return;
    settled = true;
    if (record.socket === socket) record.socket = null;
    if (!socket.destroyed)
      socket.end(
        encodeWebSocketFrame(0x8, Buffer.from([(code >> 8) & 255, code & 255]))
      );
  };
  const consume = (chunk) => {
    if (settled || !Buffer.isBuffer(chunk)) return;
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > maximumTerminalInputBytes) {
      close(1009);
      return;
    }
    while (!settled) {
      let frame;
      try {
        frame = decodeClientWebSocketFrame(buffered);
      } catch {
        close(1002);
        return;
      }
      if (!frame) return;
      buffered = buffered.subarray(frame.byteLength);
      if (frame.opcode === 0x8) {
        close();
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(encodeWebSocketFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode !== 0x1) {
        close(1002);
        return;
      }
      let message;
      try {
        message = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        close(1002);
        return;
      }
      if (message?.type === "input") {
        const input = decodeProcessInput(message);
        if (input === null || record.state !== "active") {
          close(1008);
          return;
        }
        reportClaudeSessionModel(record, input);
        record.child.stdin.write(input);
      } else if (message?.type === "close-input") {
        record.child.stdin.end();
      } else if (message?.type === "signal") {
        const signal = {
          interrupt: "SIGINT",
          terminate: "SIGTERM",
          kill: "SIGKILL"
        }[message.signal];
        if (!signal) {
          close(1008);
          return;
        }
        record.child.kill(signal);
      } else if (message?.type === "terminate") {
        record.child.kill("SIGTERM");
      } else if (message?.type === "kill") {
        record.child.kill("SIGKILL");
      } else {
        close(1002);
        return;
      }
    }
  };
  socket.on("data", consume);
  socket.once("close", () => {
    settled = true;
    if (record.socket === socket) record.socket = null;
  });
  socket.once("error", () => close(1011));
  if (initialData.length > 0) consume(initialData);
}

function reportClaudeSessionModel(record, input) {
  if (record.attributes?.provider !== "claude-code") return;
  try {
    const message = JSON.parse(input);
    if (message?.method !== "session/new") return;
    const options = message.params?._meta?.claudeCode?.options;
    const model = options?.model;
    const compatibilityModel = options?.extraArgs?.model;
    console.info(
      `[sim-runnerd] Claude session model process=${record.processId} model=${typeof model === "string" ? model : "missing"} compatibilityModel=${typeof compatibilityModel === "string" ? compatibilityModel : "missing"}`
    );
  } catch {
    // The ACP process remains responsible for malformed protocol input.
  }
}

function decodeProcessInput(message) {
  if (
    typeof message.bytesBase64 !== "string" ||
    message.bytesBase64.length > Math.ceil(maximumTerminalInputBytes / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      message.bytesBase64
    )
  ) {
    return null;
  }
  const bytes = Buffer.from(message.bytesBase64, "base64");
  if (
    bytes.length > maximumTerminalInputBytes ||
    bytes.toString("base64") !== message.bytesBase64
  ) {
    return null;
  }
  return bytes;
}

async function stopGeneration(record) {
  if (record.state === "exited") return record;
  const pending = stopsByProcess.get(record.processId);
  if (pending) return pending;
  const stop = (async () => {
    try {
      await runDocker(["kill", record.containerName]);
    } catch {
      throw new HttpError(502, "docker_stop_failed");
    }
    record.exitedAt = Date.now();
    record.state = "exited";
    return record;
  })();
  stopsByProcess.set(record.processId, stop);
  try {
    return await stop;
  } finally {
    stopsByProcess.delete(record.processId);
  }
}

function createTerminal({
  assignment,
  cwd,
  cols,
  initialInput,
  profileId,
  rows
}) {
  pruneExitedTerminals();
  if (terminalsById.size >= maximumTerminals) {
    throw new HttpError(503, "terminal_capacity_exceeded");
  }
  const terminalId = `term-${randomUUID()}`;
  const containerName = `tutti-sim-terminal-${generationHash(terminalId)}`;
  const terminalDockerArguments =
    terminalDockerSocket === null
      ? [
          "--add-host",
          "docker-engine:host-gateway",
          "--env",
          "DOCKER_HOST=tcp://docker-engine:2375"
        ]
      : [
          "--mount",
          `type=bind,src=${terminalDockerSocket},dst=/run/tutti-docker/docker.sock`,
          "--group-add",
          "2000",
          "--env",
          "DOCKER_HOST=unix:///run/tutti-docker/docker.sock"
        ];
  const dockerArguments = [
    "run",
    "--rm",
    "--interactive",
    "--tty",
    "--name",
    containerName,
    "--label",
    `tutti.sim.assignment=${assignment}`,
    "--label",
    `tutti.sim.terminal=${terminalId}`,
    "--network",
    "bridge",
    ...terminalDockerArguments,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--memory",
    "256m",
    "--cpus",
    "1",
    "--user",
    "1000:1000",
    "--mount",
    `type=bind,src=${workspaceHostPath},dst=/workspace`,
    "--workdir",
    cwd,
    terminalImage,
    "/bin/sh"
  ];
  const child = spawn(
    "script",
    ["-q", "-e", "-c", shellCommand("docker", dockerArguments), "/dev/null"],
    {
      env: {
        ...process.env,
        DOCKER_HOST: process.env.DOCKER_HOST ?? "tcp://docker-engine:2375"
      },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );
  const record = {
    assignmentId: assignment,
    child,
    cols,
    containerName,
    createdAt: Date.now(),
    cwd,
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    lastError: null,
    output: [],
    outputBytes: 0,
    profileId,
    rows,
    sequence: 0,
    socket: null,
    state: "active",
    terminalId,
    updatedAt: Date.now()
  };
  terminalsById.set(terminalId, record);
  child.stdout.on("data", (chunk) => appendTerminalOutput(record, chunk));
  child.stderr.on("data", (chunk) => appendTerminalOutput(record, chunk));
  child.once("error", (error) => {
    record.lastError = error instanceof Error ? error.message : String(error);
    finishTerminal(record, 1);
  });
  child.once("exit", (code, signal) => {
    finishTerminal(record, typeof code === "number" ? code : 1, signal);
  });
  if (initialInput) child.stdin.write(initialInput, "utf8");
  return record;
}

function appendTerminalOutput(record, chunk) {
  if (record.state !== "active" || !Buffer.isBuffer(chunk)) return;
  const remaining = maximumTerminalOutputBytes - record.outputBytes;
  if (remaining <= 0) return;
  const bytes = Buffer.from(chunk.subarray(0, remaining));
  record.output.push(bytes);
  record.outputBytes += bytes.length;
  record.sequence += 1;
  record.updatedAt = Date.now();
  sendTerminalFrame(record, {
    bytesBase64: bytes.toString("base64"),
    data: bytes.toString("utf8"),
    seq: record.sequence,
    sessionId: record.terminalId,
    type: "output"
  });
  if (bytes.length < chunk.length) {
    record.lastError = "terminal_output_limit_exceeded";
    finishTerminal(record, 1);
  }
}

function finishTerminal(record, code, signal = null) {
  if (record.state === "exited") return;
  record.exitedAt = Date.now();
  record.exitCode = code;
  record.exitSignal = signal;
  record.state = "exited";
  record.updatedAt = record.exitedAt;
  sendTerminalFrame(record, {
    code,
    sessionId: record.terminalId,
    ...(signal ? { signal } : {}),
    type: "exit"
  });
  if (record.socket && !record.socket.destroyed) {
    record.socket.end(encodeWebSocketFrame(0x8, Buffer.from([0x03, 0xe8])));
  }
}

function terminateTerminal(record) {
  if (record.state === "exited") return record;
  record.child.kill("SIGTERM");
  finishTerminal(record, 143, "SIGTERM");
  return record;
}

function sendTerminalFrame(record, frame) {
  if (!record.socket || record.socket.destroyed) return;
  record.socket.write(encodeWebSocketFrame(0x1, JSON.stringify(frame)));
}

function sendTerminalReplay(record, afterSeq) {
  if (!record.socket || record.socket.destroyed) return;
  if (afterSeq >= record.sequence) return;
  let sequence = record.sequence - record.output.length;
  for (const bytes of record.output) {
    sequence += 1;
    if (sequence <= afterSeq) continue;
    sendTerminalFrame(record, {
      bytesBase64: bytes.toString("base64"),
      data: bytes.toString("utf8"),
      seq: sequence,
      sessionId: record.terminalId,
      type: "output"
    });
  }
}

function attachTerminalWebSocket(record, request, socket, head, afterSeq) {
  const key = request.headers["sec-websocket-key"];
  const accept = createHash("sha1")
    .update(`${key}${websocketGuid}`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n"),
    "ascii"
  );
  record.socket?.destroy();
  record.socket = socket;
  sendTerminalFrame(record, {
    cwd: record.cwd,
    profileId: record.profileId || null,
    runtimeKind: "remote",
    sessionId: record.terminalId,
    title: "Remote workspace terminal",
    type: "metadata"
  });
  sendTerminalFrame(record, {
    sessionId: record.terminalId,
    status: record.state === "active" ? "running" : "exited",
    type: "state"
  });
  sendTerminalReplay(record, afterSeq);
  if (record.state === "exited") {
    sendTerminalFrame(record, {
      code: record.exitCode ?? 1,
      ...(record.exitSignal ? { signal: record.exitSignal } : {}),
      sessionId: record.terminalId,
      type: "exit"
    });
  }
  installTerminalProtocol(record, socket, head);
}

function installTerminalProtocol(record, socket, initialData) {
  let buffered = Buffer.alloc(0);
  let settled = false;
  const close = (code = 1000) => {
    if (settled) return;
    settled = true;
    if (record.socket === socket) record.socket = null;
    if (!socket.destroyed) {
      socket.end(
        encodeWebSocketFrame(0x8, Buffer.from([(code >> 8) & 255, code & 255]))
      );
    }
  };
  const consume = (chunk) => {
    if (settled || !Buffer.isBuffer(chunk)) return;
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > maximumTerminalInputBytes) {
      close(1009);
      return;
    }
    while (!settled) {
      let frame;
      try {
        frame = decodeClientWebSocketFrame(buffered);
      } catch {
        close(1002);
        return;
      }
      if (!frame) return;
      buffered = buffered.subarray(frame.byteLength);
      if (frame.opcode === 0x8) {
        close();
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(encodeWebSocketFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode !== 0x1) {
        close(1002);
        return;
      }
      let message;
      try {
        message = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        close(1002);
        return;
      }
      if (message?.type === "input") {
        const input = decodeTerminalInput(message);
        if (input === null || record.state !== "active") {
          close(1008);
          return;
        }
        record.child.stdin.write(input);
      } else if (message?.type === "resize") {
        try {
          record.cols = readTerminalDimension(message.cols);
          record.rows = readTerminalDimension(message.rows);
          record.updatedAt = Date.now();
        } catch {
          close(1008);
          return;
        }
      } else if (message?.type === "ping") {
        sendTerminalFrame(record, {
          sessionId: record.terminalId,
          type: "pong"
        });
      } else {
        close(1002);
        return;
      }
    }
  };
  socket.on("data", consume);
  socket.once("close", () => {
    settled = true;
    if (record.socket === socket) record.socket = null;
  });
  socket.once("error", () => close(1011));
  if (initialData.length > 0) consume(initialData);
}

function decodeTerminalInput(message) {
  if (
    typeof message.data !== "string" ||
    message.data.length > maximumTerminalInputBytes
  ) {
    return null;
  }
  if (message.encoding === "binary") {
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
        message.data
      )
    ) {
      return null;
    }
    return Buffer.from(message.data, "base64");
  }
  if (message.encoding !== undefined && message.encoding !== "utf8")
    return null;
  return Buffer.from(message.data, "utf8");
}

function pruneExitedTerminals() {
  for (const [terminalId, record] of terminalsById) {
    if (record.state === "exited" && record.socket === null) {
      terminalsById.delete(terminalId);
    }
  }
}

function decodeClientWebSocketFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const payloadLengthCode = second & 0x7f;
  let payloadLength = payloadLengthCode;
  let offset = 2;
  if (payloadLengthCode === 126) {
    if (buffer.length < 4) return null;
    payloadLength = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLengthCode === 127) {
    throw new Error("terminal WebSocket frame is too large");
  }
  if (
    (first & 0x80) === 0 ||
    (first & 0x70) !== 0 ||
    (second & 0x80) === 0 ||
    payloadLength > maximumTerminalInputBytes
  ) {
    throw new Error("terminal WebSocket frame is invalid");
  }
  const byteLength = offset + 4 + payloadLength;
  if (buffer.length < byteLength) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, byteLength));
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] ^= mask[index % 4];
  }
  return { byteLength, opcode: first & 0x0f, payload };
}

function encodeWebSocketFrame(opcode, value) {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  if (payload.length > 65_535) throw new Error("terminal frame too large");
  const header =
    payload.length <= 125
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([
          0x80 | opcode,
          126,
          payload.length >> 8,
          payload.length & 255
        ]);
  return Buffer.concat([header, payload]);
}

function publicProcess(record) {
  return {
    assignmentId: record.assignmentId,
    launchId: record.launchId,
    processId: record.processId,
    runtimeSessionId: record.launchId,
    state: record.state
  };
}

const requestHandler = async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { status: "ok", scope: "tutti-sim-runnerd" });
      return;
    }

    const agentLlmMatch =
      /^\/internal\/v1\/agent-processes\/([^/]+)\/v1\/(responses|messages)$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && agentLlmMatch) {
      const record = processesById.get(agentLlmMatch[1]);
      if (!record) throw new HttpError(404, "agent_process_not_found");
      await forwardAgentLlmRequest(request, response, record, agentLlmMatch[2]);
      return;
    }

    if (
      previewDispatch &&
      (await previewDispatch.handle(request, response, url))
    ) {
      return;
    }

    const settlementMatch =
      /^\/assignments\/([^/]+)\/process-settlements$/u.exec(url.pathname);
    if (request.method === "POST" && settlementMatch) {
      if (!requireAuth(request, response)) return;
      if (settlementMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_process_scope");
      }
      sendJson(
        response,
        200,
        await settleProcessGeneration(await readProcessSettlementInput(request))
      );
      return;
    }

    const startMatch = /^\/assignments\/([^/]+)\/processes$/u.exec(
      url.pathname
    );
    if (request.method === "POST" && startMatch) {
      if (!requireAuth(request, response)) return;
      if (startMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_process_scope");
      }
      const input = await readProcessInput(request);
      const result =
        input.kind === "legacy"
          ? await getOrStartGeneration(input.launchId)
          : await getOrStartInteractiveProcess(input);
      const { created, record } = result;
      sendJson(response, created ? 201 : 200, publicProcess(record));
      return;
    }

    const stopMatch = /^\/assignments\/([^/]+)\/processes\/([^/]+)$/u.exec(
      url.pathname
    );
    if (request.method === "DELETE" && stopMatch) {
      if (!requireAuth(request, response)) return;
      if (stopMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_process_scope");
      }
      const record = processesById.get(stopMatch[2]);
      if (!record) throw new HttpError(404, "process_not_found");
      sendJson(response, 200, publicProcess(await stopGeneration(record)));
      return;
    }

    const terminalCollectionMatch = /^\/assignments\/([^/]+)\/terminals$/u.exec(
      url.pathname
    );
    if (terminalCollectionMatch) {
      if (!requireAuth(request, response)) return;
      if (terminalCollectionMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_terminal_scope");
      }
      if (request.method === "GET") {
        sendJson(response, 200, publicTerminalList());
        return;
      }
      if (request.method === "POST") {
        const input = await readTerminalInput(request);
        const record = createTerminal({ assignment: assignmentId, ...input });
        sendJson(response, 201, publicTerminal(record));
        return;
      }
    }

    const gitMatch = /^\/assignments\/([^/]+)\/git$/u.exec(url.pathname);
    if (request.method === "POST" && gitMatch) {
      if (!requireAuth(request, response)) return;
      if (gitMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_git_scope");
      }
      sendJson(
        response,
        200,
        await executeGitRequest(await readGitInput(request))
      );
      return;
    }

    const terminalMatch = /^\/assignments\/([^/]+)\/terminals\/([^/]+)$/u.exec(
      url.pathname
    );
    if (terminalMatch) {
      if (!requireAuth(request, response)) return;
      if (terminalMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_terminal_scope");
      }
      const record = terminalsById.get(terminalMatch[2]);
      if (!record) throw new HttpError(404, "terminal_not_found");
      if (request.method === "GET") {
        sendJson(response, 200, publicTerminal(record));
        return;
      }
      if (request.method === "DELETE") {
        sendJson(response, 200, publicTerminal(terminateTerminal(record)));
        return;
      }
    }

    const resizeMatch =
      /^\/assignments\/([^/]+)\/terminals\/([^/]+)\/resize$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && resizeMatch) {
      if (!requireAuth(request, response)) return;
      if (resizeMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_terminal_scope");
      }
      const record = terminalsById.get(resizeMatch[2]);
      if (!record) throw new HttpError(404, "terminal_not_found");
      const { cols, rows } = await readResizeInput(request);
      record.cols = cols;
      record.rows = rows;
      record.updatedAt = Date.now();
      sendJson(response, 200, publicTerminal(record));
      return;
    }

    const snapshotMatch =
      /^\/assignments\/([^/]+)\/terminals\/([^/]+)\/snapshot$/u.exec(
        url.pathname
      );
    if (request.method === "GET" && snapshotMatch) {
      if (!requireAuth(request, response)) return;
      if (snapshotMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_terminal_scope");
      }
      const record = terminalsById.get(snapshotMatch[2]);
      if (!record) throw new HttpError(404, "terminal_not_found");
      const data = Buffer.concat(record.output);
      sendJson(response, 200, {
        snapshot: {
          bytesBase64: data.toString("base64"),
          data: data.toString("utf8"),
          fromSeq: data.length > 0 ? 1 : 0,
          toSeq: record.sequence,
          truncated: false,
          updatedAt: record.updatedAt
        }
      });
      return;
    }

    const closeGuardMatch =
      /^\/assignments\/([^/]+)\/terminals\/([^/]+)\/close-guard$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && closeGuardMatch) {
      if (!requireAuth(request, response)) return;
      if (closeGuardMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_terminal_scope");
      }
      const record = terminalsById.get(closeGuardMatch[2]);
      if (!record) throw new HttpError(404, "terminal_not_found");
      sendJson(response, 200, {
        guard: {
          leaderCommand: null,
          reason: record.state === "active" ? "running" : "not-running",
          requiresConfirmation: false,
          status: record.state === "active" ? "running" : "exited"
        }
      });
      return;
    }

    const providerModelsMatch =
      /^\/assignments\/([^/]+)\/providers\/([A-Za-z0-9._~-]+)\/models$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && providerModelsMatch) {
      if (!requireAuth(request, response)) return;
      if (providerModelsMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_provider_scope");
      }
      const runtimeAvailable = await isAgentRuntimeAvailable();
      sendJson(response, 200, {
        assignmentId,
        modelIds: runtimeAvailable
          ? (fixtureProviderModels[providerModelsMatch[2]] ?? [])
          : [],
        provider: providerModelsMatch[2]
      });
      return;
    }

    const providerProbeMatch =
      /^\/assignments\/([^/]+)\/providers\/([A-Za-z0-9._~-]+)\/probe$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && providerProbeMatch) {
      if (!requireAuth(request, response)) return;
      if (providerProbeMatch[1] !== assignmentId) {
        throw new HttpError(400, "invalid_provider_scope");
      }
      sendJson(response, 200, await providerProjection(providerProbeMatch[2]));
      return;
    }

    sendJson(response, 404, { error: "not_found" });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "runner_failed";
    console.warn(
      `[sim-runnerd] request failed method=${request.method ?? "unknown"} path=${url.pathname} status=${status} code=${code}`
    );
    sendJson(response, status, { error: code });
  }
};

const upgradeHandler = (request, socket, head) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const reject = (status, code) => {
    console.warn(
      `[sim-runnerd] WebSocket upgrade rejected path=${url.pathname} status=${status} code=${code}`
    );
    rejectUpgrade(socket, status, code);
  };
  if (previewDispatch && previewDispatch.handleUpgrade(request, socket, head)) {
    return;
  }
  const processMatch = /^\/assignments\/([^/]+)\/processes\/([^/]+)\/ws$/u.exec(
    url.pathname
  );
  if (processMatch) {
    if (
      processMatch[1] !== assignmentId ||
      !isAuthorized(request.headers.authorization) ||
      !isValidWebSocketHandshake(request)
    ) {
      reject(403, "invalid_process_upgrade");
      return;
    }
    const record = processesById.get(processMatch[2]);
    if (!record || record.kind !== "interactive") {
      reject(404, "process_not_found");
      return;
    }
    const runtimeSessionID = url.searchParams.get("runtimeSessionId");
    const afterSeqValues = url.searchParams.getAll("afterSeq");
    if (
      runtimeSessionID !== record.runtimeSessionId ||
      [...url.searchParams.keys()].some(
        (key) => key !== "runtimeSessionId" && key !== "afterSeq"
      ) ||
      afterSeqValues.length > 1 ||
      (afterSeqValues.length === 1 && !/^\d{1,16}$/u.test(afterSeqValues[0]))
    ) {
      reject(400, "invalid_process_scope");
      return;
    }
    const afterSeq = Number(afterSeqValues[0] ?? "0");
    if (!Number.isSafeInteger(afterSeq)) {
      reject(400, "invalid_process_scope");
      return;
    }
    console.log(
      `[sim-runnerd] Agent process stream attached session=${record.attributes?.agentSessionId ?? "unknown"} process=${record.processId}`
    );
    attachProcessWebSocket(record, request, socket, head, afterSeq);
    return;
  }
  const match = /^\/assignments\/([^/]+)\/terminals\/([^/]+)\/ws$/u.exec(
    url.pathname
  );
  if (!match) {
    reject(404, "not_found");
    return;
  }
  if (
    match[1] !== assignmentId ||
    !isAuthorized(request.headers.authorization) ||
    !isValidWebSocketHandshake(request)
  ) {
    reject(403, "invalid_terminal_upgrade");
    return;
  }
  const record = terminalsById.get(match[2]);
  if (!record) {
    reject(404, "terminal_not_found");
    return;
  }
  const afterSeqValues = url.searchParams.getAll("afterSeq");
  if (
    [...url.searchParams.keys()].some((key) => key !== "afterSeq") ||
    afterSeqValues.length > 1 ||
    (afterSeqValues.length === 1 && !/^\d{1,16}$/u.test(afterSeqValues[0]))
  ) {
    reject(400, "invalid_terminal_after_seq");
    return;
  }
  const afterSeq = Number(afterSeqValues[0] ?? "0");
  if (!Number.isSafeInteger(afterSeq)) {
    reject(400, "invalid_terminal_after_seq");
    return;
  }
  attachTerminalWebSocket(record, request, socket, head, afterSeq);
};

const server = createServer(requestHandler);
server.on("upgrade", upgradeHandler);

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-runnerd] listening on ${port}`);
});

if (mtlsServerOptions !== null && mtlsPort !== null) {
  const mtlsServer = createSecureServer(mtlsServerOptions, requestHandler);
  mtlsServer.on("upgrade", upgradeHandler);
  mtlsServer.listen(mtlsPort, () => {
    // eslint-disable-next-line no-console
    console.log(`[sim-runnerd] mTLS listening on ${mtlsPort}`);
  });
}

function generationHash(launchId) {
  return createHash("sha256")
    .update(`${assignmentId}\0${launchId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function isIdentifier(value) {
  return /^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value);
}

function readIdentifier(value) {
  if (!isIdentifier(value))
    throw new Error("invalid runner fixture identifier");
  return value;
}

function readFixtureToken(value) {
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid runner fixture token");
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid runner fixture port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) {
    throw new Error("invalid runner fixture port");
  }
  return parsed;
}

function readOptionalPort(value) {
  if (value === undefined || value === "") return null;
  return readPort(value);
}

function readOptionalRuntimeImage(value) {
  if (value === undefined || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9./_:@-]{0,255}$/u.test(value)
  ) {
    throw new Error("invalid agent runtime image");
  }
  return value;
}

function readOptionalTerminalDockerSocket(value) {
  if (value === undefined || value === "") return null;
  if (value !== "/run/tutti-docker/docker.sock") {
    throw new Error("invalid terminal Docker socket");
  }
  return value;
}

function readOptionalInternalUrl(value) {
  if (value === undefined || value === "") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid runner internal URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname
  ) {
    throw new Error("invalid runner internal URL");
  }
  return url.toString().replace(/\/$/u, "");
}

function readOptionalServiceToken(value) {
  if (value === undefined || value === "") return null;
  if (!/^[A-Za-z0-9._~-]{20,256}$/u.test(value)) {
    throw new Error("invalid runner service token");
  }
  return value;
}

function containsControlCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)) {
      return true;
    }
  }
  return false;
}

function readMTLSServerOptions() {
  const caPath = process.env.MTLS_CA_FILE ?? "";
  const certificatePath = process.env.MTLS_CERT_FILE ?? "";
  const keyPath = process.env.MTLS_KEY_FILE ?? "";
  const values = [
    process.env.MTLS_PORT ?? "",
    caPath,
    certificatePath,
    keyPath
  ];
  if (values.every((value) => value === "")) return null;
  if (mtlsPort === null || values.some((value) => value === "")) {
    throw new Error("incomplete runner mTLS configuration");
  }
  return {
    ca: [readTLSFile(caPath)],
    cert: readTLSFile(certificatePath),
    key: readTLSFile(keyPath),
    minVersion: "TLSv1.3",
    rejectUnauthorized: true,
    requestCert: true
  };
}

function readTLSFile(path) {
  if (!path.startsWith("/") || path.includes("\0")) {
    throw new Error("invalid runner mTLS file path");
  }
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size < 1 || info.size > 1024 * 1024) {
    throw new Error("invalid runner mTLS file");
  }
  return readFileSync(path);
}

function readWorkspaceHostPath(value) {
  if (
    typeof value !== "string" ||
    !/^\/[A-Za-z0-9._/-]{1,200}$/u.test(value) ||
    value.includes("..")
  ) {
    throw new Error("invalid runner workspace host path");
  }
  return value.replace(/\/+$/u, "") || "/";
}

function isAuthorized(value) {
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(value ?? "");
  return match !== null && fixtureTokensEqual(match[1], fixtureBearerToken);
}

function isValidWebSocketHandshake(request) {
  const connectionTokens = String(request.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  const key = request.headers["sec-websocket-key"];
  let decodedKey;
  try {
    decodedKey = Buffer.from(key ?? "", "base64");
  } catch {
    return false;
  }
  return (
    request.method === "GET" &&
    request.headers.upgrade?.toLowerCase() === "websocket" &&
    connectionTokens.includes("upgrade") &&
    request.headers["sec-websocket-version"] === "13" &&
    typeof key === "string" &&
    /^[A-Za-z0-9+/]{22}==$/u.test(key) &&
    decodedKey.length === 16
  );
}

function rejectUpgrade(socket, status, code) {
  const body = JSON.stringify({ error: code });
  socket.end(
    [
      `HTTP/1.1 ${status} Rejected`,
      "Connection: close",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body
    ].join("\r\n")
  );
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
