import { createHash, timingSafeEqual } from "node:crypto";
import type { EnterpriseOIDCConfig } from "./oidcContracts.ts";

export function normalizeEnterpriseOIDCConfig(
  input: EnterpriseOIDCConfig
): EnterpriseOIDCConfig {
  const authorizationEndpoint = validateHTTPSURL(
    input.authorizationEndpoint,
    "authorizationEndpoint"
  );
  const redirectUri = validateDesktopRedirectURI(input.redirectUri);
  const clientId = validateOIDCText(input.clientId, "clientId");
  const credentialKey = validateOIDCText(
    input.credentialKey,
    "credentialKey",
    512
  );
  if (!Array.isArray(input.scopes)) {
    throw new Error("Enterprise OIDC scopes must be an array.");
  }
  const scopes = [...new Set(input.scopes)].map((scope) => {
    if (
      typeof scope !== "string" ||
      scope.trim() !== scope ||
      !/^[\x21\x23-\x5b\x5d-\x7e]+$/u.test(scope)
    ) {
      throw new Error("Enterprise OIDC scope is invalid.");
    }
    return scope;
  });
  if (!scopes.includes("openid")) {
    throw new Error("Enterprise OIDC scopes must include openid.");
  }
  return {
    authorizationEndpoint,
    clientId,
    credentialKey,
    redirectUri,
    scopes
  };
}

export function resolveCallbackProtocolScheme(
  redirectUri: string
): string | null {
  const protocol = new URL(redirectUri).protocol.toLowerCase();
  if (protocol === "https:") {
    return null;
  }
  const scheme = protocol.slice(0, -1);
  if (
    !/^[a-z][a-z0-9+.-]*$/u.test(scheme) ||
    new Set([
      "about",
      "blob",
      "data",
      "file",
      "ftp",
      "http",
      "javascript",
      "mailto",
      "tel",
      "ws",
      "wss"
    ]).has(scheme)
  ) {
    return null;
  }
  return scheme;
}

export function validateOIDCCallbackUrl(
  value: string,
  redirectUri: string
): URL {
  let callback: URL;
  try {
    callback = new URL(value.trim());
  } catch {
    throw new Error("OIDC callback URL is invalid.");
  }
  const expected = new URL(redirectUri);
  if (
    callback.protocol !== expected.protocol ||
    callback.hostname !== expected.hostname ||
    callback.port !== expected.port ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash
  ) {
    throw new Error("OIDC callback URL does not match redirectUri.");
  }
  for (const key of ["code", "error", "state"]) {
    if (callback.searchParams.getAll(key).length > 1) {
      throw new Error("OIDC callback contains duplicate parameters.");
    }
  }
  return callback;
}

export function randomBase64Url(
  randomBytes: (size: number) => Uint8Array,
  size: number
): string {
  const value = randomBytes(size);
  if (value.byteLength !== size) {
    throw new Error("OIDC secure random source returned an invalid length.");
  }
  return Buffer.from(value).toString("base64url");
}

export function pkceChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

export function constantTimeTextEqual(
  left: string | null,
  right: string
): boolean {
  if (left === null) {
    return false;
  }
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.byteLength === rightBytes.byteLength &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

export function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateHTTPSURL(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`Enterprise OIDC ${field} must be an HTTPS URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`Enterprise OIDC ${field} must be an HTTPS URL.`);
  }
  return url.toString();
}

function validateDesktopRedirectURI(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enterprise OIDC redirectUri is invalid.");
  }
  const customProtocol = resolveCallbackProtocolScheme(url.toString());
  if (
    (url.protocol !== "https:" && customProtocol === null) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Enterprise OIDC redirectUri is invalid.");
  }
  if (url.protocol !== "https:" && (!url.hostname || url.pathname === "/")) {
    throw new Error("Enterprise OIDC redirectUri is invalid.");
  }
  return url.toString();
}

function validateOIDCText(
  value: string,
  field: string,
  maximumLength = Number.POSITIVE_INFINITY
): string {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > maximumLength ||
    containsASCIIControlCharacter(normalized)
  ) {
    throw new Error(`Enterprise OIDC ${field} is invalid.`);
  }
  return normalized;
}
