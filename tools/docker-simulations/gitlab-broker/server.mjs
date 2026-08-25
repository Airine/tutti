#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { URL } from "node:url";
import { promisify } from "node:util";

const port = readPort(process.env.PORT ?? "8083");
const repositoryRoot = resolve(process.env.REPOSITORY_ROOT ?? tmpdir());
const assignmentId = readIdentifier(
  process.env.ASSIGNMENT_ID ?? "assignment-local-demo"
);
const sandboxUserSlug = readIdentifier(
  process.env.SANDBOX_USER_SLUG ?? "intern-local"
);
const fixtureBearerToken = readFixtureToken(
  process.env.FIXTURE_BEARER_TOKEN ?? "fixture-gitlab-broker-token"
);
const targetBranch = "main";
const sandboxBranch = `sandbox/${sandboxUserSlug}/${assignmentId}`;
const repositoryPath = join(repositoryRoot, "tutti-sim-gitlab-assignment");
const bareRepositoryPath = join(repositoryRoot, "fixed-project.git");
const execFileAsync = promisify(execFile);
const maximumGitOutputBytes = 512 * 1024;
const maximumRequestBodyBytes = 4 * 1024;
const maximumSmartHttpBytes = 4 * 1024 * 1024;
const maximumIdempotencyRecords = 1_024;

let repositoryPromise;
let mergeRequest;
const ensureRecords = new Map();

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

async function readEmptyJsonBody(request) {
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
    throw new HttpError(400, "invalid_merge_request_intent");
  }
}

function readIdempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,128}$/u.test(value)) {
    throw new HttpError(400, "invalid_idempotency_key");
  }
  return value;
}

async function initializeRepository() {
  await mkdir(repositoryRoot, { recursive: true });
  await rm(repositoryPath, { force: true, recursive: true });
  await rm(bareRepositoryPath, { force: true, recursive: true });
  await runGit([
    "init",
    "-q",
    `--initial-branch=${targetBranch}`,
    repositoryPath
  ]);
  await runGit([
    "-C",
    repositoryPath,
    "config",
    "user.email",
    "sim@tutti.local"
  ]);
  await runGit(["-C", repositoryPath, "config", "user.name", "Tutti Sim"]);
  await writeFile(
    join(repositoryPath, "README.md"),
    "# Fixed assignment fixture\n"
  );
  await runGit(["-C", repositoryPath, "add", "--", "README.md"]);
  await runGit(["-C", repositoryPath, "commit", "-q", "-m", "initial"]);
  await runGit(["-C", repositoryPath, "checkout", "-q", "-b", sandboxBranch]);
  await runGit([
    "init",
    "-q",
    "--bare",
    `--initial-branch=${targetBranch}`,
    bareRepositoryPath
  ]);
  await runGit([
    "-C",
    bareRepositoryPath,
    "config",
    "http.receivepack",
    "true"
  ]);
  await runGit([
    "-C",
    repositoryPath,
    "remote",
    "add",
    "origin",
    bareRepositoryPath
  ]);
  await runGit([
    "-C",
    repositoryPath,
    "push",
    "-q",
    "origin",
    `refs/heads/${targetBranch}`,
    `refs/heads/${sandboxBranch}`
  ]);
  await installUpdateHook();
  return repositoryPath;
}

async function installUpdateHook() {
  const hookPath = join(bareRepositoryPath, "hooks", "update");
  const hookSource = [
    "#!/usr/bin/env node",
    'const { spawnSync } = require("node:child_process");',
    "const [refName, oldRevision, newRevision] = process.argv.slice(2);",
    `const allowedRef = ${JSON.stringify(`refs/heads/${sandboxBranch}`)};`,
    'const zeroRevision = "0".repeat(40);',
    "if (refName !== allowedRef || newRevision === zeroRevision) process.exit(1);",
    "if (oldRevision !== zeroRevision) {",
    '  const result = spawnSync("git", ["merge-base", "--is-ancestor", oldRevision, newRevision], { stdio: "ignore" });',
    "  if (result.status !== 0) process.exit(1);",
    "}"
  ].join("\n");
  await writeFile(hookPath, `${hookSource}\n`, { mode: 0o755 });
  await chmod(hookPath, 0o755);
}

function getRepository() {
  if (!repositoryPromise) {
    repositoryPromise = initializeRepository().catch((error) => {
      repositoryPromise = undefined;
      throw error;
    });
  }
  return repositoryPromise;
}

async function readGitDiff(path, staged) {
  const args = ["-C", path, "diff", "--no-ext-diff", "--no-textconv"];
  if (staged) args.push("--cached");
  args.push("--");
  const { stdout } = await runGit(args);
  return stdout;
}

async function readGitStatus(path) {
  const [{ stdout }, { stdout: branchOutput }] = await Promise.all([
    runGit(["-C", path, "status", "--porcelain=v1"]),
    runGit(["-C", path, "branch", "--show-current"])
  ]);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const line of stdout.split("\n").filter(Boolean)) {
    const index = line[0];
    const worktree = line[1];
    const path = line.slice(3);
    if (index !== " " && index !== "?") staged.push(path);
    if (worktree !== " " && worktree !== "?") unstaged.push(path);
    if (index === "?") untracked.push(path);
  }
  return {
    branch: branchOutput.trim(),
    staged,
    unstaged,
    untracked
  };
}

async function ensureMergeRequest(idempotencyKey) {
  const { stdout } = await runGit([
    "--git-dir",
    bareRepositoryPath,
    "rev-parse",
    `refs/heads/${sandboxBranch}`
  ]);
  const sourceRevision = stdout.trim();
  if (!/^[0-9a-f]{40,64}$/u.test(sourceRevision)) {
    throw new Error("invalid Git revision");
  }
  const requestFingerprint = `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        assignmentId,
        sourceBranch: sandboxBranch,
        sourceRevision,
        targetBranch
      }),
      "utf8"
    )
    .digest("hex")}`;
  const existing = ensureRecords.get(idempotencyKey);
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      throw new HttpError(409, "idempotency_key_conflict");
    }
    return {
      result: existing.result,
      status: 200,
      outcome: "replayed",
      requestFingerprint
    };
  }
  if (ensureRecords.size >= maximumIdempotencyRecords) {
    throw new HttpError(503, "idempotency_capacity_exceeded");
  }
  if (!mergeRequest || mergeRequest.sourceRevision !== sourceRevision) {
    mergeRequest = {
      id: 1,
      sourceBranch: sandboxBranch,
      sourceRevision,
      state: "opened",
      targetBranch,
      title: "Simulated fixed-assignment merge request",
      version: (mergeRequest?.version ?? 0) + 1,
      webUrl: `http://localhost:${port}/sim-mr/1`
    };
  }
  const result = structuredClone(mergeRequest);
  ensureRecords.set(idempotencyKey, { requestFingerprint, result });
  return { result, status: 201, outcome: "applied", requestFingerprint };
}

async function readBoundedRequestBody(request, maximumBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumBytes) {
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

function readSmartHttpRoute(request, url) {
  const match = new RegExp(
    `^/assignments/([^/]+)/git/smart/fixed-project\\.git/(info/refs|git-upload-pack|git-receive-pack)$`,
    "u"
  ).exec(url.pathname);
  if (!match) return null;
  const action = match[2];
  if (action === "info/refs") {
    const services = url.searchParams.getAll("service");
    if (
      request.method !== "GET" ||
      [...url.searchParams.keys()].some((key) => key !== "service") ||
      services.length !== 1 ||
      !["git-receive-pack", "git-upload-pack"].includes(services[0])
    ) {
      throw new HttpError(400, "invalid_git_smart_request");
    }
  } else {
    const expectedContentType = `application/x-${action}-request`;
    const contentLength = request.headers["content-length"];
    if (
      request.method !== "POST" ||
      url.search !== "" ||
      request.headers["content-type"] !== expectedContentType ||
      request.headers["content-encoding"] !== undefined ||
      (contentLength !== undefined &&
        (!/^\d{1,10}$/u.test(contentLength) ||
          Number(contentLength) > maximumSmartHttpBytes))
    ) {
      throw new HttpError(400, "invalid_git_smart_request");
    }
  }
  return { action, assignmentId: match[1] };
}

async function runGitHttpBackend(request, response, url, action) {
  const requestBody =
    request.method === "POST"
      ? await readBoundedRequestBody(request, maximumSmartHttpBytes)
      : Buffer.alloc(0);
  const child = spawn("git", ["http-backend"], {
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_HTTP_EXPORT_ALL: "1",
      GIT_PROJECT_ROOT: repositoryRoot,
      PATH: process.env.PATH,
      PATH_INFO: `/fixed-project.git/${action}`,
      QUERY_STRING: url.search.slice(1),
      REMOTE_USER: sandboxUserSlug,
      REQUEST_METHOD: request.method,
      ...(request.method === "POST"
        ? { CONTENT_LENGTH: String(requestBody.length) }
        : {}),
      ...(request.headers["content-type"]
        ? { CONTENT_TYPE: request.headers["content-type"] }
        : {})
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const stdout = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  child.stdout.on("data", (chunk) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes <= maximumSmartHttpBytes) stdout.push(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
  });
  child.stdin.end(requestBody);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 10_000);
  const exitCode = await new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", resolveExit);
  }).finally(() => clearTimeout(timeout));
  if (
    timedOut ||
    exitCode !== 0 ||
    stdoutBytes > maximumSmartHttpBytes ||
    stderrBytes > maximumSmartHttpBytes
  ) {
    throw new HttpError(502, "git_smart_backend_failed");
  }
  sendGitHttpBackendResponse(response, Buffer.concat(stdout, stdoutBytes));
}

function sendGitHttpBackendResponse(response, output) {
  const headerEnd = output.indexOf("\r\n\r\n");
  if (headerEnd < 0 || headerEnd > 8 * 1024) {
    throw new HttpError(502, "git_smart_backend_failed");
  }
  const headerLines = output
    .subarray(0, headerEnd)
    .toString("ascii")
    .split("\r\n");
  let status = 200;
  let contentType;
  for (const line of headerLines) {
    if (line.startsWith("Status: ")) {
      const match = /^Status: (\d{3})(?: |$)/u.exec(line);
      if (!match) throw new HttpError(502, "git_smart_backend_failed");
      status = Number(match[1]);
    } else if (line.toLowerCase().startsWith("content-type: ")) {
      contentType = line.slice("content-type: ".length);
    }
  }
  if (
    !contentType ||
    !/^application\/x-git-(?:receive|upload)-pack-(?:advertisement|result)$/u.test(
      contentType
    )
  ) {
    throw new HttpError(502, "git_smart_backend_failed");
  }
  const body = output.subarray(headerEnd + 4);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": body.length,
    "Content-Type": contentType
  });
  response.end(body);
}

function readDiffQuery(url) {
  if ([...url.searchParams.keys()].some((key) => key !== "staged")) return null;
  const stagedValues = url.searchParams.getAll("staged");
  if (
    stagedValues.length > 1 ||
    (stagedValues.length === 1 && !["false", "true"].includes(stagedValues[0]))
  ) {
    return null;
  }
  return stagedValues[0] === "true";
}

async function runGit(arguments_) {
  return execFileAsync("git", arguments_, {
    encoding: "utf8",
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: process.env.PATH
    },
    maxBuffer: maximumGitOutputBytes,
    timeout: 10_000
  });
}

const server = createServer((request, response) => {
  void handleRequest(request, response).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "git_command_failed";
    sendJson(response, status, { error: code });
  });
});

async function handleRequest(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");

  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { status: "ok", scope: "tutti-sim-gitlab-broker" });
    return;
  }

  const smartHttpRoute = readSmartHttpRoute(request, url);
  if (smartHttpRoute) {
    if (!requireAuth(request, response)) return;
    if (smartHttpRoute.assignmentId !== assignmentId) {
      sendJson(response, 404, { error: "assignment_not_found" });
      return;
    }
    await getRepository();
    await runGitHttpBackend(request, response, url, smartHttpRoute.action);
    return;
  }

  const ensureMatch = /^\/assignments\/([^/]+)\/git\/mr\/ensure$/u.exec(
    url.pathname
  );
  if (request.method === "POST" && ensureMatch) {
    if (!requireAuth(request, response)) return;
    if (ensureMatch[1] !== assignmentId) {
      sendJson(response, 404, { error: "assignment_not_found" });
      return;
    }
    if (url.search !== "") {
      throw new HttpError(400, "invalid_query");
    }
    const idempotencyKey = readIdempotencyKey(request);
    await readEmptyJsonBody(request);
    await getRepository();
    const ensured = await ensureMergeRequest(idempotencyKey);
    sendJson(response, ensured.status, {
      assignmentId,
      mergeRequest: ensured.result,
      receipt: {
        idempotencyKey,
        outcome: ensured.outcome,
        requestFingerprint: ensured.requestFingerprint
      }
    });
    return;
  }

  const match = /^\/assignments\/([^/]+)\/git\/(status|diff|mr)$/u.exec(
    url.pathname
  );
  if (request.method !== "GET" || !match) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  if (!requireAuth(request, response)) return;
  if (match[1] !== assignmentId) {
    sendJson(response, 404, { error: "assignment_not_found" });
    return;
  }

  const action = match[2];
  const staged = action === "diff" ? readDiffQuery(url) : false;
  if (
    (action === "diff" && staged === null) ||
    (action !== "diff" && url.search !== "")
  ) {
    sendJson(response, 400, { error: "invalid_query" });
    return;
  }

  const path = await getRepository();
  if (action === "status") {
    sendJson(response, 200, {
      assignmentId,
      ...(await readGitStatus(path))
    });
    return;
  }
  if (action === "diff") {
    sendJson(response, 200, {
      assignmentId,
      binaryFiles: [],
      diff: await readGitDiff(path, staged),
      staged
    });
    return;
  }
  sendJson(response, 200, {
    assignmentId,
    mergeRequests: mergeRequest ? [mergeRequest] : []
  });
}

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-gitlab-broker] listening on ${port}`);
});

function readIdentifier(value) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)) {
    throw new Error("invalid fixed Git broker identifier");
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid Git broker port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) throw new Error("invalid Git broker port");
  return parsed;
}

function readFixtureToken(value) {
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Git broker fixture token");
  }
  return value;
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
