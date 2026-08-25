import {
  createEnterpriseOIDCSession,
  type CreateEnterpriseOIDCSessionInput,
  type EnterpriseOIDCSession,
  type EnterpriseOIDCTokenClient
} from "./oidc.ts";

export type TestEnterpriseOIDCTokenClient = Omit<
  EnterpriseOIDCTokenClient,
  "credentialContext" | "revoke"
> &
  Partial<Pick<EnterpriseOIDCTokenClient, "revoke">>;

export function createTestEnterpriseOIDCSession(
  input: Omit<CreateEnterpriseOIDCSessionInput, "tokenClient"> & {
    tokenClient: TestEnterpriseOIDCTokenClient;
  }
): EnterpriseOIDCSession {
  return createEnterpriseOIDCSession({
    ...input,
    tokenClient: {
      async revoke() {},
      ...input.tokenClient,
      credentialContext: Object.freeze({
        clientId: input.config.clientId,
        issuer: "https://id.example.test/",
        revocationEndpoint: "https://id.example.test/oauth2/revoke",
        tokenEndpoint: "https://id.example.test/oauth2/token"
      })
    }
  });
}
