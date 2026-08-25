#!/bin/sh
set -eu

namespace="${TUTTI_SANDBOX_NAMESPACE:-tutti-sandbox-v1}"
expected_context="${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}"
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
simulation_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
repository_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)

current_context=$(kubectl config current-context)
if [ "$current_context" != "$expected_context" ]; then
  printf 'refusing to deploy to Kubernetes context %s; expected %s\n' \
    "$current_context" "$expected_context" >&2
  exit 1
fi

node_name=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
if [ -z "$node_name" ]; then
  printf 'refusing to deploy: Kubernetes context %s has no nodes\n' \
    "$current_context" >&2
  exit 1
fi

"$script_dir/check-node-schedulability.sh" "$node_name"

architecture=$(kubectl get node "$node_name" -o jsonpath='{.status.nodeInfo.architecture}')
if [ "$architecture" != "arm64" ]; then
  printf 'refusing unverified node architecture %s; expected arm64\n' "$architecture" >&2
  exit 1
fi

for service in \
  oidc runnerd preview-fixture tuttid-fixture control-plane llm-proxy \
  gitlab-broker hsm gateway
do
  printf 'building %s\n' "$service"
  if [ "$service" = "llm-proxy" ]; then
    docker build --file "$simulation_dir/$service/Dockerfile" \
      --tag "tutti-sim-$service:orb-v1" "$repository_root"
  else
    docker build --tag "tutti-sim-$service:orb-v1" "$simulation_dir/$service"
  fi
done

printf 'building agent runtime\n'
docker build --tag tutti-sim-agent-runtime:orb-v1 "$simulation_dir/agent-runtime"

kubectl apply -f "$script_dir/namespace.yaml"

random_hex() {
  openssl rand -hex 32
}

if ! kubectl --namespace "$namespace" get secret tutti-sandbox-runtime >/dev/null 2>&1; then
  kubectl --namespace "$namespace" create secret generic tutti-sandbox-runtime \
    --from-literal=control-plane-token="$(random_hex)" \
    --from-literal=gateway-admin-bearer=fixture-admin-token \
    --from-literal=gateway-user-bearer=fixture \
    --from-literal=gitlab-broker-token=fixture-gitlab-broker-token \
    --from-literal=juicefs-gateway-password="$(random_hex)" \
    --from-literal=juicefs-gateway-user=tutti-sim-gateway-user \
    --from-literal=llm-token-secret="$(random_hex)" \
    --from-literal=llm-token-exchange-token="$(random_hex)" \
    --from-literal=minio-access-key=tutti-sim-access-key \
    --from-literal=minio-secret-key="$(random_hex)" \
    --from-literal=runner-token=fixture-runner-token \
    --from-literal=session-cookie-secret="$(random_hex)" \
    --from-literal=tuttid-token=fixture-tuttid-token
fi
if [ -z "$(kubectl --namespace "$namespace" get secret tutti-sandbox-runtime -o jsonpath='{.data.session-cookie-secret}')" ]; then
  session_cookie_secret=$(random_hex)
  encoded_secret=$(printf '%s' "$session_cookie_secret" | base64 | tr -d '\n')
  kubectl --namespace "$namespace" patch secret tutti-sandbox-runtime \
    --type merge \
    --patch "{\"data\":{\"session-cookie-secret\":\"$encoded_secret\"}}" >/dev/null
fi

kubectl apply -k "$script_dir"
kubectl --namespace "$namespace" delete networkpolicy \
  allow-docker-engine-registry-egress --ignore-not-found

kubectl --namespace "$namespace" rollout status \
  deployment/docker-engine --timeout=5m
execution_image="alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1"
offline_execution_image="${TUTTI_SANDBOX_OFFLINE_EXECUTION_IMAGE:-}"
if [ -n "$offline_execution_image" ]; then
  if [ "$offline_execution_image" != "alpine:3.22.1" ]; then
    printf 'refusing unverified offline execution image %s\n' \
      "$offline_execution_image" >&2
    exit 1
  fi
  docker image inspect "$offline_execution_image" >/dev/null
  docker save "$offline_execution_image" | \
    kubectl --namespace "$namespace" exec -i deployment/docker-engine -- \
      docker load >/dev/null
  kubectl --namespace "$namespace" set env deployment/runnerd \
    TUTTI_EXECUTION_IMAGE="$offline_execution_image" \
    TUTTI_REFERENCE_LOCAL_IMAGE=1 >/dev/null
  printf 'using the explicitly requested local-only execution image %s\n' \
    "$offline_execution_image"
else
  kubectl --namespace "$namespace" set env deployment/runnerd \
    TUTTI_EXECUTION_IMAGE- TUTTI_REFERENCE_LOCAL_IMAGE- >/dev/null
  kubectl --namespace "$namespace" exec deployment/docker-engine -- \
    docker pull "$execution_image" >/dev/null
fi
docker save tutti-sim-agent-runtime:orb-v1 | \
  kubectl --namespace "$namespace" exec -i deployment/docker-engine -- docker load >/dev/null

kubectl --namespace "$namespace" rollout restart \
  deployment/oidc deployment/runnerd deployment/preview-fixture \
  deployment/tuttid-fixture \
  deployment/control-plane deployment/llm-proxy deployment/gitlab-broker \
  deployment/hsm deployment/gateway >/dev/null

for deployment in \
  redis minio runnerd preview-fixture tuttid-fixture control-plane llm-proxy \
  gitlab-broker hsm oidc juicefs-gateway gateway
do
  kubectl --namespace "$namespace" rollout status \
    "deployment/$deployment" --timeout=5m
done

printf '\nTutti Sandbox V1 reference deployment is ready in namespace %s.\n' \
  "$namespace"
printf 'Run %s/smoke.sh to verify the complete fixture flow.\n' "$script_dir"
