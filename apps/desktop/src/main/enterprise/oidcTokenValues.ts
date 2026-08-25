import type { VerifiedEnterpriseOIDCTokenResult } from "./oidcContracts.ts";
import { containsASCIIControlCharacter } from "./oidcProtocol.ts";

export interface InMemoryEnterpriseOIDCAuthorization {
  accessToken: string;
  expiresAtUnixMs: number;
  subject: string;
}

export function readValidEnterpriseOIDCAccessToken(
  authorization: InMemoryEnterpriseOIDCAuthorization | null,
  now: number
): string | null {
  return authorization && authorization.expiresAtUnixMs > now
    ? authorization.accessToken
    : null;
}

export function normalizeVerifiedEnterpriseOIDCTokens(
  tokens: VerifiedEnterpriseOIDCTokenResult,
  now: number
): InMemoryEnterpriseOIDCAuthorization {
  const accessToken = normalizeEnterpriseOIDCOpaqueToken(
    tokens.accessToken,
    "access token"
  );
  const subject = tokens.subject.trim();
  if (
    subject !== tokens.subject ||
    !subject ||
    subject.length > 512 ||
    containsASCIIControlCharacter(subject) ||
    !Number.isSafeInteger(tokens.expiresAtUnixMs) ||
    tokens.expiresAtUnixMs <= now
  ) {
    throw new Error("Verified OIDC token response is invalid.");
  }
  return { accessToken, expiresAtUnixMs: tokens.expiresAtUnixMs, subject };
}

export function normalizeEnterpriseOIDCOpaqueToken(
  value: string,
  field: string
): string {
  const normalized = value.trim();
  if (
    normalized !== value ||
    !normalized ||
    normalized.length > 16_384 ||
    containsASCIIControlCharacter(normalized)
  ) {
    throw new Error(`Verified OIDC ${field} is invalid.`);
  }
  return normalized;
}
