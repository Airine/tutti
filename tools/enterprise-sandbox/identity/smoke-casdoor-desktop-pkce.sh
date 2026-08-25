#!/bin/sh
set -eu

# Proves the deployed Casdoor version accepts the public Desktop client with an
# S256 verifier and rejects an otherwise equivalent authorization code that has
# no challenge. Disposable synthetic code rows are inserted directly into the
# Casdoor database so the check does not require or handle a user's password,
# browser cookie, refresh token, or administrator API credential.

kubectl_bin=${KUBECTL:-kubectl}
curl_bin=${CURL:-curl}
node_bin=${NODE:-node}
expected_context=${TUTTI_CASDOOR_KUBE_CONTEXT:-orbstack}
namespace=${TUTTI_CASDOOR_NAMESPACE:-enterprise-sso}
postgres_pod=${TUTTI_CASDOOR_POSTGRES_POD:-singularityx-casdoor-postgresql-0}
source_owner=${TUTTI_CASDOOR_SOURCE_OWNER:-admin}
client_name=tutti-enterprise-desktop
client_id=tutti-enterprise-desktop
token_endpoint=https://sso.singularity-x.ai/api/login/oauth/access_token

for command in "$kubectl_bin" "$curl_bin" "$node_bin" openssl; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'required command is unavailable: %s\n' "$command" >&2
    exit 1
  fi
done
case "$source_owner" in
  *[!A-Za-z0-9_-]* | "")
    printf 'Casdoor source owner contains unsupported characters\n' >&2
    exit 1
    ;;
esac
if [ "$("$kubectl_bin" config current-context)" != "$expected_context" ]; then
  printf 'refusing to test Casdoor on a context other than %s\n' "$expected_context" >&2
  exit 1
fi

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-casdoor-pkce.XXXXXX")
chmod 700 "$temporary_directory"
negative_body=$temporary_directory/negative.json
positive_body=$temporary_directory/positive.json
negative_name=pkce-negative-$(openssl rand -hex 16)
positive_name=pkce-positive-$(openssl rand -hex 16)
negative_code=$(openssl rand -hex 32)
positive_code=$(openssl rand -hex 32)
verifier=$(openssl rand -hex 32)
challenge=$(printf '%s' "$verifier" | openssl dgst -sha256 -binary | \
  openssl base64 -A | tr '+/' '-_' | tr -d '=')
negative_access=pkce_smoke_$(openssl rand -hex 32)
positive_access=pkce_smoke_$(openssl rand -hex 32)

cleanup() {
  cleanup_sql=$(cat <<SQL
DELETE FROM token
WHERE owner = '${source_owner}'
  AND name IN ('${negative_name}', '${positive_name}');
SQL
  )
  printf '%s\n' "$cleanup_sql" | "$kubectl_bin" --context "$expected_context" \
    --namespace "$namespace" exec -i "$postgres_pod" -- \
    sh -ceu 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
    >/dev/null 2>&1 || true
  rm -rf "$temporary_directory"
}
trap cleanup EXIT HUP INT TERM

insert_sql=$(cat <<SQL
BEGIN;

DO \$\$
DECLARE
  client application%ROWTYPE;
BEGIN
  SELECT * INTO client
  FROM application
  WHERE owner = '${source_owner}' AND name = '${client_name}';

  IF NOT FOUND
    OR client.client_id <> '${client_id}'
    OR client.client_secret IS NULL
    OR octet_length(client.client_secret) < 32
    OR client.redirect_uris <> '["tutti-enterprise://oidc/callback"]'
    OR client.grant_types <> '["authorization_code","refresh_token"]' THEN
    RAISE EXCEPTION 'Casdoor Desktop client is not registered with PKCE enforcement';
  END IF;
END
\$\$;

INSERT INTO token
SELECT (jsonb_populate_record(
  NULL::token,
  jsonb_build_object(
    'owner', '${source_owner}',
    'name', '${negative_name}',
    'created_time', to_char(clock_timestamp(), 'YYYY-MM-DD HH24:MI:SS'),
    'application', '${client_name}',
    'organization', application.organization,
    'user', 'pkce-contract-smoke',
    'code', '${negative_code}',
    'access_token', '${negative_access}',
    'expires_in', 900,
    'scope', 'openid',
    'token_type', 'Bearer',
    'code_challenge', '',
    'code_is_used', false,
    'code_expire_in', EXTRACT(EPOCH FROM clock_timestamp() + interval '5 minutes')::bigint,
    'resource', ''
  )
)).*
FROM application
WHERE owner = '${source_owner}' AND name = '${client_name}';

INSERT INTO token
SELECT (jsonb_populate_record(
  NULL::token,
  jsonb_build_object(
    'owner', '${source_owner}',
    'name', '${positive_name}',
    'created_time', to_char(clock_timestamp(), 'YYYY-MM-DD HH24:MI:SS'),
    'application', '${client_name}',
    'organization', application.organization,
    'user', 'pkce-contract-smoke',
    'code', '${positive_code}',
    'access_token', '${positive_access}',
    'expires_in', 900,
    'scope', 'openid',
    'token_type', 'Bearer',
    'code_challenge', '${challenge}',
    'code_is_used', false,
    'code_expire_in', EXTRACT(EPOCH FROM clock_timestamp() + interval '5 minutes')::bigint,
    'resource', ''
  )
)).*
FROM application
WHERE owner = '${source_owner}' AND name = '${client_name}';

COMMIT;
SQL
)
printf '%s\n' "$insert_sql" | "$kubectl_bin" --context "$expected_context" \
  --namespace "$namespace" exec -i "$postgres_pod" -- \
  sh -ceu 'psql -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  >/dev/null

request_token() {
  code=$1
  code_verifier=$2
  output=$3
  {
    printf 'url = "%s"\n' "$token_endpoint"
    printf 'request = "POST"\n'
    printf 'header = "Content-Type: application/x-www-form-urlencoded"\n'
    printf 'data = "grant_type=authorization_code&client_id=%s&code=%s' \
      "$client_id" "$code"
    if [ -n "$code_verifier" ]; then
      printf '&code_verifier=%s' "$code_verifier"
    fi
    printf '"\n'
    printf 'connect-timeout = 10\nmax-time = 30\nmax-redirs = 0\n'
    printf 'silent\nshow-error\n'
  } | "$curl_bin" --config - --output "$output" --write-out '%{http_code}'
}

negative_status=$(request_token "$negative_code" "" "$negative_body")
positive_status=$(request_token "$positive_code" "$verifier" "$positive_body")

"$node_bin" --input-type=module - "$negative_status" "$negative_body" "$positive_status" \
  "$positive_body" <<'NODE'
const [negativeStatus, negativePath, positiveStatus, positivePath] =
  process.argv.slice(2);
const fs = await import("node:fs/promises");

async function readBoundedJson(path) {
  const body = await fs.readFile(path);
  if (body.length === 0 || body.length > 64 * 1024) {
    throw new Error("Casdoor returned an invalid bounded response");
  }
  return JSON.parse(body.toString("utf8"));
}

const denied = await readBoundedJson(negativePath);
if (
  negativeStatus !== "401" ||
  denied?.error !== "invalid_client" ||
  Object.hasOwn(denied, "access_token")
) {
  throw new Error("Casdoor did not reject authorization-code exchange without PKCE");
}

const allowed = await readBoundedJson(positivePath);
if (
  positiveStatus !== "200" ||
  typeof allowed?.access_token !== "string" ||
  allowed.access_token.length === 0 ||
  allowed?.token_type !== "Bearer" ||
  Object.hasOwn(allowed, "error")
) {
  throw new Error("Casdoor did not accept the S256 PKCE authorization-code exchange");
}
NODE

printf '%s\n' '{"clientId":"tutti-enterprise-desktop","negativeNoChallenge":"denied","positiveS256":"accepted","status":"ok"}'
