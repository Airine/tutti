#!/bin/sh
set -eu

namespace=${NAMESPACE:-enterprise-llm-proxy}
role_name=tutti_sandbox_exchange
issuer_username=tutti-sandbox-token-exchange
secret_name=tutti-sandbox-new-api-exchange-database
kubectl_bin=${KUBECTL:-kubectl}
rotate_database_password=${TUTTI_ROTATE_EXCHANGE_DATABASE_PASSWORD:-0}

if [ "$("$kubectl_bin" config current-context)" != "orbstack" ]; then
  printf '%s\n' 'refusing to bootstrap outside the orbstack context' >&2
  exit 1
fi

primary_pod=$("$kubectl_bin" --namespace "$namespace" get pod \
  --selector cnpg.io/cluster=api-postgresql,role=primary \
  --output jsonpath='{.items[0].metadata.name}')
if [ -z "$primary_pod" ]; then
  printf '%s\n' 'New API PostgreSQL primary was not found' >&2
  exit 1
fi

case "$rotate_database_password" in
  0|1) ;;
  *) printf '%s\n' 'TUTTI_ROTATE_EXCHANGE_DATABASE_PASSWORD must be 0 or 1' >&2; exit 64;;
esac
database_secret_exists=0
if "$kubectl_bin" --namespace "$namespace" get secret "$secret_name" >/dev/null 2>&1; then
  database_secret_exists=1
fi
temporary_sql=$(mktemp "${TMPDIR:-/tmp}/tutti-new-api-token-exchange.XXXXXX")
cleanup() {
  rm -f "$temporary_sql"
}
trap cleanup EXIT INT TERM

cat >"$temporary_sql" <<'SQL'
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tutti_sandbox_exchange') THEN
    CREATE ROLE tutti_sandbox_exchange LOGIN NOINHERIT NOCREATEDB NOCREATEROLE
      NOSUPERUSER NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
  END IF;
END
$$;

ALTER ROLE tutti_sandbox_exchange LOGIN NOINHERIT NOCREATEDB NOCREATEROLE
  NOSUPERUSER NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;

INSERT INTO public.users (
  username, password, display_name, role, status, quota, "group", created_at, last_login_at
) VALUES (
  'tutti-sandbox-token-exchange',
  '!not-loginable-tutti-sandbox-token-exchange!',
  'Tutti Sandbox token issuer',
  1,
  1,
  2147483647,
  'vip',
  EXTRACT(EPOCH FROM now())::bigint,
  0
)
ON CONFLICT (username) DO UPDATE
  SET password = EXCLUDED.password,
      display_name = EXCLUDED.display_name,
      status = 1,
      "group" = 'vip';

CREATE TABLE IF NOT EXISTS public.tutti_sandbox_assignment_token_policies (
  assignment_id text PRIMARY KEY,
  oidc_subject text NOT NULL,
  allowed_models text[] NOT NULL CHECK (cardinality(allowed_models) > 0),
  allowed_protocols text[] NOT NULL CHECK (cardinality(allowed_protocols) > 0),
  new_api_group varchar(64) NOT NULL DEFAULT 'default',
  token_ttl_seconds integer NOT NULL CHECK (token_ttl_seconds BETWEEN 15 AND 300),
  remain_quota integer NOT NULL CHECK (remain_quota > 0),
  policy_version bigint NOT NULL CHECK (policy_version > 0),
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.tutti_sandbox_enforce_assignment_policy_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.assignment_id IS DISTINCT FROM OLD.assignment_id OR
     NEW.policy_version < OLD.policy_version THEN
    RAISE EXCEPTION 'assignment_policy_version_not_monotonic' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.policy_version = OLD.policy_version THEN
    IF ROW(
      NEW.oidc_subject,
      NEW.allowed_models,
      NEW.allowed_protocols,
      NEW.new_api_group,
      NEW.token_ttl_seconds,
      NEW.remain_quota,
      NEW.active
    ) IS DISTINCT FROM ROW(
      OLD.oidc_subject,
      OLD.allowed_models,
      OLD.allowed_protocols,
      OLD.new_api_group,
      OLD.token_ttl_seconds,
      OLD.remain_quota,
      OLD.active
    ) THEN
      RAISE EXCEPTION 'assignment_policy_version_reused' USING ERRCODE = 'P0001';
    END IF;
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS tutti_sandbox_assignment_policy_version_guard
  ON public.tutti_sandbox_assignment_token_policies;
CREATE TRIGGER tutti_sandbox_assignment_policy_version_guard
BEFORE UPDATE ON public.tutti_sandbox_assignment_token_policies
FOR EACH ROW EXECUTE FUNCTION public.tutti_sandbox_enforce_assignment_policy_version();

ALTER FUNCTION public.tutti_sandbox_enforce_assignment_policy_version()
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.tutti_sandbox_enforce_assignment_policy_version()
  FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.tutti_sandbox_assignment_token_exchanges (
  exchange_id text PRIMARY KEY,
  audit_record_id text NOT NULL UNIQUE,
  assignment_id text NOT NULL REFERENCES public.tutti_sandbox_assignment_token_policies(assignment_id),
  runtime_session_id text NOT NULL,
  oidc_subject text NOT NULL,
  correlation_id text NOT NULL,
  requested_protocols text[] NOT NULL,
  allowed_protocols text[] NOT NULL,
  allowed_models text[] NOT NULL,
  policy_version bigint NOT NULL,
  token_id bigint NOT NULL UNIQUE REFERENCES public.tokens(id),
  token_key_sha256 text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_correlation_id text,
  revoked_reason text,
  revocation_audit_record_id text
);

CREATE INDEX IF NOT EXISTS tutti_sandbox_assignment_token_exchanges_active_idx
  ON public.tutti_sandbox_assignment_token_exchanges (assignment_id, runtime_session_id)
  WHERE revoked_at IS NULL;

-- New API requires both the native issuer user and each issued token to have
-- quota. Repair only the original zero-quota bootstrap state and never refill
-- an issuer that has evidence of prior consumption.
UPDATE public.users AS issuer
SET quota = 2147483647
WHERE issuer.username = 'tutti-sandbox-token-exchange'
  AND issuer.quota = 0
  AND NOT EXISTS (
    SELECT 1
    FROM public.tutti_sandbox_assignment_token_exchanges AS exchange
    JOIN public.tokens AS token ON token.id = exchange.token_id
    WHERE token.used_quota > 0
  );

CREATE OR REPLACE FUNCTION public.tutti_sandbox_issue_assignment_token(
  p_assignment_id text,
  p_runtime_session_id text,
  p_correlation_id text,
  p_requested_protocols text[],
  p_token_key text
) RETURNS TABLE (
  exchange_id text,
  audit_record_id text,
  expires_at_unix bigint,
  oidc_subject text,
  allowed_models text[],
  allowed_protocols text[],
  policy_version bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  policy public.tutti_sandbox_assignment_token_policies%ROWTYPE;
  issuer_user_id bigint;
  inserted_token_id bigint;
  expiry timestamptz;
  created_exchange_id text;
  created_audit_record_id text;
BEGIN
  SELECT * INTO policy
    FROM public.tutti_sandbox_assignment_token_policies
    WHERE assignment_id = p_assignment_id AND active = true
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'assignment_policy_denied' USING ERRCODE = 'P0001';
  END IF;

  IF policy.oidc_subject IS NULL OR length(policy.oidc_subject) = 0 OR
     octet_length(policy.oidc_subject) > 4096 OR
     policy.oidc_subject ~ '[[:cntrl:]]' OR
     policy.policy_version < 1 OR policy.policy_version > 9007199254740991 OR
     cardinality(policy.allowed_models) IS NULL OR
     cardinality(policy.allowed_models) = 0 OR
     cardinality(policy.allowed_models) > 256 OR
     EXISTS (
       SELECT 1 FROM unnest(policy.allowed_models) AS configured(model)
       WHERE configured.model IS NULL OR
         configured.model !~ '^[A-Za-z0-9._:/-]+$' OR
         octet_length(configured.model) > 4096
     ) OR
     (SELECT count(*) <> count(DISTINCT configured.model)
      FROM unnest(policy.allowed_models) AS configured(model)) OR
     cardinality(policy.allowed_protocols) IS NULL OR
     cardinality(policy.allowed_protocols) = 0 OR
     cardinality(policy.allowed_protocols) > 2 OR
     EXISTS (
       SELECT 1 FROM unnest(policy.allowed_protocols) AS configured(protocol)
       WHERE configured.protocol NOT IN ('openai-responses', 'anthropic-messages')
     ) OR
     (SELECT count(*) <> count(DISTINCT configured.protocol)
      FROM unnest(policy.allowed_protocols) AS configured(protocol)) THEN
    RAISE EXCEPTION 'assignment_policy_denied' USING ERRCODE = 'P0001';
  END IF;

  IF p_runtime_session_id IS NULL OR length(p_runtime_session_id) = 0 OR
     p_correlation_id IS NULL OR length(p_correlation_id) = 0 OR
     p_token_key !~ '^[A-Za-z0-9]{48}$' OR
     cardinality(p_requested_protocols) IS NULL OR cardinality(p_requested_protocols) = 0 OR
     cardinality(p_requested_protocols) > 2 OR
     EXISTS (
       SELECT 1 FROM unnest(p_requested_protocols) AS requested(protocol)
       WHERE requested.protocol NOT IN ('openai-responses', 'anthropic-messages')
          OR requested.protocol <> ALL(policy.allowed_protocols)
     ) THEN
    RAISE EXCEPTION 'assignment_policy_denied' USING ERRCODE = 'P0001';
  END IF;

  IF (
    SELECT count(*)
    FROM public.tutti_sandbox_assignment_token_exchanges
    WHERE assignment_id = p_assignment_id
      AND revoked_at IS NULL
      AND expires_at > now()
  ) >= 32 THEN
    RAISE EXCEPTION 'assignment_policy_denied' USING ERRCODE = 'P0001';
  END IF;

  SELECT id INTO issuer_user_id
    FROM public.users
    WHERE username = 'tutti-sandbox-token-exchange' AND status = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'token_issuer_unavailable' USING ERRCODE = 'P0001';
  END IF;

  expiry := now() + make_interval(secs => policy.token_ttl_seconds);
  INSERT INTO public.tokens (
    user_id, key, status, name, created_time, accessed_time, expired_time,
    remain_quota, unlimited_quota, model_limits_enabled, model_limits, allow_ips,
    used_quota, "group", cross_group_retry
  ) VALUES (
    issuer_user_id,
    p_token_key,
    1,
    left('tutti-sandbox:' || p_assignment_id || ':' || p_runtime_session_id, 50),
    EXTRACT(EPOCH FROM now())::bigint,
    EXTRACT(EPOCH FROM now())::bigint,
    EXTRACT(EPOCH FROM expiry)::bigint,
    policy.remain_quota,
    false,
    true,
    array_to_string(policy.allowed_models, ','),
    '',
    0,
    policy.new_api_group,
    false
  ) RETURNING id INTO inserted_token_id;

  created_exchange_id := 'exchange_' || gen_random_uuid()::text;
  created_audit_record_id := 'audit_' || gen_random_uuid()::text;
  INSERT INTO public.tutti_sandbox_assignment_token_exchanges (
    exchange_id, audit_record_id, assignment_id, runtime_session_id, oidc_subject,
    correlation_id, requested_protocols, allowed_protocols, allowed_models,
    policy_version, token_id, token_key_sha256, expires_at
  ) VALUES (
    created_exchange_id,
    created_audit_record_id,
    p_assignment_id,
    p_runtime_session_id,
    policy.oidc_subject,
    p_correlation_id,
    p_requested_protocols,
    p_requested_protocols,
    policy.allowed_models,
    policy.policy_version,
    inserted_token_id,
    encode(digest(p_token_key, 'sha256'), 'hex'),
    expiry
  );

  RETURN QUERY SELECT
    created_exchange_id,
    created_audit_record_id,
    EXTRACT(EPOCH FROM expiry)::bigint,
    policy.oidc_subject,
    policy.allowed_models,
    p_requested_protocols,
    policy.policy_version;
END
$$;

CREATE OR REPLACE FUNCTION public.tutti_sandbox_revoke_assignment_tokens(
  p_assignment_id text,
  p_runtime_session_id text,
  p_correlation_id text,
  p_reason text
) RETURNS TABLE (
  audit_record_id text,
  revoked_tokens bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  created_audit_record_id text;
  revoked_count bigint;
BEGIN
  IF p_assignment_id IS NULL OR length(p_assignment_id) = 0 OR
     p_runtime_session_id IS NULL OR length(p_runtime_session_id) = 0 OR
     p_correlation_id IS NULL OR length(p_correlation_id) = 0 OR
     p_reason IS NULL OR length(p_reason) = 0 THEN
    RAISE EXCEPTION 'assignment_policy_denied' USING ERRCODE = 'P0001';
  END IF;

  created_audit_record_id := 'audit_revocation_' || gen_random_uuid()::text;
  UPDATE public.tokens AS token
    SET status = 0
    FROM public.tutti_sandbox_assignment_token_exchanges AS exchange
    WHERE token.id = exchange.token_id
      AND exchange.assignment_id = p_assignment_id
      AND exchange.runtime_session_id = p_runtime_session_id
      AND exchange.revoked_at IS NULL;
  GET DIAGNOSTICS revoked_count = ROW_COUNT;

  UPDATE public.tutti_sandbox_assignment_token_exchanges
    SET revoked_at = now(),
        revoked_by_correlation_id = p_correlation_id,
        revoked_reason = p_reason,
        revocation_audit_record_id = created_audit_record_id
    WHERE assignment_id = p_assignment_id
      AND runtime_session_id = p_runtime_session_id
      AND revoked_at IS NULL;

  RETURN QUERY SELECT created_audit_record_id, revoked_count;
END
$$;

ALTER FUNCTION public.tutti_sandbox_issue_assignment_token(text, text, text, text[], text)
  OWNER TO postgres;
ALTER FUNCTION public.tutti_sandbox_revoke_assignment_tokens(text, text, text, text)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.tutti_sandbox_issue_assignment_token(text, text, text, text[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tutti_sandbox_revoke_assignment_tokens(text, text, text, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO tutti_sandbox_exchange;
GRANT EXECUTE ON FUNCTION public.tutti_sandbox_issue_assignment_token(text, text, text, text[], text)
  TO tutti_sandbox_exchange;
GRANT EXECUTE ON FUNCTION public.tutti_sandbox_revoke_assignment_tokens(text, text, text, text)
  TO tutti_sandbox_exchange;
REVOKE ALL ON TABLE public.tokens FROM tutti_sandbox_exchange;
REVOKE ALL ON TABLE public.users FROM tutti_sandbox_exchange;
REVOKE ALL ON TABLE public.tutti_sandbox_assignment_token_policies FROM tutti_sandbox_exchange;
REVOKE ALL ON TABLE public.tutti_sandbox_assignment_token_exchanges FROM tutti_sandbox_exchange;

COMMIT;
SQL

"$kubectl_bin" --namespace "$namespace" exec -i "$primary_pod" -- \
  psql -d newapi --set ON_ERROR_STOP=1 <"$temporary_sql"
if [ "$database_secret_exists" -eq 0 ] || [ "$rotate_database_password" -eq 1 ]; then
  database_password=$(openssl rand -hex 32)
  database_url="postgresql://${role_name}:${database_password}@api-postgresql-rw.${namespace}.svc:5432/newapi"
  printf "ALTER ROLE %s PASSWORD '%s';\n" "$role_name" "$database_password" | \
    "$kubectl_bin" --namespace "$namespace" exec -i "$primary_pod" -- \
      psql -d newapi --set ON_ERROR_STOP=1 >/dev/null

  database_url_encoded=$(printf '%s' "$database_url" | openssl base64 -A)
  printf '%s\n' \
    "{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"${secret_name}\",\"namespace\":\"${namespace}\"},\"type\":\"Opaque\",\"data\":{\"database-url\":\"${database_url_encoded}\"}}" | \
    "$kubectl_bin" apply --filename=- >/dev/null
  unset database_password database_url database_url_encoded
fi

printf '%s\n' 'bootstrapped restricted New API assignment-token exchange database access'
