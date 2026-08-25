import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertEnterprisePlatformEncryption,
  createElectronEnterpriseDesktopAuthentication,
  createElectronEnterpriseDesktopAuthenticationFromRuntime,
  type ElectronEnterpriseAuthenticationRuntime,
  validateEnterpriseAuthorizationBrowserUrl
} from "./electronAuthentication.ts";
import type {
  EnterpriseOIDCConfig,
  EnterpriseOIDCTokenClient
} from "./oidc.ts";

const config: EnterpriseOIDCConfig = {
  authorizationEndpoint: "https://identity.example.test/oauth/authorize",
  clientId: "enterprise-desktop",
  credentialKey: "enterprise-refresh",
  redirectUri: "tutti-enterprise://oidc/callback",
  scopes: ["openid", "profile"]
};
const tokenCredentialContext = {
  clientId: config.clientId,
  issuer: "https://identity.example.test/",
  revocationEndpoint: "https://identity.example.test/oauth/revoke",
  tokenEndpoint: "https://identity.example.test/oauth/token"
} as const;

test("Electron authentication fails before opening a browser when encryption is unavailable", async () => {
  let opened = 0;
  let userDataReads = 0;
  const authentication = await createElectronEnterpriseDesktopAuthentication(
    { config, tokenClient: unusedTokenClient() },
    async () => ({
      app: {
        getPath() {
          userDataReads += 1;
          return "/must-not-be-read";
        }
      },
      safeStorage: {
        decryptString() {
          throw new Error("must not decrypt");
        },
        encryptString() {
          throw new Error("must not encrypt");
        },
        isEncryptionAvailable() {
          return false;
        }
      },
      shell: {
        async openExternal() {
          opened += 1;
        }
      }
    })
  );

  await assert.rejects(authentication.prepare(), /storage is unavailable/u);
  assert.equal(opened, 0);
  assert.equal(userDataReads, 0);
});

test("Electron authentication resolves userData lazily and persists only encrypted refresh state", async () => {
  const initialRoot = await mkdtemp(join(tmpdir(), "tutti-auth-initial-"));
  const selectedRoot = await mkdtemp(join(tmpdir(), "tutti-auth-selected-"));
  let currentUserData = initialRoot;
  let encryptionAvailable = true;
  let userDataReads = 0;
  let openedCount = 0;
  let resolveBrowserOpened: (url: string) => void = () => undefined;
  const browserOpened = new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("timed out waiting for authentication browser")),
      5_000
    );
    resolveBrowserOpened = (url) => {
      clearTimeout(timeout);
      resolve(url);
    };
  });
  const tokenClient: EnterpriseOIDCTokenClient = {
    credentialContext: tokenCredentialContext,
    async exchangeAuthorizationCode() {
      return {
        accessToken: "memory-only-access-token",
        expiresAtUnixMs: Date.now() + 60_000,
        refreshCredential: "persisted-refresh-token",
        subject: "subject-1"
      };
    },
    async refresh() {
      throw new Error("unexpected refresh");
    },
    async revoke() {
      throw new Error("unexpected revoke");
    }
  };
  const runtime: ElectronEnterpriseAuthenticationRuntime = {
    app: {
      getPath(name) {
        assert.equal(name, "userData");
        userDataReads += 1;
        return currentUserData;
      }
    },
    safeStorage: {
      decryptString(encrypted) {
        return encrypted
          .subarray(4)
          .toString("utf8")
          .split("")
          .reverse()
          .join("");
      },
      encryptString(plainText) {
        return Buffer.from(`enc:${plainText.split("").reverse().join("")}`);
      },
      isEncryptionAvailable() {
        return encryptionAvailable;
      }
    },
    shell: {
      async openExternal(url) {
        openedCount += 1;
        resolveBrowserOpened(url);
      }
    }
  };
  const authentication = await createElectronEnterpriseDesktopAuthentication(
    { config, tokenClient },
    async () => runtime
  );

  assert.equal(userDataReads, 0);
  currentUserData = selectedRoot;
  const prepared = authentication.prepare();
  const openedUrl = await browserOpened;
  assert.equal(openedCount, 1);

  const authorizationUrl = new URL(openedUrl);
  assert.equal(authorizationUrl.origin, "https://identity.example.test");
  assert.equal(authorizationUrl.pathname, "/oauth/authorize");
  assert.equal(authorizationUrl.searchParams.get("client_id"), config.clientId);
  assert.equal(
    authorizationUrl.searchParams.get("code_challenge_method"),
    "S256"
  );
  assert.equal(authorizationUrl.searchParams.has("access_token"), false);
  assert.equal(authorizationUrl.searchParams.has("refresh_token"), false);

  const callback = new URL(config.redirectUri);
  callback.searchParams.set("code", "authorization-code");
  callback.searchParams.set(
    "state",
    authorizationUrl.searchParams.get("state") ?? ""
  );
  assert.equal(authentication.handleCallbackUrl(callback.toString()), true);
  await prepared;

  assert.equal(userDataReads > 0, true);
  assert.deepEqual(await readdir(initialRoot), []);
  const credentialDirectory = join(selectedRoot, "enterprise-credentials");
  const files = await readdir(credentialDirectory);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.includes(config.credentialKey), false);
  const diskBytes = await readFile(join(credentialDirectory, files[0] ?? ""));
  assert.equal(diskBytes.includes("persisted-refresh-token"), false);
  assert.equal(diskBytes.includes("memory-only-access-token"), false);
  assert.equal(
    await authentication.getValidAccessToken(),
    "memory-only-access-token"
  );

  encryptionAvailable = false;
  currentUserData = initialRoot;
  await assert.rejects(authentication.logout(), /logout cleanup failed/u);
  assert.deepEqual(await readdir(credentialDirectory), []);
  assert.deepEqual(await readdir(initialRoot), []);
});

test("Electron authentication rejects an invalid runtime", async () => {
  await assert.rejects(
    createElectronEnterpriseDesktopAuthentication(
      { config, tokenClient: unusedTokenClient() },
      async () => ({}) as ElectronEnterpriseAuthenticationRuntime
    ),
    /runtime is invalid/u
  );
});

test("Electron authentication supports synchronous main-entry composition", () => {
  const authentication =
    createElectronEnterpriseDesktopAuthenticationFromRuntime(
      { config, tokenClient: unusedTokenClient() },
      {
        app: {
          getPath() {
            return "/tmp/tutti-enterprise-auth-sync";
          }
        },
        safeStorage: {
          decryptString() {
            throw new Error("not used");
          },
          encryptString() {
            throw new Error("not used");
          },
          isEncryptionAvailable() {
            return false;
          }
        },
        shell: {
          async openExternal() {}
        }
      }
    );

  assert.equal(authentication.callbackProtocolScheme, "tutti-enterprise");
});

test("Electron authentication constrains browser authorization query parameters", () => {
  const endpoint =
    "https://identity.example.test/oauth/authorize?tenant=interns&tenant=external";
  const valid = new URL(endpoint);
  for (const [name, value] of [
    ["client_id", "enterprise-desktop"],
    ["code_challenge", "pkce-challenge"],
    ["code_challenge_method", "S256"],
    ["nonce", "nonce"],
    ["redirect_uri", "tutti-enterprise://oidc/callback"],
    ["response_type", "code"],
    ["scope", "openid profile"],
    ["state", "state"]
  ] as const) {
    valid.searchParams.set(name, value);
  }

  assert.equal(
    validateEnterpriseAuthorizationBrowserUrl(valid.toString(), endpoint),
    valid.toString()
  );

  const added = new URL(valid);
  added.searchParams.set("prompt", "none");
  assert.throws(() =>
    validateEnterpriseAuthorizationBrowserUrl(added.toString(), endpoint)
  );

  const changed = new URL(valid);
  changed.searchParams.set("tenant", "administrators");
  assert.throws(() =>
    validateEnterpriseAuthorizationBrowserUrl(changed.toString(), endpoint)
  );

  const duplicate = new URL(valid);
  duplicate.searchParams.append("state", "second-state");
  assert.throws(() =>
    validateEnterpriseAuthorizationBrowserUrl(duplicate.toString(), endpoint)
  );

  const missing = new URL(valid);
  missing.searchParams.delete("nonce");
  assert.throws(() =>
    validateEnterpriseAuthorizationBrowserUrl(missing.toString(), endpoint)
  );
});

test("enterprise Linux authentication rejects plaintext or unknown storage backends", () => {
  const safeStorage = (backend?: string) => ({
    decryptString() {
      throw new Error("not used");
    },
    encryptString() {
      throw new Error("not used");
    },
    ...(backend === undefined
      ? {}
      : { getSelectedStorageBackend: () => backend }),
    isEncryptionAvailable() {
      return true;
    }
  });

  for (const backend of [undefined, "", "basic_text", "unknown"]) {
    assert.throws(
      () => assertEnterprisePlatformEncryption(safeStorage(backend), "linux"),
      /storage is unavailable/u
    );
  }
  assert.throws(
    () =>
      assertEnterprisePlatformEncryption(
        {
          ...safeStorage("gnome_libsecret"),
          isEncryptionAvailable() {
            throw new Error("backend failed");
          }
        },
        "linux"
      ),
    /storage is unavailable/u
  );
  for (const backend of [
    "gnome_libsecret",
    "kwallet",
    "kwallet5",
    "kwallet6"
  ]) {
    assert.doesNotThrow(() =>
      assertEnterprisePlatformEncryption(safeStorage(backend), "linux")
    );
  }
  assert.doesNotThrow(() =>
    assertEnterprisePlatformEncryption(safeStorage(), "darwin")
  );
});

function unusedTokenClient(): EnterpriseOIDCTokenClient {
  return {
    credentialContext: tokenCredentialContext,
    async exchangeAuthorizationCode() {
      throw new Error("unexpected exchange");
    },
    async refresh() {
      throw new Error("unexpected refresh");
    },
    async revoke() {
      throw new Error("unexpected revoke");
    }
  };
}
