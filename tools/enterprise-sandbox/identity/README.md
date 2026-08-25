# Casdoor Desktop Client

`register-casdoor-desktop-client.sh` registers the Enterprise Electron client
as the public `tutti-enterprise-desktop` OAuth/OIDC application. It copies the
interactive sign-in configuration of the existing `intern-sandbox-workbench`
application, then fixes the desktop-only values:

- redirect URI: `tutti-enterprise://oidc/callback`
- grants: Authorization Code and refresh token
- access-token lifetime: 15 minutes
- refresh-token lifetime: 30 days
- token format: JWT
- desktop client secret: none (the desktop uses S256 PKCE and remains a public
  native client)
- Casdoor server-only PKCE enforcement marker: a random 256-bit value stored
  only in the application row and never embedded in or returned to the desktop

Run it on the Kubernetes host only:

```sh
cd /path/to/tutti
tools/enterprise-sandbox/identity/register-casdoor-desktop-client.sh
```

Casdoor currently has no per-application `require PKCE` field. Its token
endpoint permits a challenged authorization code to omit the configured
secret, but requires the configured secret when the code has no challenge. The
server-only marker uses that behavior to reject unchallenged code exchange
without making the desktop a confidential client. A future Casdoor upgrade
must retain the negative no-challenge exchange test before rollout.

The script fails unless the active Kubernetes context is `orbstack` and prints
only non-secret registration metadata. It preserves an existing strong marker
on repeat runs. Override the Kubernetes executable,
context, namespace, PostgreSQL pod, or source application through the
documented `TUTTI_CASDOOR_*` environment variables in the script when an
operator has intentionally changed that topology.

After registration and after every Casdoor upgrade, run:

```sh
tools/enterprise-sandbox/identity/smoke-casdoor-desktop-pkce.sh
```

The smoke creates two disposable synthetic authorization-code rows without a
real user credential. It proves that the public token endpoint rejects the code
without a challenge and accepts the equivalent S256 flow, emits only the two
boolean outcomes, and deletes both rows on exit. It never reads or sends the
server-only marker.

The matching desktop configuration uses Casdoor's Authorization Code + S256
PKCE endpoints and its full-SSO logout endpoint. Casdoor does not publish an
OAuth RFC 7009 revocation endpoint, so `/api/sso-logout` is an explicit
`casdoor-sso-logout` mode: it obtains an access token from the current refresh
family if necessary, then asks Casdoor to expire all of that user's SSO tokens.
It must never be configured as a generic `refresh-token` revocation endpoint.
