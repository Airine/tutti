import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const manualCheckNames = Object.freeze([
  "kasmVncLogin",
  "chineseAgentInput",
  "chineseTerminalInput",
  "agentGuiCreateStreamCancel",
  "terminalResizeReconnect",
  "dockerBuildRunCompose",
  "localhostPreview",
  "gitLabClonePushMergeRequest",
  "openAiResponses",
  "anthropicMessages",
  "remoteDesktopResponsiveness"
]);

const automatedCheckNames = Object.freeze([
  "chineseImeProcess",
  "dockerComposeBuildRun",
  "kasmVncHttps",
  "localDaemonProcess",
  "localhostPort",
  "rootlessDocker",
  "tuttiDesktopProcess"
]);
const preconditionNames = Object.freeze([
  "loopbackSshTunnelOnly",
  "noProductionCredentials",
  "syntheticDataOnly",
  "testGitLabRepositoryOnly"
]);
const newApiProtocolNames = Object.freeze([
  "anthropicMessages",
  "openAiResponses"
]);
const resultValues = new Set(["fail", "not-run", "pass"]);
const maximumInputBytes = 64 * 1024;
const requestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const fixedLimitations = Object.freeze([
  "Manual verdicts are reviewer assertions bound to one automated summary hash; they are not independently observed by this tool.",
  "This evidence is for a synthetic-data VDI experience PoC and is not a production security or tenant-isolation result.",
  "Container and named-volume teardown does not prove that the surrounding VM was destroyed.",
  "No prompt, response, source, screenshot, credential, log, or free-form reviewer note is accepted by this schema."
]);

export async function recordVdiPocAcceptance({
  automatedSummaryPath,
  expectedBaseImage,
  inputPath,
  outputPath
}) {
  const [automatedFile, manualFile] = await Promise.all([
    readBoundedJsonFile(automatedSummaryPath, "automated_summary_invalid"),
    readBoundedJsonFile(inputPath, "manual_acceptance_invalid")
  ]);
  const automatedSummary = decodeAutomatedVdiSummary(
    automatedFile.value,
    expectedBaseImage
  );
  const manual = decodeManualVdiAcceptance(manualFile.value);
  const evidence = createVdiAcceptanceEvidence({
    automatedSummary,
    automatedSummarySha256: createHash("sha256")
      .update(automatedFile.content)
      .digest("hex"),
    manual,
    recordedAt: new Date().toISOString()
  });
  await writeJsonAtomically(outputPath, evidence);
  return evidence;
}

export function decodeManualVdiAcceptance(value) {
  const record = readExactRecord(value, "manual acceptance", [
    "checks",
    "completedAt",
    "newApiEvidence",
    "participants",
    "preconditions",
    "schemaVersion",
    "scope"
  ]);
  if (
    record.schemaVersion !== 1 ||
    record.scope !== "public-vdi-experience-poc-manual-input" ||
    !Number.isSafeInteger(record.participants) ||
    record.participants < 1 ||
    record.participants > 3
  ) {
    fail("manual_acceptance_invalid");
  }

  const preconditionRecord = readExactRecord(
    record.preconditions,
    "manual acceptance preconditions",
    preconditionNames
  );
  const preconditions = {};
  for (const name of preconditionNames) {
    if (typeof preconditionRecord[name] !== "boolean") {
      fail("manual_acceptance_invalid");
    }
    preconditions[name] = preconditionRecord[name];
  }

  const checkRecord = readExactRecord(
    record.checks,
    "manual acceptance checks",
    manualCheckNames
  );
  const checks = {};
  for (const name of manualCheckNames) {
    if (!resultValues.has(checkRecord[name])) {
      fail("manual_acceptance_invalid");
    }
    checks[name] = checkRecord[name];
  }

  const newApiRecord = readExactRecord(
    record.newApiEvidence,
    "manual acceptance New API evidence",
    newApiProtocolNames
  );
  const newApiEvidence = {};
  for (const name of newApiProtocolNames) {
    const protocolRecord = readExactRecord(
      newApiRecord[name],
      `manual acceptance ${name}`,
      ["latencyMs", "requestId"]
    );
    const result = checks[name];
    if (result === "pass") {
      if (
        typeof protocolRecord.requestId !== "string" ||
        !requestIdPattern.test(protocolRecord.requestId) ||
        !Number.isSafeInteger(protocolRecord.latencyMs) ||
        protocolRecord.latencyMs < 0 ||
        protocolRecord.latencyMs > 600_000
      ) {
        fail("manual_acceptance_invalid");
      }
    } else if (
      protocolRecord.requestId !== null ||
      protocolRecord.latencyMs !== null
    ) {
      fail("manual_acceptance_invalid");
    }
    newApiEvidence[name] = {
      latencyMs: protocolRecord.latencyMs,
      requestId: protocolRecord.requestId
    };
  }

  return {
    checks,
    completedAt: readCanonicalTimestamp(
      record.completedAt,
      "manual_acceptance_invalid"
    ),
    newApiEvidence,
    participants: record.participants,
    preconditions,
    schemaVersion: 1,
    scope: record.scope
  };
}

export function decodeAutomatedVdiSummary(value, expectedBaseImage) {
  if (typeof expectedBaseImage !== "string" || expectedBaseImage.length === 0) {
    fail("automated_summary_invalid");
  }
  const record = readExactRecord(value, "automated summary", [
    "appImage",
    "baseImage",
    "checks",
    "kasmHttpsLatencyMs",
    "limitations",
    "schemaVersion",
    "scope",
    "startedAt",
    "status"
  ]);
  const appImage = readExactRecord(record.appImage, "automated AppImage", [
    "name",
    "sha256"
  ]);
  const checkRecord = readExactRecord(
    record.checks,
    "automated checks",
    automatedCheckNames
  );
  const latency = readExactRecord(
    record.kasmHttpsLatencyMs,
    "automated Kasm latency",
    ["p95", "samples"]
  );
  if (
    record.schemaVersion !== 1 ||
    record.scope !== "public-vdi-experience-poc" ||
    record.status !== "ok" ||
    record.baseImage !== expectedBaseImage ||
    typeof appImage.name !== "string" ||
    !/^[A-Za-z0-9._-]+\.AppImage$/u.test(appImage.name) ||
    typeof appImage.sha256 !== "string" ||
    !sha256Pattern.test(appImage.sha256) ||
    !Number.isSafeInteger(latency.p95) ||
    latency.p95 < 0 ||
    latency.p95 > 600_000 ||
    latency.samples !== 5 ||
    !Array.isArray(record.limitations) ||
    record.limitations.length !== 4
  ) {
    fail("automated_summary_invalid");
  }
  for (const name of automatedCheckNames) {
    if (checkRecord[name] !== true) fail("automated_summary_invalid");
  }
  for (const limitation of record.limitations) {
    if (
      typeof limitation !== "string" ||
      limitation.length < 1 ||
      limitation.length > 512 ||
      containsControlCharacters(limitation)
    ) {
      fail("automated_summary_invalid");
    }
  }
  return {
    appImage: { name: appImage.name, sha256: appImage.sha256 },
    baseImage: record.baseImage,
    kasmHttpsLatencyMs: { p95: latency.p95, samples: latency.samples },
    startedAt: readCanonicalTimestamp(
      record.startedAt,
      "automated_summary_invalid"
    )
  };
}

export function createVdiAcceptanceEvidence({
  automatedSummary,
  automatedSummarySha256,
  manual,
  recordedAt
}) {
  if (!sha256Pattern.test(automatedSummarySha256)) {
    fail("automated_summary_invalid");
  }
  if (Date.parse(manual.completedAt) < Date.parse(automatedSummary.startedAt)) {
    fail("manual_acceptance_invalid");
  }
  const canonicalRecordedAt = readCanonicalTimestamp(
    recordedAt,
    "manual_acceptance_invalid"
  );
  if (
    Date.parse(manual.completedAt) >
    Date.parse(canonicalRecordedAt) + 300_000
  ) {
    fail("manual_acceptance_invalid");
  }
  const passed =
    Object.values(manual.preconditions).every(Boolean) &&
    Object.values(manual.checks).every((result) => result === "pass");
  return {
    automatedSummary: {
      appImageSha256: automatedSummary.appImage.sha256,
      baseImage: automatedSummary.baseImage,
      kasmHttpsLatencyMs: automatedSummary.kasmHttpsLatencyMs,
      sha256: automatedSummarySha256,
      startedAt: automatedSummary.startedAt
    },
    checks: manual.checks,
    completedAt: manual.completedAt,
    limitations: [...fixedLimitations],
    newApiEvidence: manual.newApiEvidence,
    participants: manual.participants,
    preconditions: manual.preconditions,
    recordedAt: canonicalRecordedAt,
    schemaVersion: 1,
    scope: "public-vdi-experience-poc-acceptance",
    status: passed ? "passed" : "failed"
  };
}

async function readBoundedJsonFile(path, errorCode) {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.size < 2n ||
      before.size > BigInt(maximumInputBytes)
    ) {
      fail(errorCode);
    }
    const content = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(
        content,
        offset,
        content.length - offset,
        offset
      );
      if (bytesRead === 0) fail(errorCode);
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!sameOpenedFileSnapshot(before, after)) fail(errorCode);
    return { content, value: JSON.parse(content.toString("utf8")) };
  } catch {
    fail(errorCode);
  } finally {
    await handle?.close().catch(() => {});
  }
}

function sameOpenedFileSnapshot(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs
  );
}

async function writeJsonAtomically(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await rm(temporaryPath, { force: true });
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, path);
}

function readExactRecord(value, label, keys) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join(",") !== [...keys].sort().join(",")
  ) {
    fail(
      label.startsWith("automated")
        ? "automated_summary_invalid"
        : "manual_acceptance_invalid"
    );
  }
  return value;
}

function readCanonicalTimestamp(value, errorCode) {
  if (typeof value !== "string") fail(errorCode);
  const timestamp = Date.parse(value);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== value
  ) {
    fail(errorCode);
  }
  return value;
}

function containsControlCharacters(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 31 || codePoint === 127) return true;
  }
  return false;
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}
