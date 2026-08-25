#!/usr/bin/env node
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { createServer } from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT ?? "8081");
const ISSUER = process.env.ISSUER ?? `http://localhost:${PORT}`;
const CLIENT_ID = process.env.CLIENT_ID ?? "tutti-enterprise-local";
const SUBJECT = process.env.SUBJECT ?? "intern-local";
if (!/^[A-Za-z0-9._:@~-]{1,256}$/u.test(SUBJECT)) {
  throw new Error("invalid OIDC fixture subject");
}
const REDIRECT_URIS = (
  process.env.REDIRECT_URIS ?? "tutti-enterprise://callback"
)
  .split(",")
  .map((s) => s.trim());

// The simulation creates an ephemeral signing key on every start. Production
// identity keys remain HSM- or KMS-backed and are never generated in-process.
const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
});
const exportedPublicJwk = publicKey.export({ format: "jwk" });

const publicJwks = {
  keys: [
    {
      ...exportedPublicJwk,
      alg: "ES256",
      use: "sig",
      kid: "sim-key-1",
    },
  ],
};

const authorizationCodes = new Map();
const refreshTokens = new Map();
const pkceValuePattern = /^[A-Za-z0-9._~-]{43,128}$/u;
const pkceChallengePattern = /^[A-Za-z0-9_-]{43,128}$/u;
const maximumTokenBodyBytes = 16 * 1024;

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(data);
}

async function issueTokenSet(subject, nonce) {
  const now = Math.floor(Date.now() / 1000);
  const accessToken = signJwt({
    aud: CLIENT_ID,
    exp: now + 3600,
    iat: now,
    iss: ISSUER,
    scope: "tutti-enterprise",
    sub: subject,
  });

  const idTokenClaims = {
    azp: CLIENT_ID,
    at_hash: calculateAccessTokenHash(accessToken),
  };
  if (nonce) {
    idTokenClaims.nonce = nonce;
  }
  const idToken = signJwt({
    ...idTokenClaims,
    aud: CLIENT_ID,
    exp: now + 3600,
    iat: now,
    iss: ISSUER,
    sub: subject,
  });

  const refreshToken = `rt-${randomBytes(32).toString("base64url")}`;
  refreshTokens.set(refreshToken, { subject, issuedAt: now });

  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: refreshToken,
    id_token: idToken,
  };
}

function signJwt(claims) {
  const protectedHeader = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: "sim-key-1", typ: "JWT" }),
    "utf8",
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingInput = `${protectedHeader}.${payload}`;
  const signature = sign("sha256", Buffer.from(signingInput, "ascii"), {
    dsaEncoding: "ieee-p1363",
    key: privateKey,
  }).toString("base64url");
  return `${signingInput}.${signature}`;
}

function calculateAccessTokenHash(accessToken) {
  const digest = createHash("sha256").update(accessToken, "utf8").digest();
  return digest.subarray(0, digest.byteLength / 2).toString("base64url");
}

function calculatePkceChallenge(verifier) {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function pkceChallengeMatches(verifier, expectedChallenge) {
  if (
    !pkceValuePattern.test(verifier ?? "") ||
    !pkceChallengePattern.test(expectedChallenge ?? "")
  ) {
    return false;
  }
  const actual = Buffer.from(calculatePkceChallenge(verifier), "ascii");
  const expected = Buffer.from(expectedChallenge, "ascii");
  return (
    actual.byteLength === expected.byteLength &&
    timingSafeEqual(actual, expected)
  );
}

function readTokenRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let bodyBytes = 0;
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      bodyBytes += Buffer.byteLength(chunk, "utf8");
      if (bodyBytes > maximumTokenBodyBytes) {
        tooLarge = true;
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new Error("token_request_too_large"));
        return;
      }
      resolve(body);
    });
    req.on("error", reject);
  });
}

async function handleTokenRequest(req, res) {
  let body;
  try {
    body = await readTokenRequestBody(req);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 400, { error: "invalid_request" });
    }
    return;
  }

  const params = new URLSearchParams(body);
  const grantType = params.get("grant_type");
  if (params.get("client_id") !== CLIENT_ID) {
    sendJson(res, 400, { error: "invalid_client" });
    return;
  }

  if (grantType === "authorization_code") {
    const code = params.get("code");
    const redirectUri = params.get("redirect_uri");
    const stored = authorizationCodes.get(code);
    if (
      !stored ||
      stored.redirectUri !== redirectUri ||
      !pkceChallengeMatches(params.get("code_verifier"), stored.codeChallenge)
    ) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    authorizationCodes.delete(code);
    const tokens = await issueTokenSet(stored.subject, stored.nonce);
    sendJson(res, 200, tokens);
    return;
  }

  if (grantType === "refresh_token") {
    const refreshToken = params.get("refresh_token");
    const stored = refreshTokens.get(refreshToken);
    if (!stored) {
      sendJson(res, 400, { error: "invalid_grant" });
      return;
    }
    refreshTokens.delete(refreshToken);
    const tokens = await issueTokenSet(stored.subject);
    sendJson(res, 200, tokens);
    return;
  }

  sendJson(res, 400, { error: "unsupported_grant_type" });
}

async function handleRevocationRequest(req, res) {
  let body;
  try {
    body = await readTokenRequestBody(req);
  } catch {
    sendJson(res, 400, { error: "invalid_request" });
    return;
  }
  const params = new URLSearchParams(body);
  if (params.get("client_id") !== CLIENT_ID) {
    sendJson(res, 400, { error: "invalid_client" });
    return;
  }
  const token = params.get("token") ?? "";
  if (token.length > 4096) {
    sendJson(res, 400, { error: "invalid_request" });
    return;
  }
  refreshTokens.delete(token);
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (
    req.method === "GET" &&
    url.pathname === "/.well-known/openid-configuration"
  ) {
    sendJson(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      id_token_signing_alg_values_supported: ["ES256"],
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
    sendJson(res, 200, publicJwks);
    return;
  }

  if (req.method === "GET" && url.pathname === "/oauth/authorize") {
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state") ?? "";
    const nonce = url.searchParams.get("nonce") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge");
    if (
      url.searchParams.get("response_type") !== "code" ||
      url.searchParams.get("client_id") !== CLIENT_ID ||
      !REDIRECT_URIS.includes(redirectUri) ||
      url.searchParams.get("code_challenge_method") !== "S256" ||
      !pkceChallengePattern.test(codeChallenge ?? "")
    ) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const code = `code-${randomBytes(24).toString("base64url")}`;
    authorizationCodes.set(code, {
      codeChallenge,
      redirectUri,
      nonce,
      subject: SUBJECT,
    });
    const redirectUrl = new URL(redirectUri);
    redirectUrl.searchParams.set("code", code);
    redirectUrl.searchParams.set("state", state);
    res.writeHead(302, { Location: redirectUrl.toString() });
    res.end();
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/token") {
    void handleTokenRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "server_error" });
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/revoke") {
    void handleRevocationRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "server_error" });
      }
    });
    return;
  }

  sendJson(res, 404, { error: "not_found" });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-oidc] listening on ${PORT}, issuer ${ISSUER}`);
});
