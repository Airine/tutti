#!/bin/sh
set -eu

namespace="${TUTTI_SANDBOX_NAMESPACE:-tutti-sandbox-v1}"
expected_context="${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}"
tls_certificate="sandbox-singularity-x-ai-tls"
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
simulation_dir=$(CDPATH= cd -- "$script_dir/../.." && pwd)
repository_root=$(CDPATH= cd -- "$simulation_dir/../.." && pwd)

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
"$script_dir/../check-node-schedulability.sh" "$node_name"
architecture=$(kubectl get node "$node_name" -o jsonpath='{.status.nodeInfo.architecture}')
if [ "$architecture" != "arm64" ]; then
  printf 'refusing unverified node architecture %s; expected arm64\n' \
    "$architecture" >&2
  exit 1
fi

docker build --tag tutti-sim-gateway:orb-v1 "$simulation_dir/gateway"
docker build --tag tutti-sim-oidc:orb-v1 "$simulation_dir/oidc"
docker build --tag tutti-sim-runnerd:orb-v6 "$simulation_dir/runnerd"
docker build --tag tutti-sim-preview-fixture:orb-v1 "$simulation_dir/preview-fixture"
docker build \
  --file "$simulation_dir/tuttid-full/Dockerfile" \
  --tag tutti-sim-tuttid-full:orb-v5 \
  "$repository_root"

if ! kubectl --namespace "$namespace" get secret tutti-sandbox-runtime >/dev/null 2>&1; then
  printf 'base sandbox secret is missing; run ../deploy.sh first\n' >&2
  exit 1
fi
if [ -z "$(kubectl --namespace "$namespace" get secret tutti-sandbox-runtime -o jsonpath='{.data.session-cookie-secret}')" ]; then
  session_cookie_secret=$(openssl rand -hex 32)
  encoded_secret=$(printf '%s' "$session_cookie_secret" | base64 | tr -d '\n')
  kubectl --namespace "$namespace" patch secret tutti-sandbox-runtime \
    --type merge \
    --patch "{\"data\":{\"session-cookie-secret\":\"$encoded_secret\"}}" >/dev/null
fi
"$script_dir/generate-runner-mtls.sh" "$namespace"

manifest=$(mktemp "${TMPDIR:-/tmp}/tutti-remote-client-manifest.XXXXXX")
cleanup() {
  rm -f "$manifest"
}
trap cleanup EXIT INT TERM

kubectl kustomize --load-restrictor LoadRestrictionsNone "$script_dir" >"$manifest"
node "$script_dir/verify-manifest.mjs" <"$manifest"
kubectl apply -f "$manifest"
kubectl --namespace "$namespace" wait \
  --for=condition=Ready "certificate/$tls_certificate" --timeout=5m >/dev/null
kubectl --namespace "$namespace" get secret "$tls_certificate" >/dev/null
kubectl --namespace "$namespace" rollout restart \
  deployment/docker-engine deployment/runnerd deployment/tuttid-full \
  deployment/oidc deployment/gateway deployment/preview-fixture >/dev/null
kubectl --namespace "$namespace" rollout status \
  deployment/docker-engine --timeout=10m
tar -C "$simulation_dir/agent-runtime" -cf - . |
  kubectl --namespace "$namespace" exec -i deployment/docker-engine -- \
    docker build --tag tutti-sim-agent-runtime:orb-v2 -
terminal_image="docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659"
kubectl --namespace "$namespace" exec deployment/docker-engine -- \
  docker pull "$terminal_image" >/dev/null
for deployment in runnerd tuttid-full oidc gateway preview-fixture; do
  kubectl --namespace "$namespace" rollout status \
    "deployment/$deployment" --timeout=10m
done

printf '\nRemote client functional data plane is available at:\n'
printf '  https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway/health\n'
printf '  https://sandbox.singularity-x.ai:9443/tutti-sandbox/oidc/.well-known/openid-configuration\n'
printf 'This overlay is functional evidence only; it is not runner/VM isolation.\n'
