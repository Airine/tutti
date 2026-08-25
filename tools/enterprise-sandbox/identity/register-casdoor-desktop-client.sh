#!/bin/sh
set -eu

# Registers the public PKCE client used by the Enterprise desktop. Casdoor does
# not expose a per-application "require PKCE" switch. Its token endpoint does,
# however, allow a challenged authorization code to omit the configured client
# secret while requiring the secret for an unchallenged code. A random,
# server-only marker therefore makes omission of PKCE fail closed without ever
# turning the native desktop into a confidential client.

kubectl_bin="${KUBECTL:-kubectl}"
expected_context="${TUTTI_CASDOOR_KUBE_CONTEXT:-orbstack}"
namespace="${TUTTI_CASDOOR_NAMESPACE:-enterprise-sso}"
postgres_pod="${TUTTI_CASDOOR_POSTGRES_POD:-singularityx-casdoor-postgresql-0}"
source_owner="${TUTTI_CASDOOR_SOURCE_OWNER:-admin}"
source_application="${TUTTI_CASDOOR_SOURCE_APPLICATION:-intern-sandbox-workbench}"
client_name="tutti-enterprise-desktop"
redirect_uri="tutti-enterprise://oidc/callback"

case "$source_owner" in
  *[!A-Za-z0-9_-]* | "")
    printf 'Casdoor source owner/application contains unsupported characters\n' >&2
    exit 1
    ;;
esac
case "$source_application" in
  *[!A-Za-z0-9_-]* | "")
    printf 'Casdoor source owner/application contains unsupported characters\n' >&2
    exit 1
    ;;
esac

if ! command -v "$kubectl_bin" >/dev/null 2>&1; then
  printf 'kubectl command is unavailable: %s\n' "$kubectl_bin" >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
  printf 'openssl is required to generate the server-only PKCE enforcement marker\n' >&2
  exit 1
fi

current_context=$("$kubectl_bin" config current-context)
if [ "$current_context" != "$expected_context" ]; then
  printf 'refusing to register Casdoor client on context %s; expected %s\n' \
    "$current_context" "$expected_context" >&2
  exit 1
fi

"$kubectl_bin" --context "$expected_context" --namespace "$namespace" \
  get pod "$postgres_pod" >/dev/null

# This value is sent to PostgreSQL over stdin, is retained only by Casdoor, and
# is never printed or embedded in the desktop. Existing strong markers are
# preserved so rerunning registration does not rotate authorization policy.
pkce_enforcement_marker=$(openssl rand -hex 32)
case "$pkce_enforcement_marker" in
  *[!0-9a-f]* | "")
    printf 'failed to generate a 256-bit PKCE enforcement marker\n' >&2
    exit 1
    ;;
esac
if [ "${#pkce_enforcement_marker}" -ne 64 ]; then
  printf 'failed to generate a 256-bit PKCE enforcement marker\n' >&2
  exit 1
fi

# Preserve the source application's existing organization/provider/sign-in
# configuration. The only secret-bearing field is explicitly reset to empty:
# this is a public Authorization Code + S256 PKCE client and must not embed a
# client secret in the Electron application. The server-only marker is not a
# desktop credential; it exists solely to make Casdoor reject unchallenged
# authorization-code exchange.
sql=$(cat <<SQL
BEGIN;

INSERT INTO application
SELECT (jsonb_populate_record(
  NULL::application,
  to_jsonb(source)
  || jsonb_build_object(
    'name', '${client_name}',
    'display_name', 'Tutti Enterprise Desktop',
    'homepage_url', 'https://sandbox.singularity-x.ai:9443',
    'description', 'Tutti Enterprise desktop public PKCE client.',
    'client_id', '${client_name}',
    'client_secret', '${pkce_enforcement_marker}',
    'redirect_uris', '["${redirect_uri}"]',
    'token_format', 'JWT',
    'expire_in_hours', 0.25,
    'refresh_expire_in_hours', 720,
    'cookie_expire_in_hours', 720,
    'grant_types', '["authorization_code","refresh_token"]'
  )
)).*
FROM application AS source
WHERE source.owner = '${source_owner}'
  AND source.name = '${source_application}'
ON CONFLICT (owner, name) DO NOTHING;

UPDATE application
SET client_secret = '${pkce_enforcement_marker}'
WHERE owner = '${source_owner}'
  AND name = '${client_name}'
  AND (client_secret IS NULL OR octet_length(client_secret) < 32);

DO \$\$
DECLARE
  client application%ROWTYPE;
BEGIN
  SELECT * INTO client
  FROM application
  WHERE owner = '${source_owner}'
    AND name = '${client_name}';

  IF NOT FOUND
    OR client.client_id <> '${client_name}'
    OR client.client_secret IS NULL
    OR octet_length(client.client_secret) < 32
    OR client.redirect_uris <> '["${redirect_uri}"]'
    OR client.grant_types <> '["authorization_code","refresh_token"]'
    OR client.token_format <> 'JWT'
    OR client.expire_in_hours <> 0.25
    OR client.refresh_expire_in_hours <> 720 THEN
    RAISE EXCEPTION 'Casdoor desktop client is missing or does not match the required public-PKCE policy';
  END IF;
END
\$\$;

COMMIT;

SELECT owner, name, client_id, redirect_uris, grant_types, token_format,
       expire_in_hours, refresh_expire_in_hours,
       octet_length(client_secret) >= 32 AS pkce_enforced
FROM application
WHERE owner = '${source_owner}'
  AND name = '${client_name}';
SQL
)

printf '%s\n' "$sql" | "$kubectl_bin" --context "$expected_context" \
  --namespace "$namespace" exec -i "$postgres_pod" -- \
  sh -ceu 'psql -v ON_ERROR_STOP=1 -P pager=off -U "$POSTGRES_USER" -d "$POSTGRES_DB"'

printf '%s\n' "Casdoor Desktop client registered: ${client_name} (${redirect_uri})"
