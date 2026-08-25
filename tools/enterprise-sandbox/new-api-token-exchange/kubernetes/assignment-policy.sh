#!/bin/sh
set -eu
LC_ALL=C
export LC_ALL

if [ "$#" -ne 8 ]; then
  printf '%s\n' 'usage: assignment-policy.sh <assignment-id> <oidc-subject> <models-csv> <protocols-csv> <group> <quota> <ttl-seconds> <policy-version>' >&2
  exit 64
fi

assignment_id=$1
oidc_subject=$2
models=$3
protocols=$4
new_api_group=$5
quota=$6
ttl_seconds=$7
policy_version=$8
namespace=${NAMESPACE:-enterprise-llm-proxy}
kubectl_bin=${KUBECTL:-kubectl}
expected_context=${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}

case "$assignment_id" in ''|*[!a-z0-9-]*|-*|*-) printf '%s\n' 'assignment id must be a lowercase workload identifier' >&2; exit 64;; esac
if [ "${#assignment_id}" -gt 63 ]; then
  printf '%s\n' 'assignment id must contain at most 63 characters' >&2
  exit 64
fi
case "$oidc_subject" in ''|*[[:cntrl:]]*) printf '%s\n' 'OIDC subject must be a bounded non-control string' >&2; exit 64;; esac
if [ "${#oidc_subject}" -gt 4096 ]; then
  printf '%s\n' 'OIDC subject must contain at most 4096 bytes' >&2
  exit 64
fi
case "$models" in ''|*,|,*|*,,*|*' '*|*[!A-Za-z0-9._:/,-]*) printf '%s\n' 'models must be a non-empty safe comma-separated list' >&2; exit 64;; esac
case "$protocols" in ''|*,|,*|*' '*) printf '%s\n' 'protocols must be a non-empty comma-separated list without spaces' >&2; exit 64;; esac
case "$new_api_group" in vip) ;; *) printf '%s\n' 'only the approved vip New API routing group is permitted' >&2; exit 64;; esac
case "$quota" in *[!0-9]*|'') printf '%s\n' 'quota must be a positive integer' >&2; exit 64;; esac
case "$ttl_seconds" in *[!0-9]*|'') printf '%s\n' 'TTL must be an integer from 15 through 300 seconds' >&2; exit 64;; esac
case "$policy_version" in *[!0-9]*|'') printf '%s\n' 'policy version must be a positive integer' >&2; exit 64;; esac
if [ "$quota" -le 0 ] || [ "$quota" -gt 2147483647 ] || \
   [ "$ttl_seconds" -lt 15 ] || [ "$ttl_seconds" -gt 300 ] || \
   [ "$policy_version" -le 0 ] || [ "$policy_version" -gt 9007199254740990 ]; then
  printf '%s\n' 'quota, TTL, or policy version is outside its allowed range' >&2
  exit 64
fi

case "$protocols" in
  openai-responses|anthropic-messages|openai-responses,anthropic-messages|anthropic-messages,openai-responses) ;;
  *) printf '%s\n' 'protocols must be an exact unique subset of OpenAI Responses and Anthropic Messages' >&2; exit 64;;
esac

old_ifs=$IFS
IFS=,
set -- $models
IFS=$old_ifs
if [ "$#" -gt 256 ]; then
  printf '%s\n' 'models must contain at most 256 entries' >&2
  exit 64
fi
seen_models=,
for model do
  if [ "${#model}" -gt 4096 ]; then
    printf '%s\n' 'model identifiers must contain at most 4096 bytes' >&2
    exit 64
  fi
  case "$seen_models" in
    *,"$model",*) printf '%s\n' 'models must not contain duplicates' >&2; exit 64;;
  esac
  seen_models="${seen_models}${model},"
done

if [ "$("$kubectl_bin" config current-context)" != "$expected_context" ]; then
  printf '%s\n' 'refusing to mutate assignment policy outside the expected Kubernetes context' >&2
  exit 1
fi

primary_pod=$("$kubectl_bin" --namespace "$namespace" get pod \
  --selector cnpg.io/cluster=api-postgresql,role=primary \
  --output jsonpath='{.items[0].metadata.name}')
if [ -z "$primary_pod" ]; then
  printf '%s\n' 'New API PostgreSQL primary was not found' >&2
  exit 1
fi

cat <<'SQL' | "$kubectl_bin" --namespace "$namespace" exec -i "$primary_pod" -- \
  psql -d newapi --set ON_ERROR_STOP=1 \
    --set assignment_id="$assignment_id" \
    --set oidc_subject="$oidc_subject" \
    --set models="$models" \
    --set protocols="$protocols" \
    --set new_api_group="$new_api_group" \
    --set quota="$quota" \
    --set ttl_seconds="$ttl_seconds" \
    --set policy_version="$policy_version" >/dev/null
INSERT INTO public.tutti_sandbox_assignment_token_policies (
  assignment_id, oidc_subject, allowed_models, allowed_protocols, new_api_group,
  token_ttl_seconds, remain_quota, policy_version, active, updated_at
) VALUES (
  :'assignment_id',
  :'oidc_subject',
  string_to_array(:'models', ','),
  string_to_array(:'protocols', ','),
  :'new_api_group',
  :'ttl_seconds'::integer,
  :'quota'::integer,
  :'policy_version'::bigint,
  true,
  now()
)
ON CONFLICT (assignment_id) DO UPDATE SET
  oidc_subject = EXCLUDED.oidc_subject,
  allowed_models = EXCLUDED.allowed_models,
  allowed_protocols = EXCLUDED.allowed_protocols,
  new_api_group = EXCLUDED.new_api_group,
  token_ttl_seconds = EXCLUDED.token_ttl_seconds,
  remain_quota = EXCLUDED.remain_quota,
  policy_version = EXCLUDED.policy_version,
  active = true,
  updated_at = now();
SQL

printf 'upserted private policy for assignment %s\n' "$assignment_id"
