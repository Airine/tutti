import {
  createHash,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify
} from "node:crypto";

const maximumTokenLength = 16 * 1024;
const jwksCacheLifetimeMs = 5 * 60 * 1000;
const allowedClockSkewSeconds = 30;

export function createGatewayUserAuthenticator(config) {
  const fixtureToken = readOpaqueToken(config.fixtureToken);
  const issuer = normalizeIssuer(config.issuer);
  const audience = readIdentifier(config.audience, "OIDC audience");
  const jwksUrl = normalizeJwksUrl(config.jwksUrl);
  const cookieName = readCookieName(config.cookieName);
  const cookieSecret = readCookieSecret(config.cookieSecret);
  let jwksCache = null;
  let jwksRequest = null;

  const loadKeys = async (forceRefresh = false) => {
    const now = Date.now();
    if (
      !forceRefresh &&
      jwksCache &&
      now - jwksCache.fetchedAt >= 0 &&
      now - jwksCache.fetchedAt < jwksCacheLifetimeMs
    ) {
      return jwksCache.keys;
    }
    if (jwksRequest) return jwksRequest;
    jwksRequest = fetchJwks(jwksUrl)
      .then((keys) => {
        jwksCache = { fetchedAt: Date.now(), keys };
        return keys;
      })
      .finally(() => {
        jwksRequest = null;
      });
    return jwksRequest;
  };

  const verifyBearer = async (token) => {
    if (tokensEqual(token, fixtureToken)) {
      return Object.freeze({
        expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60 * 60,
        subject: "intern-local"
      });
    }
    const parsed = parseJwt(token);
    let keys = await loadKeys(false);
    let key = selectSigningKey(keys, parsed.header.kid, parsed.header.alg);
    if (!key) {
      keys = await loadKeys(true);
      key = selectSigningKey(keys, parsed.header.kid, parsed.header.alg);
    }
    if (!key || !verifyJwtSignature(parsed, key)) {
      throw new GatewayUserAuthError(401, "invalid_access_token");
    }
    return validateAccessClaims(parsed.payload, issuer, audience);
  };

  return Object.freeze({
    async authenticate(request, assignmentId, options = {}) {
      const bearer = readBearer(request.headers.authorization);
      if (bearer) {
        return verifyBearer(bearer);
      }
      if (options.allowCookie !== false) {
        const cookie = readCookie(request.headers.cookie, cookieName);
        if (cookie) {
          return verifySessionCookie(
            cookie,
            assignmentId,
            cookieSecret,
            Math.floor(Date.now() / 1000)
          );
        }
      }
      throw new GatewayUserAuthError(401, "missing_access_token");
    },
    clearSessionCookie() {
      return `${cookieName}=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0`;
    },
    cookieName,
    async createSessionCookie(request, assignmentId) {
      const bearer = readBearer(request.headers.authorization);
      if (!bearer) {
        throw new GatewayUserAuthError(401, "missing_access_token");
      }
      const identity = await verifyBearer(bearer);
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = Math.min(identity.expiresAtUnixSeconds, now + 60 * 60);
      if (expiresAt <= now) {
        throw new GatewayUserAuthError(401, "expired_access_token");
      }
      const payload = Buffer.from(
        JSON.stringify({
          assignmentId,
          exp: expiresAt,
          iat: now,
          sub: identity.subject
        }),
        "utf8"
      ).toString("base64url");
      const signature = createHmac("sha256", cookieSecret)
        .update(payload, "ascii")
        .digest("base64url");
      return `${cookieName}=${payload}.${signature}; Path=/; Secure; HttpOnly; SameSite=None`;
    }
  });
}

async function fetchJwks(url) {
  let response;
  try {
    response = await fetch(url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000)
    });
  } catch {
    throw new GatewayUserAuthError(503, "identity_keys_unavailable");
  }
  if (!response.ok) {
    throw new GatewayUserAuthError(503, "identity_keys_unavailable");
  }
  let value;
  try {
    value = await response.json();
  } catch {
    throw new GatewayUserAuthError(503, "identity_keys_unavailable");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value.keys) ||
    value.keys.length < 1 ||
    value.keys.length > 32
  ) {
    throw new GatewayUserAuthError(503, "identity_keys_unavailable");
  }
  return value.keys.filter(isAllowedSigningKey);
}

function parseJwt(token) {
  if (
    typeof token !== "string" ||
    token.length < 32 ||
    token.length > maximumTokenLength
  ) {
    throw new GatewayUserAuthError(401, "invalid_access_token");
  }
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))
  ) {
    throw new GatewayUserAuthError(401, "invalid_access_token");
  }
  let header;
  let payload;
  let signature;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    signature = Buffer.from(parts[2], "base64url");
  } catch {
    throw new GatewayUserAuthError(401, "invalid_access_token");
  }
  if (
    !isRecord(header) ||
    !isRecord(payload) ||
    !["ES256", "RS256"].includes(header.alg) ||
    typeof header.kid !== "string" ||
    header.kid.length < 1 ||
    header.kid.length > 256 ||
    (header.alg === "ES256" && signature.length !== 64) ||
    (header.alg === "RS256" &&
      (signature.length < 256 || signature.length > 1_024))
  ) {
    throw new GatewayUserAuthError(401, "invalid_access_token");
  }
  return {
    header,
    payload,
    signature,
    signingInput: Buffer.from(`${parts[0]}.${parts[1]}`, "ascii")
  };
}

function selectSigningKey(keys, kid, algorithm) {
  const matches = keys.filter(
    (key) => key.kid === kid && key.alg === algorithm
  );
  return matches.length === 1 ? matches[0] : null;
}

function verifyJwtSignature(parsed, jwk) {
  try {
    const key = createPublicKey({ format: "jwk", key: jwk });
    return verify(
      "sha256",
      parsed.signingInput,
      { dsaEncoding: "ieee-p1363", key },
      parsed.signature
    );
  } catch {
    return false;
  }
}

function isAllowedSigningKey(key) {
  if (
    !key ||
    typeof key !== "object" ||
    Array.isArray(key) ||
    key.use !== "sig" ||
    typeof key.kid !== "string" ||
    key.kid.length < 1 ||
    key.kid.length > 256
  ) {
    return false;
  }
  if (key.alg === "ES256") {
    return (
      key.kty === "EC" &&
      key.crv === "P-256" &&
      typeof key.x === "string" &&
      typeof key.y === "string"
    );
  }
  return (
    key.alg === "RS256" &&
    key.kty === "RSA" &&
    typeof key.n === "string" &&
    typeof key.e === "string"
  );
}

function validateAccessClaims(payload, issuer, audience) {
  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (
    payload.iss !== issuer ||
    audiences.length !== 1 ||
    audiences[0] !== audience ||
    typeof payload.sub !== "string" ||
    payload.sub.length < 1 ||
    payload.sub.length > 512 ||
    !Number.isSafeInteger(payload.iat) ||
    !Number.isSafeInteger(payload.exp) ||
    payload.iat > now + allowedClockSkewSeconds ||
    payload.exp <= now - allowedClockSkewSeconds ||
    payload.exp - payload.iat > 24 * 60 * 60
  ) {
    throw new GatewayUserAuthError(401, "invalid_access_token");
  }
  return Object.freeze({
    expiresAtUnixSeconds: payload.exp,
    subject: payload.sub
  });
}

function verifySessionCookie(value, assignmentId, secret, now) {
  const parts = value.split(".");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))
  ) {
    throw new GatewayUserAuthError(401, "invalid_session");
  }
  const expected = createHmac("sha256", secret)
    .update(parts[0], "ascii")
    .digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new GatewayUserAuthError(401, "invalid_session");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw new GatewayUserAuthError(401, "invalid_session");
  }
  if (
    !isRecord(payload) ||
    payload.assignmentId !== assignmentId ||
    typeof payload.sub !== "string" ||
    !Number.isSafeInteger(payload.iat) ||
    !Number.isSafeInteger(payload.exp) ||
    payload.iat > now + allowedClockSkewSeconds ||
    payload.exp <= now
  ) {
    throw new GatewayUserAuthError(401, "invalid_session");
  }
  return Object.freeze({
    expiresAtUnixSeconds: payload.exp,
    subject: payload.sub
  });
}

function readBearer(value) {
  const match = /^Bearer ([A-Za-z0-9._~-]{1,16384})$/u.exec(value ?? "");
  return match?.[1] ?? null;
}

function readCookie(value, name) {
  if (typeof value !== "string" || value.length > 32 * 1024) return null;
  const matches = value
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${name}=`))
    .map((entry) => entry.slice(name.length + 1));
  return matches.length === 1 ? matches[0] : null;
}

function readCookieName(value) {
  if (
    typeof value !== "string" ||
    !/^__Host-[A-Za-z0-9_-]{1,64}$/u.test(value)
  ) {
    throw new Error("invalid Gateway session cookie name");
  }
  return value;
}

function readCookieSecret(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 256) {
    throw new Error("invalid Gateway session cookie secret");
  }
  return value;
}

function readOpaqueToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Gateway fixture token");
  }
  return value;
}

function readIdentifier(value, label) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 512 ||
    value.trim() !== value
  ) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function normalizeIssuer(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway OIDC issuer");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid Gateway OIDC issuer");
  }
  return url.toString().replace(/\/$/u, "");
}

function normalizeJwksUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway OIDC JWKS URL");
  }
  if (
    url.protocol !== "http:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid Gateway OIDC JWKS URL");
  }
  return url.toString();
}

function tokensEqual(actual, expected) {
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest()
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class GatewayUserAuthError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
