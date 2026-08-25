import { isAbsolute, join, parse } from "node:path";
import {
  createEnterpriseDesktopAuthentication,
  type EnterpriseDesktopAuthentication
} from "./bootstrap.ts";
import { createEnterpriseOIDCSession } from "./oidc.ts";
import type {
  EnterpriseOIDCConfig,
  EnterpriseOIDCTokenClient,
  SecureDesktopCredentialStore
} from "./oidcContracts.ts";
import {
  createSafeStorageCredentialStore,
  NodeFileEncryptedCredentialPersistence,
  type DesktopSafeStorage
} from "./secureCredentialStore.ts";

const enterpriseCredentialDirectoryName = "enterprise-credentials";
const trustedLinuxStorageBackends = new Set([
  "gnome_libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6"
]);
const generatedAuthorizationParameterNames = new Set([
  "client_id",
  "code_challenge",
  "code_challenge_method",
  "nonce",
  "redirect_uri",
  "response_type",
  "scope",
  "state"
]);

export interface CreateElectronEnterpriseAuthenticationInput {
  config: EnterpriseOIDCConfig;
  tokenClient: EnterpriseOIDCTokenClient;
}

export interface ElectronEnterpriseAuthenticationRuntime {
  app: {
    getPath(name: "userData"): string;
  };
  safeStorage: DesktopSafeStorage;
  shell: {
    openExternal(url: string): Promise<unknown>;
  };
}

export type LoadElectronEnterpriseAuthenticationRuntime =
  () => Promise<ElectronEnterpriseAuthenticationRuntime>;

/**
 * Composes the public OIDC flow with Electron's real platform credential
 * encryption and external-browser handoff. Company endpoints and registration
 * remain injected; createEnterpriseOIDCTokenClient supplies the optional public
 * standards-based implementation of the token-client dependency.
 */
export async function createElectronEnterpriseDesktopAuthentication(
  input: CreateElectronEnterpriseAuthenticationInput,
  loadRuntime: LoadElectronEnterpriseAuthenticationRuntime = loadElectronEnterpriseAuthenticationRuntime
): Promise<EnterpriseDesktopAuthentication> {
  const runtime = await loadRuntime();
  return createElectronEnterpriseDesktopAuthenticationFromRuntime(
    input,
    runtime
  );
}

/**
 * Synchronous composition for an Electron main entry that already owns the
 * platform bindings. Keeping this step synchronous lets the caller invoke the
 * desktop bootstrap before Electron emits ready, as required by privileged
 * protocol registration.
 */
export function createElectronEnterpriseDesktopAuthenticationFromRuntime(
  input: CreateElectronEnterpriseAuthenticationInput,
  runtime: ElectronEnterpriseAuthenticationRuntime
): EnterpriseDesktopAuthentication {
  assertElectronAuthenticationRuntime(runtime);

  const authorizationEndpoint = input.config.authorizationEndpoint;
  const credentialStore = createLazyElectronCredentialStore(runtime);
  const session = createEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl(url) {
        await runtime.shell.openExternal(
          validateEnterpriseAuthorizationBrowserUrl(url, authorizationEndpoint)
        );
      }
    },
    config: input.config,
    credentialStore,
    tokenClient: input.tokenClient
  });
  const authentication = createEnterpriseDesktopAuthentication(session);

  return {
    callbackProtocolScheme: authentication.callbackProtocolScheme,
    getValidAccessToken: () => authentication.getValidAccessToken(),
    handleCallbackUrl: (url) => authentication.handleCallbackUrl(url),
    logout: () => authentication.logout(),
    async prepare() {
      // createEnterpriseDesktopAuthentication intentionally retries an
      // unusable stored credential with interactive PKCE. Platform encryption
      // unavailability is different: fail before that retry can open a browser.
      requirePlatformEncryption(runtime.safeStorage);
      await authentication.prepare();
    },
    subscribeAuthorizationInvalidation: (listener) =>
      authentication.subscribeAuthorizationInvalidation(listener),
    waitForAuthorizationCleanup: () =>
      authentication.waitForAuthorizationCleanup()
  };
}

function createLazyElectronCredentialStore(
  runtime: ElectronEnterpriseAuthenticationRuntime
): SecureDesktopCredentialStore {
  let resolvedStore: SecureDesktopCredentialStore | null = null;
  const resolveStore = (
    requireEncryption: boolean
  ): SecureDesktopCredentialStore => {
    if (requireEncryption) {
      requirePlatformEncryption(runtime.safeStorage);
    }
    resolvedStore ??= createSafeStorageCredentialStore({
      persistence: new NodeFileEncryptedCredentialPersistence(
        join(
          resolveElectronUserDataPath(runtime.app),
          enterpriseCredentialDirectoryName
        )
      ),
      safeStorage: runtime.safeStorage
    });
    return resolvedStore;
  };

  return {
    deleteRefreshCredential(key, signal) {
      // Deleting ciphertext does not require the platform decryption service.
      // Logout must still remove the local refresh credential if Keychain or
      // DPAPI becomes unavailable after a prior successful login.
      return resolveStore(false).deleteRefreshCredential(key, signal);
    },
    deleteOtherRefreshCredentials(keyToRetain, signal) {
      return (
        resolveStore(false).deleteOtherRefreshCredentials?.(
          keyToRetain,
          signal
        ) ?? Promise.resolve()
      );
    },
    loadRefreshCredential(key, signal) {
      return resolveStore(true).loadRefreshCredential(key, signal);
    },
    saveRefreshCredential(key, refreshCredential, signal) {
      return resolveStore(true).saveRefreshCredential(
        key,
        refreshCredential,
        signal
      );
    }
  };
}

function requirePlatformEncryption(safeStorage: DesktopSafeStorage): void {
  assertEnterprisePlatformEncryption(safeStorage);
}

export function assertEnterprisePlatformEncryption(
  safeStorage: DesktopSafeStorage,
  platform: NodeJS.Platform = process.platform
): void {
  let encryptionAvailable = false;
  try {
    encryptionAvailable = safeStorage.isEncryptionAvailable();
  } catch {
    // Fall through to the same fail-closed error as an unavailable backend.
  }
  if (!encryptionAvailable) {
    throw new Error("Platform secure credential storage is unavailable.");
  }
  if (platform !== "linux") {
    return;
  }
  let backend = "";
  try {
    backend = safeStorage.getSelectedStorageBackend?.().trim() ?? "";
  } catch {
    // Fall through to the same fail-closed error as a missing backend.
  }
  if (!trustedLinuxStorageBackends.has(backend)) {
    throw new Error("Platform secure credential storage is unavailable.");
  }
}

function resolveElectronUserDataPath(
  app: ElectronEnterpriseAuthenticationRuntime["app"]
): string {
  const raw = app.getPath("userData");
  if (typeof raw !== "string") {
    throw new Error("Electron userData path is invalid.");
  }
  const normalized = raw.trim();
  if (
    !normalized ||
    normalized !== raw ||
    !isAbsolute(normalized) ||
    parse(normalized).root === normalized ||
    containsControlCharacter(normalized)
  ) {
    throw new Error("Electron userData path is invalid.");
  }
  return normalized;
}

export function validateEnterpriseAuthorizationBrowserUrl(
  value: string,
  authorizationEndpoint: string
): string {
  let candidate: URL;
  let endpoint: URL;
  try {
    candidate = new URL(value);
    endpoint = new URL(authorizationEndpoint.trim());
  } catch {
    throw new Error("Enterprise authorization browser URL is invalid.");
  }
  if (
    candidate.protocol !== "https:" ||
    candidate.username ||
    candidate.password ||
    candidate.hash ||
    candidate.origin !== endpoint.origin ||
    candidate.pathname !== endpoint.pathname
  ) {
    throw new Error("Enterprise authorization browser URL is invalid.");
  }
  for (const name of generatedAuthorizationParameterNames) {
    if (candidate.searchParams.getAll(name).length !== 1) {
      throw new Error("Enterprise authorization browser URL is invalid.");
    }
  }
  const parameterNames = new Set([
    ...endpoint.searchParams.keys(),
    ...candidate.searchParams.keys()
  ]);
  for (const name of parameterNames) {
    if (generatedAuthorizationParameterNames.has(name)) {
      continue;
    }
    if (
      !equalQueryParameterValues(
        candidate.searchParams.getAll(name),
        endpoint.searchParams.getAll(name)
      )
    ) {
      throw new Error("Enterprise authorization browser URL is invalid.");
    }
  }
  return candidate.toString();
}

function equalQueryParameterValues(
  left: readonly string[],
  right: readonly string[]
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertElectronAuthenticationRuntime(
  runtime: ElectronEnterpriseAuthenticationRuntime
): void {
  if (
    !runtime ||
    typeof runtime.app?.getPath !== "function" ||
    typeof runtime.safeStorage?.isEncryptionAvailable !== "function" ||
    typeof runtime.safeStorage?.encryptString !== "function" ||
    typeof runtime.safeStorage?.decryptString !== "function" ||
    typeof runtime.shell?.openExternal !== "function"
  ) {
    throw new Error("Electron enterprise authentication runtime is invalid.");
  }
}

async function loadElectronEnterpriseAuthenticationRuntime(): Promise<ElectronEnterpriseAuthenticationRuntime> {
  const { app, safeStorage, shell } = await import("electron");
  return { app, safeStorage, shell };
}
