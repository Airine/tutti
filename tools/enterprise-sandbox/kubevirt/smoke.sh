#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
context=""
retain=false

usage() {
  cat <<'EOF'
Usage: smoke.sh --context <kubectl-context> [--retain]

Applies the development-emulation assignment manifest, starts the VM, proves a
real libvirt domain reached Running, then halts it. Without --retain, the
development namespace and its PVCs are deleted after the proof.
EOF
}

while (($# > 0)); do
  case "$1" in
    --context)
      (($# >= 2)) || { usage >&2; exit 2; }
      context=$2
      shift 2
      ;;
    --retain)
      retain=true
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown KubeVirt smoke argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! $context =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$ ]]; then
  printf 'A bounded explicit kubectl context is required.\n' >&2
  exit 2
fi

kubectl_bin=${KUBECTL:-kubectl}
node_bin=${NODE:-node}
namespace=tutti-assignment-local-demo-vm
virtual_machine=assignment-local-demo
manifest="$script_dir/assignment-development-smoke.yaml"
vm_started=false

halt_started_vm() {
  if (( ${BASH_SUBSHELL:-0} > 0 )); then
    return
  fi
  if [[ $vm_started != true ]]; then
    return
  fi
  vm_started=false
  $kubectl_bin --context "$context" -n "$namespace" patch \
    virtualmachine "$virtual_machine" --type=merge \
    -p '{"spec":{"runStrategy":"Halted"}}' >/dev/null 2>&1 || true
}

terminate_smoke() {
  halt_started_vm
  exit 130
}

trap halt_started_vm EXIT
trap terminate_smoke HUP INT TERM

"$node_bin" "$script_dir/verify-manifest.mjs"
$kubectl_bin --context "$context" -n kubevirt wait \
  kubevirt/kubevirt --for=condition=Available --timeout=60s
if ! $kubectl_bin --context "$context" get namespace "$namespace" \
  >/dev/null 2>&1; then
  $kubectl_bin --context "$context" create namespace "$namespace" \
    >/dev/null 2>&1 || \
    $kubectl_bin --context "$context" get namespace "$namespace" \
      >/dev/null
fi
for _ in $(seq 1 60); do
  if $kubectl_bin --context "$context" -n "$namespace" get \
    serviceaccount default >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if ! $kubectl_bin --context "$context" -n "$namespace" get \
  serviceaccount default >/dev/null 2>&1; then
  printf 'Kubernetes did not create the bounded default service account.\n' >&2
  exit 1
fi
$kubectl_bin --context "$context" apply -f "$manifest"
$kubectl_bin --context "$context" -n "$namespace" patch \
  virtualmachine "$virtual_machine" --type=merge \
  -p '{"spec":{"runStrategy":"Always"}}'
vm_started=true
$kubectl_bin --context "$context" -n "$namespace" wait \
  virtualmachineinstance/"$virtual_machine" --for=jsonpath='{.status.phase}'=Running \
  --timeout=600s
$kubectl_bin --context "$context" -n "$namespace" wait \
  virtualmachine/"$virtual_machine" --for=condition=Ready --timeout=300s

launcher_pods=$($kubectl_bin --context "$context" -n "$namespace" get pods \
  -l "kubevirt.io=virt-launcher,vm.kubevirt.io/name=$virtual_machine" \
  -o name | sed '/^[[:space:]]*$/d')
launcher_count=$(printf '%s\n' "$launcher_pods" | awk 'NF { count++ } END { print count + 0 }')
launcher_pod=${launcher_pods#pod/}
if [[ $launcher_count != 1 || ! $launcher_pod =~ ^virt-launcher-[a-z0-9-]+$ ]]; then
  printf 'KubeVirt did not create one bounded virt-launcher pod identity.\n' >&2
  exit 1
fi
domain_names=$($kubectl_bin --context "$context" -n "$namespace" exec \
  "$launcher_pod" -c compute -- virsh list --state-running --name \
  2>/dev/null | tr -d '\r' | sed '/^[[:space:]]*$/d')
domain_count=$(printf '%s\n' "$domain_names" | awk 'NF { count++ } END { print count + 0 }')
if [[ $domain_count != 1 || ! $domain_names =~ ^[A-Za-z0-9_.:-]{1,253}$ ]]; then
  printf 'KubeVirt did not expose exactly one bounded running libvirt domain.\n' >&2
  exit 1
fi
domain_state=$($kubectl_bin --context "$context" -n "$namespace" exec \
  "$launcher_pod" -c compute -- virsh domstate "$domain_names" \
  2>/dev/null | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
if [[ $domain_state != running ]]; then
  printf 'The KubeVirt libvirt domain did not reach running state.\n' >&2
  exit 1
fi

$kubectl_bin --context "$context" -n "$namespace" patch \
  virtualmachine "$virtual_machine" --type=merge \
  -p '{"spec":{"runStrategy":"Halted"}}'
vm_started=false
for _ in $(seq 1 120); do
  if ! $kubectl_bin --context "$context" -n "$namespace" get \
    virtualmachineinstance "$virtual_machine" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
if $kubectl_bin --context "$context" -n "$namespace" get \
  virtualmachineinstance "$virtual_machine" >/dev/null 2>&1; then
  printf 'The KubeVirt VM did not halt within the bounded deadline.\n' >&2
  exit 1
fi

printf '{"assignmentId":"%s","context":"%s","domainState":"running","profile":"development-emulation","status":"ok","vmHalted":true}\n' \
  "$virtual_machine" "$context"

if [[ $retain != true ]]; then
  $kubectl_bin --context "$context" delete namespace "$namespace" \
    --wait=true --timeout=300s
fi
