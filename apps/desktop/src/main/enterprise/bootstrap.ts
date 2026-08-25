import type {
  EnterpriseOIDCAuthorizationInvalidationListener,
  EnterpriseOIDCSession
} from "./oidcContracts.ts";
import type { RemoteBackendConfig } from "../../shared/contracts/runtime.ts";

export interface EnterpriseBootstrapVerifier {
  verifyRemoteBackendConfig(
    config: Readonly<RemoteBackendConfig>
  ): Promise<void>;
}

export interface EnterpriseDesktopAuthentication {
  readonly callbackProtocolScheme: string | null;
  getValidAccessToken(): Promise<string | null>;
  handleCallbackUrl(url: string): boolean;
  logout(): Promise<void>;
  prepare(): Promise<void>;
  subscribeAuthorizationInvalidation(
    listener: EnterpriseOIDCAuthorizationInvalidationListener
  ): () => void;
  waitForAuthorizationCleanup(): Promise<void>;
}

export function createEnterpriseDesktopAuthentication(
  oidcSession: EnterpriseOIDCSession
): EnterpriseDesktopAuthentication {
  let pending:
    | {
        callbackStarted: boolean;
        promise: Promise<void>;
        reject(error: unknown): void;
        resolve(): void;
      }
    | undefined;

  const createPending = () => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { callbackStarted: false, promise, reject, resolve };
  };

  return {
    callbackProtocolScheme: oidcSession.callbackProtocolScheme,
    getValidAccessToken() {
      return oidcSession.getValidAccessToken();
    },
    handleCallbackUrl(url) {
      if (!oidcSession.matchesCallbackUrl(url)) {
        return false;
      }
      const current = pending;
      if (!current || current.callbackStarted) {
        return true;
      }
      current.callbackStarted = true;
      void oidcSession.completeCallback(url).then(
        () => {
          current?.resolve();
          if (pending === current) {
            pending = undefined;
          }
        },
        (error: unknown) => {
          current?.reject(error);
          if (pending === current) {
            pending = undefined;
          }
        }
      );
      return true;
    },

    logout() {
      return oidcSession.logout();
    },

    async prepare() {
      if (oidcSession.getAccessToken()) {
        return;
      }
      if (pending) {
        return pending.promise;
      }
      try {
        if (await oidcSession.restore()) {
          return;
        }
      } catch {
        // restore() deletes an unusable refresh credential. Continue with a
        // fresh interactive PKCE authorization after expiry or revocation.
      }
      const current = createPending();
      pending = current;
      try {
        await oidcSession.beginAuthentication();
      } catch (error) {
        if (pending === current) {
          pending = undefined;
        }
        current.reject(error);
      }
      return current.promise;
    },

    subscribeAuthorizationInvalidation(listener) {
      return oidcSession.subscribeAuthorizationInvalidation(listener);
    },

    waitForAuthorizationCleanup() {
      return oidcSession.waitForAuthorizationCleanup();
    }
  };
}
