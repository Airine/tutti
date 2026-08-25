#!/bin/sh
set -eu

namespace=${NAMESPACE:-tutti-sandbox-v1}
job_name=tutti-sandbox-new-api-token-exchange-contract-smoke
script_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
kubectl_bin=${KUBECTL:-kubectl}

if [ "$("$kubectl_bin" config current-context)" != "orbstack" ]; then
  printf '%s\n' 'refusing to smoke-test outside the orbstack context' >&2
  exit 1
fi

"$kubectl_bin" --namespace "$namespace" delete job "$job_name" --ignore-not-found --wait=true
"$kubectl_bin" apply --filename "$script_directory/contract-smoke.yaml"
if ! "$kubectl_bin" --namespace "$namespace" wait --for=condition=complete "job/$job_name" --timeout=3m; then
  "$kubectl_bin" --namespace "$namespace" logs "job/$job_name" --tail=100 >&2 || true
  exit 1
fi
"$kubectl_bin" --namespace "$namespace" logs "job/$job_name" --tail=20
