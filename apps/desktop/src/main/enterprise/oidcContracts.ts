import type { DesktopRemoteAuthorizationInvalidationReason } from "../desktopRemoteAuthorization.ts";

export type EnterpriseOIDCAuthorizationInvalidationReason = Extract<
  DesktopRemoteAuthorizationInvalidationReason,
  "authorization_invalidated" | "credential_refresh_failed" | "logout"
>;

export type EnterpriseOIDCAuthorizationInvalidationListener = (
  reason: EnterpriseOIDCAuthorizationInvalidationReason
) => void;

export interface EnterpriseOIDCConfig {
  authorizationEndpoint: string;
  clientId: string;
  credentialKey: string;
  redirectUri: string;
  scopes: readonly string[];
}

export interface SecureDesktopCredentialStore {
  deleteRefreshCredential(key: string, signal?: AbortSignal): Promise<void>;
  deleteOtherRefreshCredentials?(
    keyToRetain: string,
    signal?: AbortSignal
  ): Promise<void>;
  loadRefreshCredential(
    key: string,
    signal?: AbortSignal
  ): Promise<string | null>;
  saveRefreshCredential(
    key: string,
    refreshCredential: string,
    signal?: AbortSignal
  ): Promise<void>;
}

export interface VerifiedEnterpriseOIDCTokenResult {
  accessToken: string;
  expiresAtUnixMs: number;
  refreshCredential?: string;
  subject: string;
}

export interface EnterpriseOIDCTokenClientCredentialContext {
  readonly clientId: string;
  readonly issuer: string;
  readonly revocationEndpoint: string;
  readonly tokenEndpoint: string;
}

export interface EnterpriseOIDCTokenClient {
  readonly credentialContext: EnterpriseOIDCTokenClientCredentialContext;
  exchangeAuthorizationCode(input: {
    clientId: string;
    code: string;
    codeVerifier: string;
    expectedNonce: string;
    redirectUri: string;
  }): Promise<VerifiedEnterpriseOIDCTokenResult>;
  refresh(input: {
    clientId: string;
    expectedSubject: string;
    // Invoke synchronously before token-client failure cleanup.
    onTerminalFailure?: () => void;
    refreshCredential: string;
    signal: AbortSignal;
  }): Promise<VerifiedEnterpriseOIDCTokenResult>;
  /** Revokes the complete refresh-token family containing this credential. */
  revoke(input: { clientId: string; refreshCredential: string }): Promise<void>;
}

export interface EnterpriseOIDCAuthorizationBrowser {
  openAuthorizationUrl(url: string): Promise<void>;
}

export interface EnterpriseOIDCSession {
  readonly callbackProtocolScheme: string | null;
  beginAuthentication(): Promise<string>;
  completeCallback(callbackUrl: string): Promise<string>;
  getAccessToken(): string | null;
  getValidAccessToken(): Promise<string | null>;
  getSubject(): string | null;
  logout(): Promise<void>;
  matchesCallbackUrl(url: string): boolean;
  restore(): Promise<boolean>;
  subscribeAuthorizationInvalidation(
    listener: EnterpriseOIDCAuthorizationInvalidationListener
  ): () => void;
  waitForAuthorizationCleanup(): Promise<void>;
}

export interface CreateEnterpriseOIDCSessionInput {
  authorizationBrowser: EnterpriseOIDCAuthorizationBrowser;
  config: EnterpriseOIDCConfig;
  credentialStore: SecureDesktopCredentialStore;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
  refreshTimeoutMs?: number;
  tokenClient: EnterpriseOIDCTokenClient;
}
