import type { EnterpriseOIDCConfig } from "./oidcContracts.ts";
import { pkceChallenge, randomBase64Url } from "./oidcProtocol.ts";

export interface PendingEnterpriseOIDCAuthorization {
  authorizationEpoch: number;
  codeVerifier: string;
  nonce: string;
  phase: "preparing" | "awaiting_callback" | "exchanging";
  state: string;
}

export function createPendingEnterpriseOIDCAuthorization(input: {
  authorizationEpoch: number;
  config: Pick<
    EnterpriseOIDCConfig,
    "authorizationEndpoint" | "clientId" | "redirectUri" | "scopes"
  >;
  randomBytes(size: number): Uint8Array;
}): { pending: PendingEnterpriseOIDCAuthorization; url: string } {
  const state = randomBase64Url(input.randomBytes, 32);
  const nonce = randomBase64Url(input.randomBytes, 32);
  const codeVerifier = randomBase64Url(input.randomBytes, 64);
  const pending: PendingEnterpriseOIDCAuthorization = {
    authorizationEpoch: input.authorizationEpoch,
    codeVerifier,
    nonce,
    phase: "preparing",
    state
  };
  const authorizationUrl = new URL(input.config.authorizationEndpoint);
  authorizationUrl.searchParams.set("client_id", input.config.clientId);
  authorizationUrl.searchParams.set(
    "code_challenge",
    pkceChallenge(codeVerifier)
  );
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("nonce", nonce);
  authorizationUrl.searchParams.set("redirect_uri", input.config.redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", input.config.scopes.join(" "));
  authorizationUrl.searchParams.set("state", state);
  return { pending, url: authorizationUrl.toString() };
}
