import assert from "node:assert/strict";
import test from "node:test";

import {
  createDmgArtifactNotarizer,
  resolveNotarizationCredentialArgs
} from "../../apps/desktop/scripts/notarize-mac-dmg-artifacts.mjs";

test("desktop DMG notarization supports every signed-build credential mode", () => {
  assert.deepEqual(
    resolveNotarizationCredentialArgs({
      APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
      APPLE_API_KEY_ID: "TESTKEY",
      APPLE_API_ISSUER: "TESTISSUER"
    }),
    [
      "--key",
      "/tmp/AuthKey_TEST.p8",
      "--key-id",
      "TESTKEY",
      "--issuer",
      "TESTISSUER"
    ]
  );
  assert.deepEqual(
    resolveNotarizationCredentialArgs({
      APPLE_APP_SPECIFIC_PASSWORD: "app-specific-password",
      APPLE_ID: "release@example.test",
      APPLE_TEAM_ID: "TESTTEAM"
    }),
    [
      "--apple-id",
      "release@example.test",
      "--password",
      "app-specific-password",
      "--team-id",
      "TESTTEAM"
    ]
  );
  assert.deepEqual(
    resolveNotarizationCredentialArgs({
      APPLE_KEYCHAIN_PROFILE: "enterprise-notary"
    }),
    ["--keychain-profile", "enterprise-notary"]
  );
});

test("desktop DMG notarization rejects partial credential modes", () => {
  for (const [env, missingField] of [
    [{ APPLE_API_KEY: "/tmp/AuthKey_TEST.p8" }, "APPLE_API_KEY_ID"],
    [
      {
        APPLE_APP_SPECIFIC_PASSWORD: "app-specific-password",
        APPLE_ID: "release@example.test"
      },
      "APPLE_TEAM_ID"
    ]
  ]) {
    assert.throws(
      () => resolveNotarizationCredentialArgs(env),
      new RegExp(
        `Incomplete macOS notarization .* missing .*${missingField}`,
        "u"
      )
    );
  }
  assert.throws(
    () => resolveNotarizationCredentialArgs({ APPLE_KEYCHAIN_PROFILE: "   " }),
    /APPLE_KEYCHAIN_PROFILE must not be blank/u
  );
  assert.throws(
    () =>
      resolveNotarizationCredentialArgs({
        APPLE_API_KEY: "",
        APPLE_API_KEY_ID: "",
        APPLE_API_ISSUER: ""
      }),
    /APPLE_API_KEY must not be blank/u
  );
});

test("desktop DMG notarization rejects ambiguous credential modes", () => {
  assert.throws(
    () =>
      resolveNotarizationCredentialArgs({
        APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
        APPLE_API_KEY_ID: "TESTKEY",
        APPLE_API_ISSUER: "TESTISSUER",
        APPLE_APP_SPECIFIC_PASSWORD: "app-specific-password",
        APPLE_ID: "release@example.test",
        APPLE_TEAM_ID: "TESTTEAM",
        APPLE_KEYCHAIN_PROFILE: "enterprise-notary"
      }),
    /Multiple macOS notarization credential modes are configured \(api-key, apple-id, keychain-profile\)/u
  );
});

test("desktop DMG notarization still skips unsigned builds without credentials", async () => {
  let commands = 0;
  const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
    env: {},
    platform: "darwin",
    runCommand: async () => {
      commands += 1;
      return { stderr: "", stdout: "" };
    }
  });

  await notarizeMacDmgArtifacts({
    artifactPaths: ["/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"]
  });

  assert.equal(commands, 0);
});

test("desktop DMG notarization passes Apple ID and keychain credentials to notarytool", async () => {
  for (const [env, expectedArgs] of [
    [
      {
        APPLE_APP_SPECIFIC_PASSWORD: "app-specific-password",
        APPLE_ID: "release@example.test",
        APPLE_TEAM_ID: "TESTTEAM"
      },
      [
        "--apple-id",
        "release@example.test",
        "--password",
        "app-specific-password",
        "--team-id",
        "TESTTEAM"
      ]
    ],
    [
      { APPLE_KEYCHAIN_PROFILE: "enterprise-notary" },
      ["--keychain-profile", "enterprise-notary"]
    ]
  ]) {
    const calls = [];
    const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
      env,
      logger: { error() {}, log() {} },
      platform: "darwin",
      runCommand: async (command, args) => {
        calls.push([command, args]);
        return { stderr: "", stdout: "" };
      }
    });

    await notarizeMacDmgArtifacts({
      artifactPaths: ["/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"]
    });

    const submitCall = calls.find(
      ([, args]) => args[0] === "notarytool" && args[1] === "submit"
    );
    assert.ok(submitCall);
    assert.deepEqual(submitCall[1].slice(3, -3), expectedArgs);
  }
});

test("desktop DMG notarization never writes credential arguments to logs", async () => {
  const messages = [];
  const password = "CANARY_NOTARY_PASSWORD";
  const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
    env: {
      APPLE_APP_SPECIFIC_PASSWORD: password,
      APPLE_ID: "release@example.test",
      APPLE_TEAM_ID: "TESTTEAM"
    },
    logger: {
      error(message) {
        messages.push(String(message));
      },
      log(message) {
        messages.push(String(message));
      }
    },
    platform: "darwin",
    runCommand: async () => ({ stderr: "", stdout: "" })
  });

  await notarizeMacDmgArtifacts({
    artifactPaths: ["/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"]
  });

  assert.equal(messages.join("\n").includes(password), false);
  assert.equal(messages.join("\n").includes("--password"), false);
});

test("desktop DMG notarization retries transient notarytool submit failures", async () => {
  const calls = [];
  const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
    env: {
      APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
      APPLE_API_KEY_ID: "TESTKEY",
      APPLE_API_ISSUER: "TESTISSUER"
    },
    logger: {
      error() {},
      log() {}
    },
    maxSubmitAttempts: 2,
    platform: "darwin",
    retryDelayMs: 0,
    runCommand: async (command, args) => {
      calls.push([command, args]);

      if (args[0] === "notarytool" && args[1] === "submit") {
        const submitAttempts = calls.filter(
          ([, callArgs]) =>
            callArgs[0] === "notarytool" && callArgs[1] === "submit"
        ).length;

        if (submitAttempts === 1) {
          const error = new Error("notary service temporarily unavailable");
          error.stderr = "The Apple notary service is temporarily unavailable.";
          throw error;
        }
      }

      return { stderr: "", stdout: "" };
    }
  });

  await notarizeMacDmgArtifacts({
    artifactPaths: ["/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"]
  });

  const submitCalls = calls.filter(
    ([, args]) => args[0] === "notarytool" && args[1] === "submit"
  );
  const stapleCalls = calls.filter(
    ([, args]) => args[0] === "stapler" && args[1] === "staple"
  );

  assert.equal(submitCalls.length, 2);
  assert.equal(stapleCalls.length, 1);
});

test("desktop DMG notarization fetches logs for invalid submissions without retrying", async () => {
  const calls = [];
  const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
    env: {
      APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
      APPLE_API_KEY_ID: "TESTKEY",
      APPLE_API_ISSUER: "TESTISSUER"
    },
    logger: {
      error() {},
      log() {}
    },
    maxSubmitAttempts: 3,
    platform: "darwin",
    retryDelayMs: 0,
    runCommand: async (command, args) => {
      calls.push([command, args]);

      if (args[0] === "notarytool" && args[1] === "submit") {
        const error = new Error("notary submission invalid");
        error.stdout = JSON.stringify({
          id: "submission-id",
          status: "Invalid"
        });
        throw error;
      }

      return { stderr: "", stdout: "" };
    }
  });

  await assert.rejects(
    notarizeMacDmgArtifacts({
      artifactPaths: ["/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"]
    }),
    /notary submission invalid/
  );

  const submitCalls = calls.filter(
    ([, args]) => args[0] === "notarytool" && args[1] === "submit"
  );
  const logCalls = calls.filter(
    ([, args]) => args[0] === "notarytool" && args[1] === "log"
  );

  assert.equal(submitCalls.length, 1);
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0][1][2], "submission-id");
});

test("desktop DMG notarization submits multiple artifacts concurrently", async () => {
  let activeSubmits = 0;
  let maxConcurrentSubmits = 0;
  const calls = [];
  const notarizeMacDmgArtifacts = createDmgArtifactNotarizer({
    env: {
      APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
      APPLE_API_KEY_ID: "TESTKEY",
      APPLE_API_ISSUER: "TESTISSUER"
    },
    logger: {
      error() {},
      log() {}
    },
    platform: "darwin",
    runCommand: async (command, args) => {
      calls.push([command, args]);

      if (args[0] === "notarytool" && args[1] === "submit") {
        activeSubmits += 1;
        maxConcurrentSubmits = Math.max(maxConcurrentSubmits, activeSubmits);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeSubmits -= 1;
      }

      return { stderr: "", stdout: "" };
    }
  });

  await notarizeMacDmgArtifacts({
    artifactPaths: [
      "/tmp/Tutti-0.0.2-rc.17-mac-x64.dmg",
      "/tmp/Tutti-0.0.2-rc.17-mac-arm64.dmg",
      "/tmp/Tutti-0.0.2-rc.17-mac-universal.dmg"
    ]
  });

  const submitCalls = calls.filter(
    ([, args]) => args[0] === "notarytool" && args[1] === "submit"
  );
  const stapleCalls = calls.filter(
    ([, args]) => args[0] === "stapler" && args[1] === "staple"
  );

  assert.equal(submitCalls.length, 3);
  assert.equal(stapleCalls.length, 3);
  assert.ok(
    maxConcurrentSubmits > 1,
    `expected concurrent notary submissions, got max concurrency ${maxConcurrentSubmits}`
  );
});
