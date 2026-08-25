#!/bin/sh
set -eu
LC_ALL=C
export LC_ALL

exchange_namespace=${EXCHANGE_NAMESPACE:-enterprise-llm-proxy}
client_namespace=${CLIENT_NAMESPACE:-tutti-sandbox-v1}
assignment_id=${ASSIGNMENT_ID:-assignment-contract-test}
kubectl_bin=${KUBECTL:-kubectl}
expected_context=${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}

case "$assignment_id" in ''|*[!a-z0-9-]*|-*|*-) printf '%s\n' 'assignment id must be a lowercase workload identifier' >&2; exit 64;; esac
if [ "${#assignment_id}" -gt 63 ]; then
  printf '%s\n' 'assignment id must contain at most 63 characters' >&2
  exit 64
fi
if [ "$("$kubectl_bin" config current-context)" != "$expected_context" ]; then
  printf '%s\n' 'refusing to clean up outside the expected Kubernetes context' >&2
  exit 1
fi

primary_pod=$("$kubectl_bin" --namespace "$exchange_namespace" get pod \
  --selector cnpg.io/cluster=api-postgresql,role=primary \
  --output jsonpath='{.items[0].metadata.name}')
if [ -z "$primary_pod" ]; then
  printf '%s\n' 'New API PostgreSQL primary was not found' >&2
  exit 1
fi

cat <<'SQL' | "$kubectl_bin" --namespace "$exchange_namespace" exec -i "$primary_pod" -- \
  psql -d newapi --set ON_ERROR_STOP=1 --set assignment_id="$assignment_id" >/dev/null
BEGIN;

WITH affected AS (
  SELECT token_id
  FROM public.tutti_sandbox_assignment_token_exchanges
  WHERE assignment_id = :'assignment_id' AND revoked_at IS NULL
)
UPDATE public.tokens
SET status = 0
WHERE id IN (SELECT token_id FROM affected);

UPDATE public.tutti_sandbox_assignment_token_exchanges
SET revoked_at = now(),
    revoked_by_correlation_id = 'contract-test-cleanup',
    revoked_reason = 'contract-test-cleanup',
    revocation_audit_record_id = 'audit_cleanup_' || gen_random_uuid()::text
WHERE assignment_id = :'assignment_id' AND revoked_at IS NULL;

UPDATE public.tutti_sandbox_assignment_token_policies
SET active = false,
    policy_version = policy_version + 1,
    updated_at = now()
WHERE assignment_id = :'assignment_id' AND active = true;

COMMIT;
SQL

"$kubectl_bin" --namespace "$client_namespace" delete job \
  tutti-sandbox-new-api-token-exchange-contract-smoke --ignore-not-found --wait=true
"$kubectl_bin" --namespace "$client_namespace" delete secret \
  tutti-sandbox-new-api-exchange-contract-test-client --ignore-not-found

printf '%s\n' 'revoked contract-test tokens, deactivated policy, and removed client material'
