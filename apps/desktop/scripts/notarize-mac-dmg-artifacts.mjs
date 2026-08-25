import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const defaultMaxSubmitAttempts = 3;
const defaultRetryDelayMs = 15_000;
const notarizationCredentialModes = [
  {
    fields: ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"],
    name: "api-key"
  },
  {
    fields: ["APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"],
    name: "apple-id"
  },
  {
    fields: ["APPLE_KEYCHAIN_PROFILE"],
    name: "keychain-profile"
  }
];

function readCredentialValue(env, field) {
  const value = env[field];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `macOS notarization credential ${field} must not be blank.`
    );
  }
  return value;
}

export function resolveNotarizationCredentialArgs(env) {
  const completeModes = [];

  for (const mode of notarizationCredentialModes) {
    const values = new Map(
      mode.fields.map((field) => [field, readCredentialValue(env, field)])
    );
    const presentFields = mode.fields.filter((field) => values.get(field));
    if (presentFields.length === 0) {
      continue;
    }
    if (presentFields.length !== mode.fields.length) {
      const missingFields = mode.fields.filter((field) => !values.get(field));
      throw new Error(
        `Incomplete macOS notarization ${mode.name} credentials; missing ${missingFields.join(", ")}.`
      );
    }
    completeModes.push({ mode: mode.name, values });
  }

  if (completeModes.length === 0) {
    return null;
  }
  if (completeModes.length > 1) {
    throw new Error(
      `Multiple macOS notarization credential modes are configured (${completeModes.map(({ mode }) => mode).join(", ")}); configure exactly one.`
    );
  }

  const [{ mode, values }] = completeModes;
  if (mode === "api-key") {
    return [
      "--key",
      values.get("APPLE_API_KEY"),
      "--key-id",
      values.get("APPLE_API_KEY_ID"),
      "--issuer",
      values.get("APPLE_API_ISSUER")
    ];
  }
  if (mode === "apple-id") {
    return [
      "--apple-id",
      values.get("APPLE_ID"),
      "--password",
      values.get("APPLE_APP_SPECIFIC_PASSWORD"),
      "--team-id",
      values.get("APPLE_TEAM_ID")
    ];
  }
  return ["--keychain-profile", values.get("APPLE_KEYCHAIN_PROFILE")];
}

function formatOutput(value) {
  return typeof value === "string" ? value.trim() : "";
}

function logMessage(logger, message) {
  logger.log(`[notarize-dmg] ${message}`);
}

function writeCommandOutput(logger, result) {
  const stdout = formatOutput(result?.stdout);
  const stderr = formatOutput(result?.stderr);

  if (stdout.trim()) {
    logger.log(stdout);
  }
  if (stderr.trim()) {
    logger.error(stderr);
  }
}

function resolveDmgArtifactPaths(buildResult) {
  return [
    ...new Set(
      (buildResult.artifactPaths ?? []).filter((filePath) =>
        filePath.endsWith(".dmg")
      )
    )
  ].sort();
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonOutput(output) {
  const text = formatOutput(output);
  if (!text) {
    return undefined;
  }

  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readNotarySubmission(error) {
  const stdoutResult = parseJsonOutput(error?.stdout);
  const stderrResult = parseJsonOutput(error?.stderr);
  return stdoutResult ?? stderrResult;
}

function isNonRetryableSubmitFailure(error) {
  const submission = readNotarySubmission(error);
  return submission?.status === "Invalid";
}

export function createDmgArtifactNotarizer({
  env = process.env,
  logger = console,
  maxSubmitAttempts = defaultMaxSubmitAttempts,
  platform = process.platform,
  retryDelayMs = defaultRetryDelayMs,
  runCommand = execFileAsync,
  waitForRetry = wait
} = {}) {
  async function run(command, args, label) {
    logMessage(logger, label ?? `${command} ${args.join(" ")}`);
    try {
      const result = await runCommand(command, args, {
        maxBuffer: 1024 * 1024 * 20
      });
      writeCommandOutput(logger, result);
      return result;
    } catch (error) {
      writeCommandOutput(logger, error);
      throw error;
    }
  }

  async function logNotarySubmissionFailure(error, credentialArgs) {
    const submission = readNotarySubmission(error);
    if (!submission?.id) {
      return;
    }

    try {
      await run(
        "xcrun",
        ["notarytool", "log", submission.id, ...credentialArgs],
        `xcrun notarytool log ${submission.id}`
      );
    } catch {
      logMessage(logger, `unable to fetch notarytool log ${submission.id}`);
    }
  }

  async function submitDmgForNotarization(
    dmgPath,
    displayName,
    credentialArgs
  ) {
    const submitArgs = [
      "notarytool",
      "submit",
      dmgPath,
      ...credentialArgs,
      "--wait",
      "--output-format",
      "json"
    ];

    for (let attempt = 1; attempt <= maxSubmitAttempts; attempt += 1) {
      try {
        await run(
          "xcrun",
          submitArgs,
          `xcrun notarytool submit ${displayName} --wait`
        );
        return;
      } catch (error) {
        if (
          attempt >= maxSubmitAttempts ||
          isNonRetryableSubmitFailure(error)
        ) {
          await logNotarySubmissionFailure(error, credentialArgs);
          throw error;
        }

        logMessage(
          logger,
          `notarytool submit failed for ${displayName}; retrying (${attempt + 1}/${maxSubmitAttempts})`
        );
        await waitForRetry(retryDelayMs);
      }
    }
  }

  async function notarizeDmg(dmgPath, credentialArgs) {
    const displayName = path.basename(dmgPath);
    await submitDmgForNotarization(dmgPath, displayName, credentialArgs);
    await run("xcrun", ["stapler", "staple", "-v", dmgPath]);
    await run("xcrun", ["stapler", "validate", dmgPath]);
    await run("spctl", ["-a", "-vv", "-t", "install", dmgPath]);
  }

  return async function notarizeMacDmgArtifacts(buildResult) {
    if (platform !== "darwin") {
      return [];
    }
    const credentialArgs = resolveNotarizationCredentialArgs(env);
    if (!credentialArgs) {
      return [];
    }

    await Promise.all(
      resolveDmgArtifactPaths(buildResult).map((dmgPath) =>
        notarizeDmg(dmgPath, credentialArgs)
      )
    );

    return [];
  };
}

export default createDmgArtifactNotarizer();
