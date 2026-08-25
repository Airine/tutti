#!/usr/bin/env bash
set -Eeuo pipefail

if (($# != 1)) || [[ $1 != install && $1 != remove ]]; then
  printf 'usage: project-contract-test-new-api-identity.sh install|remove\n' >&2
  exit 64
fi

action=$1
context=${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}
kubectl_bin=${KUBECTL:-kubectl}
source_namespace=${TUTTI_SANDBOX_SOURCE_NAMESPACE:-tutti-sandbox-v1}
runtime_namespace=tutti-assignment-local-demo-runtime
client_secret=tutti-sandbox-new-api-exchange-contract-test-client

if [[ $($kubectl_bin config current-context) != "$context" ]]; then
  printf 'Refusing to modify test identity outside Kubernetes context %s.\n' \
    "$context" >&2
  exit 1
fi

$kubectl_bin --context "$context" -n "$source_namespace" get secret \
  "$client_secret" >/dev/null

read_data() {
  local namespace=$1
  local secret=$2
  local key=$3
  $kubectl_bin --context "$context" -n "$namespace" get secret "$secret" \
    -o "jsonpath={.data.${key//./\\.}}"
}

require_base64() {
  local value=$1
  [[ ${#value} -ge 4 && ${#value} -le 1400000 && \
     $((${#value} % 4)) -eq 0 && \
     $value =~ ^[A-Za-z0-9+/]*={0,2}$ ]]
}

ca=$(read_data "$source_namespace" "$client_secret" 'ca.pem')
certificate=$(read_data "$source_namespace" "$client_secret" 'client-cert.pem')
key=$(read_data "$source_namespace" "$client_secret" 'client-key.pem')
runtime_session_id=runtime-local-demo
runtime_session_id_encoded=$(printf '%s' "$runtime_session_id" | base64 | tr -d '\r\n')
for value in "$ca" "$certificate" "$key"; do
  require_base64 "$value" || {
    printf 'Contract-test client Secret contains invalid identity data.\n' >&2
    exit 1
  }
done

destination_keys=(
  new-api-exchange-ca.pem
  new-api-exchange-client-cert.pem
  new-api-exchange-client-key.pem
  new-api-exchange-runtime-session-id
)
expected_values=("$ca" "$certificate" "$key" "$runtime_session_id_encoded")
destinations=(
  "$source_namespace:tutti-sandbox-runtime"
  "$runtime_namespace:assignment-runtime-identity"
)

secret_exists() {
  $kubectl_bin --context "$context" -n "$1" get secret "$2" \
    >/dev/null 2>&1
}

preflight_destination() {
  local namespace=$1
  local secret=$2
  local index current
  secret_exists "$namespace" "$secret" || return 0
  for index in "${!destination_keys[@]}"; do
    current=$(read_data "$namespace" "$secret" "${destination_keys[$index]}")
    if [[ -n $current && $current != "${expected_values[$index]}" ]]; then
      printf 'Refusing to replace a non-test New API identity in %s/%s.\n' \
        "$namespace" "$secret" >&2
      exit 1
    fi
  done
}

for destination in "${destinations[@]}"; do
  preflight_destination "${destination%%:*}" "${destination#*:}"
done

install_destination() {
  local namespace=$1
  local secret=$2
  local patch
  secret_exists "$namespace" "$secret" || return 0
  patch="{\"data\":{\"new-api-exchange-ca.pem\":\"$ca\",\"new-api-exchange-client-cert.pem\":\"$certificate\",\"new-api-exchange-client-key.pem\":\"$key\",\"new-api-exchange-runtime-session-id\":\"$runtime_session_id_encoded\"}}"
  printf '%s' "$patch" | \
    $kubectl_bin --context "$context" -n "$namespace" patch secret "$secret" \
      --type=merge --patch-file=/dev/stdin >/dev/null
}

remove_destination() {
  local namespace=$1
  local secret=$2
  local index current patch='[' separator=''
  secret_exists "$namespace" "$secret" || return 0
  for index in "${!destination_keys[@]}"; do
    current=$(read_data "$namespace" "$secret" "${destination_keys[$index]}")
    if [[ -n $current ]]; then
      patch+="${separator}{\"op\":\"remove\",\"path\":\"/data/${destination_keys[$index]}\"}"
      separator=,
    fi
  done
  patch+=']'
  if [[ $patch != '[]' ]]; then
    printf '%s' "$patch" | \
      $kubectl_bin --context "$context" -n "$namespace" patch secret "$secret" \
        --type=json --patch-file=/dev/stdin >/dev/null
  fi
}

scrub_apply_annotation() {
  local namespace=$1
  local secret=$2
  secret_exists "$namespace" "$secret" || return 0
  printf '%s' \
    '{"metadata":{"annotations":{"kubectl.kubernetes.io/last-applied-configuration":null}}}' | \
    $kubectl_bin --context "$context" -n "$namespace" patch secret "$secret" \
      --type=merge --patch-file=/dev/stdin >/dev/null
}

for destination in "${destinations[@]}"; do
  namespace=${destination%%:*}
  secret=${destination#*:}
  if [[ $action == install ]]; then
    install_destination "$namespace" "$secret"
  else
    remove_destination "$namespace" "$secret"
  fi
  scrub_apply_annotation "$namespace" "$secret"
done

printf 'Contract-test New API identity %s completed without printing certificate material.\n' \
  "$action"
