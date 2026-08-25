import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";

import { createGatewayUserAuthenticator } from "../docker-simulations/gateway/user-auth.mjs";

test("Gateway accepts Casdoor's RS256 access-token/JWKS profile", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2_048
  });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    alg: "RS256",
    kid: "casdoor-rsa-key",
    use: "sig"
  };
  const server = createServer((_request, response) => {
    const body = JSON.stringify({ keys: [jwk] });
    response.writeHead(200, {
      "content-length": Buffer.byteLength(body),
      "content-type": "application/json"
    });
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const now = Math.floor(Date.now() / 1_000);
  const payload = {
    aud: "tutti-enterprise-desktop",
    exp: now + 15 * 60,
    iat: now - 1,
    iss: "https://sso.singularity-x.ai",
    sub: "casdoor-subject-1"
  };
  const header = { alg: "RS256", kid: jwk.kid, typ: "JWT" };
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const token = `${signingInput}.${sign("sha256", Buffer.from(signingInput, "ascii"), privateKey).toString("base64url")}`;
  const authenticator = createGatewayUserAuthenticator({
    audience: "tutti-enterprise-desktop",
    cookieName: "__Host-tutti-sandbox-session",
    cookieSecret: "gateway-session-secret-at-least-32-bytes",
    fixtureToken: "fixture-token",
    issuer: "https://sso.singularity-x.ai",
    jwksUrl: `http://127.0.0.1:${address.port}/.well-known/jwks`
  });

  try {
    const identity = await authenticator.authenticate(
      { headers: { authorization: `Bearer ${token}` } },
      "assignment-1",
      { allowCookie: false }
    );
    assert.equal(identity.subject, payload.sub);
  } finally {
    server.close();
    await once(server, "close");
  }
});

function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
