import { createHash, timingSafeEqual } from "node:crypto";

const maximumOpaqueCredentialLength = 16_384;
const maximumSubjectLength = 512;
const maximumContextTextLength = 512;
const maximumContextURLLength = 4_096;
const contextHashByteLength = 32;
const contextHashTextLength = 43;
const contextHashPattern = /^[A-Za-z0-9_-]{43}$/u;
const contextHashDomain =
  "tutti.enterprise.oidc.refresh-credential.context.v2\0";
const storageKeyDomain =
  "tutti.enterprise.oidc.refresh-credential.storage-key\0";
const storageKeyPrefix = "tutti-oidc-refresh-v2:";

export const storedRefreshCredentialV2Magic =
  "TUTTI-OIDC-REFRESH-CREDENTIAL-V2\n";
export const maximumStoredRefreshCredentialLength = 18 * 1024;

export interface StoredRefreshCredentialContextInput {
  clientId: string;
  credentialKey: string;
  issuer: string;
  revocationEndpoint?: string | null;
  tokenEndpoint: string;
}

export interface StoredRefreshCredentialContext {
  clientId: string;
  contextHash: string;
  credentialKey: string;
  issuer: string;
  revocationEndpoint: string | null;
  storageKey: string;
  tokenEndpoint: string;
}

export interface StoredRefreshCredentialV2 {
  contextHash: string;
  refreshCredential: string;
  subject: string;
  version: 2;
}

const storedRefreshCredentialV2Keys = new Set([
  "contextHash",
  "refreshCredential",
  "subject",
  "version"
]);

export function createStoredRefreshCredentialContext(
  input: StoredRefreshCredentialContextInput
): StoredRefreshCredentialContext {
  if (!isRecord(input)) {
    throw invalidStoredContext();
  }
  const normalized = {
    clientId: normalizeVisibleASCIIContextText(input.clientId),
    credentialKey: normalizeCredentialKey(input.credentialKey),
    issuer: normalizeIssuer(input.issuer),
    revocationEndpoint: normalizeOptionalEndpoint(input.revocationEndpoint),
    tokenEndpoint: normalizeEndpoint(input.tokenEndpoint)
  };
  const contextHash = createHash("sha256")
    .update(contextHashDomain, "utf8")
    .update(JSON.stringify(normalized), "utf8")
    .digest("base64url");
  return {
    ...normalized,
    contextHash,
    storageKey: deriveStoredRefreshCredentialStorageKey(contextHash)
  };
}

export function deriveStoredRefreshCredentialStorageKey(
  contextHash: string
): string {
  const contextHashBytes = requireContextHash(contextHash);
  const digest = createHash("sha256")
    .update(storageKeyDomain, "utf8")
    .update(Uint8Array.of(2))
    .update(contextHashBytes)
    .digest("base64url");
  return `${storageKeyPrefix}${digest}`;
}

export function constantTimeContextHashEqual(
  left: unknown,
  right: unknown
): boolean {
  const leftBytes = decodeContextHash(left);
  const rightBytes = decodeContextHash(right);
  return (
    leftBytes !== null &&
    rightBytes !== null &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

export function encodeStoredRefreshCredential(
  value: StoredRefreshCredentialV2
): string {
  const normalized = normalizeStoredRefreshCredential(value);
  const encoded = `${storedRefreshCredentialV2Magic}${JSON.stringify(normalized)}`;
  if (encoded.length > maximumStoredRefreshCredentialLength) {
    throw invalidStoredBinding();
  }
  return encoded;
}

export function decodeStoredRefreshCredential(
  value: string,
  expectedContextHash: string
): StoredRefreshCredentialV2 {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumStoredRefreshCredentialLength ||
    !value.startsWith(storedRefreshCredentialV2Magic)
  ) {
    throw invalidStoredBinding();
  }
  const body = value.slice(storedRefreshCredentialV2Magic.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidStoredBinding();
  }
  const normalized = normalizeStoredRefreshCredential(parsed);
  if (
    body !== JSON.stringify(normalized) ||
    !constantTimeContextHashEqual(normalized.contextHash, expectedContextHash)
  ) {
    throw invalidStoredBinding();
  }
  return normalized;
}

function normalizeStoredRefreshCredential(
  value: unknown
): StoredRefreshCredentialV2 {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== storedRefreshCredentialV2Keys.size ||
    Object.keys(value).some((key) => !storedRefreshCredentialV2Keys.has(key)) ||
    value.version !== 2 ||
    typeof value.contextHash !== "string" ||
    typeof value.refreshCredential !== "string" ||
    typeof value.subject !== "string"
  ) {
    throw invalidStoredBinding();
  }
  const contextHash = value.contextHash;
  const refreshCredential = value.refreshCredential;
  const subject = value.subject;
  if (
    decodeContextHash(contextHash) === null ||
    refreshCredential.length === 0 ||
    refreshCredential.length > maximumOpaqueCredentialLength ||
    !isVisibleASCII(refreshCredential) ||
    subject.length === 0 ||
    subject.length > maximumSubjectLength ||
    subject.trim() !== subject ||
    containsASCIIControlCharacter(subject)
  ) {
    throw invalidStoredBinding();
  }
  return { contextHash, refreshCredential, subject, version: 2 };
}

function normalizeVisibleASCIIContextText(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumContextTextLength ||
    value.trim() !== value ||
    !isVisibleASCII(value)
  ) {
    throw invalidStoredContext();
  }
  return value;
}

function normalizeCredentialKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumContextTextLength ||
    value.trim() !== value ||
    containsASCIIControlCharacter(value)
  ) {
    throw invalidStoredContext();
  }
  return value;
}

function normalizeIssuer(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumContextURLLength ||
    value.trim() !== value
  ) {
    throw invalidStoredContext();
  }
  const url = parseHTTPSURL(value);
  if (url.search || url.hash) {
    throw invalidStoredContext();
  }
  // OIDC issuer comparison is string-exact. Validate its URL shape but retain
  // the exact normalized string used to verify the ID token's `iss` claim.
  return value;
}

function normalizeOptionalEndpoint(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return normalizeEndpoint(value);
}

function normalizeEndpoint(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumContextURLLength ||
    value.trim() !== value
  ) {
    throw invalidStoredContext();
  }
  const url = parseHTTPSURL(value);
  if (url.hash) {
    throw invalidStoredContext();
  }
  return url.toString();
}

function parseHTTPSURL(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidStoredContext();
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw invalidStoredContext();
  }
  return url;
}

function requireContextHash(value: unknown): Buffer {
  const decoded = decodeContextHash(value);
  if (decoded === null) {
    throw invalidStoredContext();
  }
  return decoded;
}

function decodeContextHash(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    value.length !== contextHashTextLength ||
    !contextHashPattern.test(value)
  ) {
    return null;
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength !== contextHashByteLength ||
    decoded.toString("base64url") !== value
  ) {
    return null;
  }
  return decoded;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidStoredBinding(): Error {
  return new Error("Stored OIDC refresh credential binding is invalid.");
}

function invalidStoredContext(): Error {
  return new Error("Stored OIDC refresh credential context is invalid.");
}

function isVisibleASCII(value: string): boolean {
  return /^[\x21-\x7e]+$/u.test(value);
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}
