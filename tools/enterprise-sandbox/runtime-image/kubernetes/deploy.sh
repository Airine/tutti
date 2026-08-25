#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
runtime_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
context=${TUTTI_SANDBOX_KUBE_CONTEXT:-orbstack}
source_namespace=${TUTTI_SANDBOX_SOURCE_NAMESPACE:-tutti-sandbox-v1}
namespace=tutti-assignment-local-demo-runtime
virtual_machine=assignment-local-demo-runtime
docker_bin=${DOCKER:-docker}
kubectl_bin=${KUBECTL:-kubectl}
node_bin=${NODE:-node}

if [[ ! $context =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$ ]]; then
  printf 'A bounded explicit kubectl context is required.\n' >&2
  exit 2
fi
if [[ $($kubectl_bin config current-context) != "$context" ]]; then
  printf 'Refusing to deploy outside Kubernetes context %s.\n' "$context" >&2
  exit 1
fi

"$node_bin" "$runtime_dir/verify-contract.mjs"
"$node_bin" "$script_dir/verify-manifest.mjs"

architecture=$($docker_bin info --format '{{.Architecture}}')
if [[ $architecture != arm64 && $architecture != aarch64 ]]; then
  printf 'Assignment runtime deployment requires the Arm64 Docker builder.\n' >&2
  exit 1
fi
if [[ ${TUTTI_SKIP_RUNTIME_BUILD:-0} != 1 ]]; then
  "$runtime_dir/build.sh"
fi
$docker_bin image inspect tutti-assignment-runtime-artifacts:arm64-dev-v1 \
  >/dev/null

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-runtime-deploy.XXXXXX")
artifact_container=""
cleanup() {
  if [[ -n $artifact_container ]]; then
    $docker_bin rm -f "$artifact_container" >/dev/null 2>&1 || true
  fi
  rm -rf "$temporary_directory"
}
trap cleanup EXIT HUP INT TERM

artifact_container=$($docker_bin create tutti-assignment-runtime-artifacts:arm64-dev-v1)
$docker_bin cp "$artifact_container:/srv/SHA256SUMS" \
  "$temporary_directory/SHA256SUMS"
bundle_sha=$(awk '$2 == "assignment-runtime-arm64.tar.gz" { print $1 }' \
  "$temporary_directory/SHA256SUMS")
runtime_images_sha=$(awk '$2 == "runtime-images-arm64.tar" { print $1 }' \
  "$temporary_directory/SHA256SUMS")
if [[ ! $bundle_sha =~ ^[a-f0-9]{64}$ || \
      ! $runtime_images_sha =~ ^[a-f0-9]{64}$ ]]; then
  printf 'Runtime artifact digest records are invalid.\n' >&2
  exit 1
fi

$kubectl_bin --context "$context" kustomize "$script_dir" \
  >"$temporary_directory/runtime.yaml"
apply_output="$temporary_directory/apply-output.log"
if ! $kubectl_bin --context "$context" apply \
  -f "$temporary_directory/runtime.yaml" >"$apply_output" 2>&1; then
  if ! grep -q 'serviceaccounts "default" already exists' "$apply_output"; then
    cat "$apply_output" >&2
    exit 1
  fi
  for attempt in $(seq 1 60); do
    if $kubectl_bin --context "$context" -n "$namespace" get \
      serviceaccount default >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  $kubectl_bin --context "$context" apply \
    -f "$temporary_directory/runtime.yaml" >"$apply_output" 2>&1
fi
cat "$apply_output"

for attempt in $(seq 1 60); do
  if $kubectl_bin --context "$context" -n "$namespace" get \
    serviceaccount default >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
$kubectl_bin --context "$context" -n "$namespace" get serviceaccount default \
  >/dev/null

$kubectl_bin --context "$context" -n "$source_namespace" get secret \
  tutti-sandbox-runtime -o json | \
  "$node_bin" "$script_dir/copy-runtime-secret.mjs" runtime \
    "$bundle_sha" "$runtime_images_sha" | \
  $kubectl_bin --context "$context" apply -f - >/dev/null
$kubectl_bin --context "$context" -n "$source_namespace" get secret \
  tutti-runner-mtls -o json | \
  "$node_bin" "$script_dir/copy-runtime-secret.mjs" mtls | \
  $kubectl_bin --context "$context" apply -f - >/dev/null

$kubectl_bin --context "$context" -n "$namespace" rollout restart \
  deployment/assignment-runtime-artifacts >/dev/null
$kubectl_bin --context "$context" -n "$namespace" rollout status \
  deployment/assignment-runtime-artifacts --timeout=5m

# The development artifact image uses an immutable build input but a fixed
# cluster-local tag. Restart its Deployment before restarting the VM so the
# artifact server and the Secret-projected digest cannot drift. A running VM
# must also be recreated: cloud-init runs once per ephemeral root disk and
# cannot recover from a previous bundle-integrity failure in place.
$kubectl_bin --context "$context" -n "$namespace" patch \
  virtualmachine "$virtual_machine" --type=merge \
  -p '{"spec":{"runStrategy":"Halted"}}' >/dev/null
if $kubectl_bin --context "$context" -n "$namespace" get \
  virtualmachineinstance/"$virtual_machine" >/dev/null 2>&1; then
  $kubectl_bin --context "$context" -n "$namespace" wait \
    --for=delete virtualmachineinstance/"$virtual_machine" --timeout=5m
fi

# The local-path StorageClass uses WaitForFirstConsumer. Start the fresh VM
# before waiting for the RWO claims so the VM pod can become the consumer that
# allows the claims to bind; waiting for the claims first leaves a new install
# halted and deadlocks deployment.
$kubectl_bin --context "$context" -n "$namespace" patch \
  virtualmachine "$virtual_machine" --type=merge \
  -p '{"spec":{"runStrategy":"Always"}}' >/dev/null
$kubectl_bin --context "$context" -n "$namespace" wait \
  pvc/assignment-state pvc/assignment-workspace \
  --for=jsonpath='{.status.phase}'=Bound --timeout=5m
$kubectl_bin --context "$context" -n "$namespace" wait \
  virtualmachineinstance/"$virtual_machine" \
  --for=jsonpath='{.status.phase}'=Running --timeout=15m
$kubectl_bin --context "$context" -n "$namespace" wait \
  virtualmachine/"$virtual_machine" --for=condition=Ready --timeout=10m

"$script_dir/smoke.sh" --context "$context" --timeout-seconds 1800
printf '{"assignmentId":"assignment-local-demo","bundleSha256":"%s","context":"%s","profile":"development-emulation","runtimeImagesSha256":"%s","status":"ready"}\n' \
  "$bundle_sha" "$context" "$runtime_images_sha"
