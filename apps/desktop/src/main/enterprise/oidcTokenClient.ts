import { createHash } from "node:crypto";
import {
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload
} from "jose";
import type {
  EnterpriseOIDCTokenClient,
  VerifiedEnterpriseOIDCTokenResult
} from "./oidcContracts.ts";
import {
  notifyTerminalTokenFailure,
  waitForEnterpriseOIDCAbortSignal
} from "./oidcOperationDeadline.ts";
import {
  requestEnterpriseOIDCJson,
  requestEnterpriseOIDCNoContent
} from "./oidcHttp.ts";
import {
  constantTimeTextEqual,
  containsASCIIControlCharacter
} from "./oidcProtocol.ts";

const allowedIDTokenAlgorithms = ["RS256", "PS256", "ES256"] as const;
const allowedIDTokenAlgorithmSet = new Set<string>(allowedIDTokenAlgorithms);
const defaultRequestTimeoutMs = 15_000;
const maximumRequestTimeoutMs = 30_000;
const maximumTokenResponseBytes = 64 * 1024;
const maximumJwksResponseBytes = 256 * 1024;
const maximumJwksKeys = 64;
const jwksCacheTtlMs = 5 * 60 * 1000;
const idTokenClockToleranceSeconds = 60;
const maximumIDTokenAgeSeconds = 10 * 60;
const maximumIDTokenLifetimeSeconds = 60 * 60;
const maximumAccessTokenLifetimeSeconds = 24 * 60 * 60;
const maximumOpaqueValueLength = 16_384;
const maximumCachedCasdoorAccessTokens = 8;

export const enterpriseOIDCRevocationModes = [
  "refresh-token",
  "casdoor-sso-logout"
] as const;

export type EnterpriseOIDCRevocationMode =
  (typeof enterpriseOIDCRevocationModes)[number];

const enterpriseOIDCRevocationModeSet = new Set<string>(
  enterpriseOIDCRevocationModes
);

export interface EnterpriseOIDCTokenClientConfig {
  clientId: string;
  issuer: string;
  jwksUri: string;
  revocationEndpoint: string;
  /**
   * `casdoor-sso-logout` is deliberately an explicit full-SSO logout mode.
   * It is not an OAuth RFC 7009 token revocation endpoint.
   */
  revocationMode?: EnterpriseOIDCRevocationMode;
  tokenEndpoint: string;
}

export interface CreateEnterpriseOIDCTokenClientInput {
  config: EnterpriseOIDCTokenClientConfig;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  requestTimeoutMs?: number;
}

export class EnterpriseOIDCTokenClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnterpriseOIDCTokenClientError";
  }
}

interface NormalizedEnterpriseOIDCTokenClientConfig {
  clientId: string;
  issuer: string;
  jwksUri: string;
  revocationEndpoint: string;
  revocationMode: EnterpriseOIDCRevocationMode;
  tokenEndpoint: string;
}

interface TokenEndpointResponse {
  accessToken: string;
  expiresInSeconds: number;
  idToken: string | null;
  refreshCredential: string | null;
}

interface CachedJwks {
  fetchedAtUnixMs: number;
  keys: JWK[];
}

interface CachedCasdoorAccessToken {
  accessToken: string;
  expiresAtUnixMs: number;
}

export function createEnterpriseOIDCTokenClient(
  input: CreateEnterpriseOIDCTokenClientInput
): EnterpriseOIDCTokenClient {
  const config = normalizeConfig(input.config);
  const outboundFetch = input.fetch ?? globalThis.fetch;
  if (typeof outboundFetch !== "function") {
    throw new Error("Enterprise OIDC fetch implementation is required.");
  }
  const now = input.now ?? Date.now;
  const requestTimeoutMs = normalizeRequestTimeout(input.requestTimeoutMs);
  let jwksCache: CachedJwks | null = null;
  let jwksFetchInFlight: Promise<CachedJwks> | null = null;
  const casdoorAccessTokensByRefreshCredential = new Map<
    string,
    CachedCasdoorAccessToken
  >();

  const loadJwks = (forceRefresh: boolean): Promise<CachedJwks> => {
    const currentTime = now();
    if (
      !forceRefresh &&
      jwksCache &&
      currentTime - jwksCache.fetchedAtUnixMs >= 0 &&
      currentTime - jwksCache.fetchedAtUnixMs < jwksCacheTtlMs
    ) {
      return Promise.resolve(jwksCache);
    }
    if (jwksFetchInFlight) {
      return jwksFetchInFlight;
    }
    const operation = requestEnterpriseOIDCJson({
      fetch: outboundFetch,
      maximumBytes: maximumJwksResponseBytes,
      method: "GET",
      timeoutMs: requestTimeoutMs,
      url: config.jwksUri
    })
      .then((value) => ({
        fetchedAtUnixMs: now(),
        keys: normalizeJwks(value)
      }))
      .then((cache) => {
        jwksCache = cache;
        return cache;
      })
      .catch(() => {
        throw new EnterpriseOIDCTokenClientError(
          "Enterprise OIDC signing keys are unavailable."
        );
      })
      .finally(() => {
        jwksFetchInFlight = null;
      });
    jwksFetchInFlight = operation;
    return operation;
  };

  const resolveVerificationKey = async (
    kid: string,
    algorithm: string,
    signal?: AbortSignal
  ): Promise<Awaited<ReturnType<typeof importJWK>>> => {
    signal?.throwIfAborted();
    let cache = await waitForEnterpriseOIDCAbortSignal(loadJwks(false), signal);
    let candidate = selectJwk(cache.keys, kid, algorithm);
    if (!candidate) {
      signal?.throwIfAborted();
      cache = await waitForEnterpriseOIDCAbortSignal(loadJwks(true), signal);
      candidate = selectJwk(cache.keys, kid, algorithm);
    }
    if (!candidate) {
      throw new EnterpriseOIDCTokenClientError(
        "Enterprise OIDC ID token verification failed."
      );
    }
    try {
      const key = await importJWK(candidate, algorithm);
      signal?.throwIfAborted();
      return key;
    } catch {
      throw new EnterpriseOIDCTokenClientError(
        "Enterprise OIDC ID token verification failed."
      );
    }
  };

  const verifyIDToken = async (verification: {
    accessToken: string;
    expectedNonce?: string;
    expectedSubject?: string;
    idToken: string;
    signal?: AbortSignal;
  }): Promise<string> => {
    try {
      const idToken = normalizeCompactJWT(verification.idToken);
      const header = decodeProtectedHeader(idToken);
      if (
        header.jku !== undefined ||
        header.jwk !== undefined ||
        header.x5u !== undefined ||
        header.x5c !== undefined
      ) {
        throw new Error("token-supplied verification keys are forbidden");
      }
      const algorithm = normalizeIDTokenAlgorithm(header.alg);
      const kid = normalizeKeyId(header.kid);
      const key = await resolveVerificationKey(
        kid,
        algorithm,
        verification.signal
      );
      const { payload, protectedHeader } = await jwtVerify(idToken, key, {
        algorithms: [...allowedIDTokenAlgorithms],
        audience: config.clientId,
        clockTolerance: idTokenClockToleranceSeconds,
        currentDate: new Date(now()),
        issuer: config.issuer,
        maxTokenAge: maximumIDTokenAgeSeconds,
        requiredClaims: ["exp", "iat", "sub"]
      });
      verification.signal?.throwIfAborted();
      if (protectedHeader.alg !== algorithm || protectedHeader.kid !== kid) {
        throw new Error("verified header mismatch");
      }
      validateNumericDates(payload);
      validateAudienceAndAuthorizedParty(payload, config.clientId);
      const subject = normalizeSubject(payload.sub);
      if (
        verification.expectedSubject !== undefined &&
        !constantTimeTextEqual(subject, verification.expectedSubject)
      ) {
        throw new Error("subject mismatch");
      }
      if (verification.expectedNonce !== undefined) {
        const nonce = normalizeNonceClaim(payload.nonce);
        if (!constantTimeTextEqual(nonce, verification.expectedNonce)) {
          throw new Error("nonce mismatch");
        }
      }
      validateAccessTokenHash(payload.at_hash, verification.accessToken);
      return subject;
    } catch (error) {
      if (error instanceof EnterpriseOIDCTokenClientError) {
        throw error;
      }
      throw new EnterpriseOIDCTokenClientError(
        "Enterprise OIDC ID token verification failed."
      );
    }
  };

  const requestTokens = async (
    parameters: URLSearchParams,
    signal?: AbortSignal
  ): Promise<TokenEndpointResponse> => {
    let response: unknown;
    try {
      response = await requestEnterpriseOIDCJson({
        body: parameters.toString(),
        fetch: outboundFetch,
        maximumBytes: maximumTokenResponseBytes,
        method: "POST",
        ...(signal ? { signal } : {}),
        timeoutMs: requestTimeoutMs,
        url: config.tokenEndpoint
      });
    } catch {
      throw new EnterpriseOIDCTokenClientError(
        "Enterprise OIDC token request failed."
      );
    }
    try {
      const normalized = normalizeTokenEndpointResponse(response);
      if (config.revocationMode === "casdoor-sso-logout") {
        rememberCasdoorAccessToken(
          casdoorAccessTokensByRefreshCredential,
          normalized,
          parameters.get("refresh_token"),
          now()
        );
      }
      return normalized;
    } catch {
      throw new EnterpriseOIDCTokenClientError(
        "Enterprise OIDC token response is invalid."
      );
    }
  };

  const revokeRefreshCredential = async (
    refreshCredential: string
  ): Promise<void> => {
    if (config.revocationMode === "casdoor-sso-logout") {
      const accessToken = await resolveCasdoorAccessToken({
        cachedAccessTokens: casdoorAccessTokensByRefreshCredential,
        clientId: config.clientId,
        now,
        refreshCredential,
        requestTokens
      });
      await requestEnterpriseOIDCNoContent({
        body: "",
        fetch: outboundFetch,
        headers: { Authorization: `Bearer ${accessToken}` },
        timeoutMs: requestTimeoutMs,
        url: config.revocationEndpoint
      });
      casdoorAccessTokensByRefreshCredential.clear();
      return;
    }
    await requestEnterpriseOIDCNoContent({
      body: new URLSearchParams({
        client_id: config.clientId,
        token: refreshCredential,
        token_type_hint: "refresh_token"
      }).toString(),
      fetch: outboundFetch,
      timeoutMs: requestTimeoutMs,
      url: config.revocationEndpoint
    });
  };

  const verifyIDTokenWithCredentialCleanup = async (
    response: TokenEndpointResponse,
    verification: Omit<Parameters<typeof verifyIDToken>[0], "accessToken"> & {
      onTerminalFailure?: () => void;
    }
  ): Promise<string> => {
    const { onTerminalFailure, ...idTokenVerification } = verification;
    try {
      return await verifyIDToken({
        ...idTokenVerification,
        accessToken: response.accessToken
      });
    } catch (error) {
      notifyTerminalTokenFailure(onTerminalFailure);
      if (!response.refreshCredential) {
        throw error;
      }
      try {
        await revokeRefreshCredential(response.refreshCredential);
      } catch {
        throw new EnterpriseOIDCTokenClientError(
          "Enterprise OIDC token verification and credential cleanup failed."
        );
      }
      throw error;
    }
  };

  const client: EnterpriseOIDCTokenClient = {
    credentialContext: Object.freeze({
      clientId: config.clientId,
      issuer: config.issuer,
      revocationEndpoint: config.revocationEndpoint,
      tokenEndpoint: config.tokenEndpoint
    }),
    async exchangeAuthorizationCode(exchange) {
      assertExpectedClientId(exchange.clientId, config.clientId);
      const code = normalizeProtocolValue(exchange.code, "authorization code");
      const codeVerifier = normalizeCodeVerifier(exchange.codeVerifier);
      const expectedNonce = normalizeProtocolValue(
        exchange.expectedNonce,
        "nonce",
        512
      );
      const redirectUri = normalizeRedirectUri(exchange.redirectUri);
      const response = await requestTokens(
        new URLSearchParams({
          client_id: config.clientId,
          code,
          code_verifier: codeVerifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri
        })
      );
      if (!response.idToken || !response.refreshCredential) {
        if (response.refreshCredential) {
          try {
            await revokeRefreshCredential(response.refreshCredential);
          } catch {
            throw new EnterpriseOIDCTokenClientError(
              "Enterprise OIDC token response cleanup failed."
            );
          }
        }
        throw new EnterpriseOIDCTokenClientError(
          "Enterprise OIDC token response is invalid."
        );
      }
      const subject = await verifyIDTokenWithCredentialCleanup(response, {
        expectedNonce,
        idToken: response.idToken
      });
      return buildVerifiedResult(response, subject, now());
    },

    async refresh(refresh) {
      assertExpectedClientId(refresh.clientId, config.clientId);
      const refreshCredential = normalizeProtocolValue(
        refresh.refreshCredential,
        "refresh credential"
      );
      const expectedSubject = normalizeSubject(refresh.expectedSubject);
      const response = await requestTokens(
        new URLSearchParams({
          client_id: config.clientId,
          grant_type: "refresh_token",
          refresh_token: refreshCredential
        }),
        refresh.signal
      );
      const subject = response.idToken
        ? await verifyIDTokenWithCredentialCleanup(response, {
            expectedSubject,
            idToken: response.idToken,
            signal: refresh.signal,
            ...(refresh.onTerminalFailure
              ? { onTerminalFailure: refresh.onTerminalFailure }
              : {})
          })
        : expectedSubject;
      return buildVerifiedResult(response, subject, now());
    },

    async revoke(revocation) {
      assertExpectedClientId(revocation.clientId, config.clientId);
      const refreshCredential = normalizeProtocolValue(
        revocation.refreshCredential,
        "refresh credential"
      );
      try {
        await revokeRefreshCredential(refreshCredential);
      } catch {
        throw new EnterpriseOIDCTokenClientError(
          "Enterprise OIDC token revocation failed."
        );
      }
    }
  };

  return client;
}

function normalizeConfig(
  input: EnterpriseOIDCTokenClientConfig
): NormalizedEnterpriseOIDCTokenClientConfig {
  return {
    clientId: normalizeProtocolValue(input.clientId, "client ID", 512),
    issuer: validateIssuer(input.issuer),
    jwksUri: validateEndpoint(input.jwksUri, "JWKS URI"),
    revocationEndpoint: validateEndpoint(
      input.revocationEndpoint,
      "revocation endpoint"
    ),
    revocationMode: normalizeRevocationMode(
      input.revocationMode,
      input.revocationEndpoint
    ),
    tokenEndpoint: validateEndpoint(input.tokenEndpoint, "token endpoint")
  };
}

function normalizeRevocationMode(
  value: unknown,
  endpoint: unknown
): EnterpriseOIDCRevocationMode {
  const mode = value ?? "refresh-token";
  if (typeof mode !== "string" || !enterpriseOIDCRevocationModeSet.has(mode)) {
    throw new Error("Enterprise OIDC revocation mode is invalid.");
  }
  if (mode === "casdoor-sso-logout") {
    const url = parseHTTPSUrl(
      typeof endpoint === "string" ? endpoint.trim() : "",
      "revocation endpoint"
    );
    if (url.pathname !== "/api/sso-logout" || url.search || url.hash) {
      throw new Error(
        "Enterprise Casdoor logout endpoint must be the HTTPS /api/sso-logout URL."
      );
    }
  }
  return mode as EnterpriseOIDCRevocationMode;
}

function rememberCasdoorAccessToken(
  cache: Map<string, CachedCasdoorAccessToken>,
  response: TokenEndpointResponse,
  sourceRefreshCredential: string | null,
  currentTime: number
): void {
  const credentials = [response.refreshCredential, sourceRefreshCredential];
  const expiresAtUnixMs = currentTime + response.expiresInSeconds * 1_000;
  for (const credential of credentials) {
    if (!credential) continue;
    cache.set(casdoorRefreshCredentialCacheKey(credential), {
      accessToken: response.accessToken,
      expiresAtUnixMs
    });
  }
  for (const [credential, cached] of cache) {
    if (cached.expiresAtUnixMs <= currentTime) cache.delete(credential);
  }
  while (cache.size > maximumCachedCasdoorAccessTokens) {
    const oldest = cache.keys().next().value;
    if (typeof oldest !== "string") break;
    cache.delete(oldest);
  }
}

async function resolveCasdoorAccessToken(input: {
  cachedAccessTokens: Map<string, CachedCasdoorAccessToken>;
  clientId: string;
  now: () => number;
  refreshCredential: string;
  requestTokens(
    parameters: URLSearchParams,
    signal?: AbortSignal
  ): Promise<TokenEndpointResponse>;
}): Promise<string> {
  const currentTime = input.now();
  const cacheKey = casdoorRefreshCredentialCacheKey(input.refreshCredential);
  const cached = input.cachedAccessTokens.get(cacheKey);
  if (cached && cached.expiresAtUnixMs > currentTime) {
    return cached.accessToken;
  }
  input.cachedAccessTokens.delete(cacheKey);
  const response = await input.requestTokens(
    new URLSearchParams({
      client_id: input.clientId,
      grant_type: "refresh_token",
      refresh_token: input.refreshCredential
    })
  );
  return response.accessToken;
}

function casdoorRefreshCredentialCacheKey(refreshCredential: string): string {
  return createHash("sha256")
    .update("tutti.enterprise.oidc.casdoor-access-cache.v1\0", "utf8")
    .update(refreshCredential, "utf8")
    .digest("base64url");
}

function validateIssuer(value: unknown): string {
  if (typeof value !== "string" || value.length > 4_096) {
    throw new Error("Enterprise OIDC issuer is invalid.");
  }
  const normalized = value.trim();
  const url = parseHTTPSUrl(normalized, "issuer");
  if (url.search || url.hash) {
    throw new Error("Enterprise OIDC issuer is invalid.");
  }
  return normalized;
}

function validateEndpoint(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 4_096) {
    throw new Error(`Enterprise OIDC ${field} must be an HTTPS URL.`);
  }
  const normalized = value.trim();
  const url = parseHTTPSUrl(normalized, field);
  if (url.hash) {
    throw new Error(`Enterprise OIDC ${field} is invalid.`);
  }
  return url.toString();
}

function parseHTTPSUrl(value: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Enterprise OIDC ${field} must be an HTTPS URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`Enterprise OIDC ${field} must be an HTTPS URL.`);
  }
  return url;
}

function normalizeRequestTimeout(value: number | undefined): number {
  const timeout = value ?? defaultRequestTimeoutMs;
  if (
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > maximumRequestTimeoutMs
  ) {
    throw new Error("Enterprise OIDC request timeout is invalid.");
  }
  return timeout;
}

function assertExpectedClientId(actual: string, expected: string): void {
  const normalized = normalizeProtocolValue(actual, "client ID", 512);
  if (!constantTimeTextEqual(normalized, expected)) {
    throw new EnterpriseOIDCTokenClientError(
      "Enterprise OIDC client configuration does not match."
    );
  }
}

function normalizeCodeVerifier(value: string): string {
  const normalized = value.trim();
  if (normalized !== value || !/^[A-Za-z0-9._~-]{43,128}$/u.test(normalized)) {
    throw new EnterpriseOIDCTokenClientError(
      "Enterprise OIDC authorization request is invalid."
    );
  }
  return normalized;
}

function normalizeRedirectUri(value: string): string {
  const normalized = value.trim();
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new EnterpriseOIDCTokenClientError(
      "Enterprise OIDC authorization request is invalid."
    );
  }
  if (normalized !== value || url.username || url.password || url.hash) {
    throw new EnterpriseOIDCTokenClientError(
      "Enterprise OIDC authorization request is invalid."
    );
  }
  return normalized;
}

function normalizeProtocolValue(
  value: string,
  field: string,
  maximumLength = maximumOpaqueValueLength
): string {
  const normalized = value.trim();
  if (
    normalized !== value ||
    normalized.length === 0 ||
    normalized.length > maximumLength ||
    !isVisibleASCII(normalized)
  ) {
    throw new EnterpriseOIDCTokenClientError(
      `Enterprise OIDC ${field} is invalid.`
    );
  }
  return normalized;
}

function normalizeCompactJWT(value: string): string {
  const normalized = normalizeProtocolValue(value, "ID token");
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(normalized)) {
    throw new Error("invalid compact JWT");
  }
  return normalized;
}

function normalizeIDTokenAlgorithm(value: unknown): string {
  if (typeof value !== "string" || !allowedIDTokenAlgorithmSet.has(value)) {
    throw new Error("unsupported ID token algorithm");
  }
  return value;
}

function normalizeKeyId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    !isVisibleASCII(value)
  ) {
    throw new Error("invalid key ID");
  }
  return value;
}

function normalizeJwks(value: unknown): JWK[] {
  if (!isRecord(value) || !Array.isArray(value.keys)) {
    throw new Error("invalid JWKS");
  }
  if (value.keys.length === 0 || value.keys.length > maximumJwksKeys) {
    throw new Error("invalid JWKS key count");
  }
  return value.keys.map((key) => {
    if (!isRecord(key)) {
      throw new Error("invalid JWK");
    }
    return { ...key } as JWK;
  });
}

function selectJwk(
  keys: readonly JWK[],
  kid: string,
  algorithm: string
): JWK | null {
  const matchingKid = keys.filter((key) => key.kid === kid);
  if (matchingKid.length === 0) {
    return null;
  }
  if (matchingKid.length !== 1) {
    throw new Error("ambiguous JWK key ID");
  }
  const key = matchingKid[0]!;
  if (
    (key.alg !== undefined && key.alg !== algorithm) ||
    (key.use !== undefined && key.use !== "sig") ||
    (key.key_ops !== undefined &&
      (!Array.isArray(key.key_ops) ||
        key.key_ops.length !== 1 ||
        key.key_ops[0] !== "verify")) ||
    (key as JWK & { x5u?: unknown }).x5u !== undefined ||
    containsPrivateJwkMaterial(key)
  ) {
    throw new Error("JWK is not authorized for verification");
  }
  if (algorithm === "ES256") {
    if (key.kty !== "EC" || (key as JWK & { crv?: unknown }).crv !== "P-256") {
      throw new Error("JWK algorithm and key type do not match");
    }
    const record = key as Record<string, unknown>;
    if (
      decodeCanonicalBase64Url(record.x).byteLength !== 32 ||
      decodeCanonicalBase64Url(record.y).byteLength !== 32
    ) {
      throw new Error("JWK elliptic-curve point is invalid");
    }
    return {
      crv: "P-256",
      kty: "EC",
      x: record.x as string,
      y: record.y as string
    };
  } else if (key.kty !== "RSA") {
    throw new Error("JWK algorithm and key type do not match");
  } else {
    const record = key as Record<string, unknown>;
    const modulus = decodeCanonicalBase64Url(record.n);
    const exponent = decodeCanonicalBase64Url(record.e);
    if (
      modulus.byteLength < 256 ||
      modulus.byteLength > 1024 ||
      exponent.toString("base64url") !== "AQAB"
    ) {
      throw new Error("JWK RSA key strength is invalid");
    }
    return {
      e: record.e as string,
      kty: "RSA",
      n: record.n as string
    };
  }
}

function decodeCanonicalBase64Url(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw new Error("JWK key material is invalid");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength === 0 || decoded.toString("base64url") !== value) {
    throw new Error("JWK key material is invalid");
  }
  return decoded;
}

function containsPrivateJwkMaterial(key: JWK): boolean {
  const record = key as Record<string, unknown>;
  return ["d", "p", "q", "dp", "dq", "qi", "oth", "priv", "k"].some(
    (field) => field in record
  );
}

function validateNumericDates(payload: JWTPayload): void {
  for (const field of ["exp", "iat", "nbf"] as const) {
    const value = payload[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`invalid ${field}`);
    }
  }
  if (
    payload.exp === undefined ||
    payload.iat === undefined ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > maximumIDTokenLifetimeSeconds ||
    (payload.nbf !== undefined && payload.nbf >= payload.exp)
  ) {
    throw new Error("inconsistent ID token time claims");
  }
}

function validateAudienceAndAuthorizedParty(
  payload: JWTPayload,
  clientId: string
): void {
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    audiences.length !== 1 ||
    typeof audiences[0] !== "string" ||
    !constantTimeTextEqual(audiences[0], clientId)
  ) {
    throw new Error("untrusted audience");
  }
  if (
    payload.azp !== undefined &&
    (typeof payload.azp !== "string" ||
      !constantTimeTextEqual(payload.azp, clientId))
  ) {
    throw new Error("untrusted authorized party");
  }
}

function normalizeSubject(value: unknown): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (
    typeof value !== "string" ||
    normalized !== value ||
    normalized.length === 0 ||
    normalized.length > 512 ||
    containsASCIIControlCharacter(normalized)
  ) {
    throw new Error("invalid subject");
  }
  return normalized;
}

function normalizeNonceClaim(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    !isVisibleASCII(value)
  ) {
    throw new Error("invalid nonce");
  }
  return value;
}

function validateAccessTokenHash(claim: unknown, accessToken: string): void {
  if (claim === undefined) {
    return;
  }
  if (typeof claim !== "string" || !/^[A-Za-z0-9_-]{22}$/u.test(claim)) {
    throw new Error("invalid access token hash");
  }
  const digest = createHash("sha256").update(accessToken, "ascii").digest();
  const expected = digest
    .subarray(0, digest.byteLength / 2)
    .toString("base64url");
  if (!constantTimeTextEqual(claim, expected)) {
    throw new Error("access token hash mismatch");
  }
}

function normalizeTokenEndpointResponse(value: unknown): TokenEndpointResponse {
  if (!isRecord(value)) {
    throw new Error("token response must be an object");
  }
  const accessToken = normalizeProtocolValue(
    readString(value.access_token),
    "access token"
  );
  const tokenType = normalizeProtocolValue(
    readString(value.token_type),
    "token type",
    32
  ).toLowerCase();
  if (tokenType !== "bearer") {
    throw new Error("unsupported token type");
  }
  if (
    !Number.isSafeInteger(value.expires_in) ||
    (value.expires_in as number) < 1 ||
    (value.expires_in as number) > maximumAccessTokenLifetimeSeconds
  ) {
    throw new Error("invalid token lifetime");
  }
  return {
    accessToken,
    expiresInSeconds: value.expires_in as number,
    idToken:
      value.id_token === undefined
        ? null
        : normalizeCompactJWT(readString(value.id_token)),
    refreshCredential:
      value.refresh_token === undefined
        ? null
        : normalizeProtocolValue(
            readString(value.refresh_token),
            "refresh credential"
          )
  };
}

function buildVerifiedResult(
  response: TokenEndpointResponse,
  subject: string,
  now: number
): VerifiedEnterpriseOIDCTokenResult {
  const expiresAtUnixMs = now + response.expiresInSeconds * 1000;
  if (!Number.isSafeInteger(expiresAtUnixMs)) {
    throw new EnterpriseOIDCTokenClientError(
      "Enterprise OIDC token response is invalid."
    );
  }
  return {
    accessToken: response.accessToken,
    expiresAtUnixMs,
    ...(response.refreshCredential
      ? { refreshCredential: response.refreshCredential }
      : {}),
    subject
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("expected string");
  }
  return value;
}

function isVisibleASCII(value: string): boolean {
  return /^[\x21-\x7e]+$/u.test(value);
}
