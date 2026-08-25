#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=versions.env
. "$script_dir/versions.env"

usage() {
  cat <<'EOF'
Usage: preflight.sh --context <kubectl-context> [--profile production|development-emulation]

production requires at least one Ready, schedulable node labeled:
  tutti.singularity-x.ai/vm-node=enabled
  tutti.singularity-x.ai/hardware-virtualization=verified

development-emulation additionally requires:
  TUTTI_KUBEVIRT_DEVELOPMENT_EMULATION=I_UNDERSTAND_THIS_IS_NOT_PRODUCTION
EOF
}

context=""
profile=production
while (($# > 0)); do
  case "$1" in
    --context)
      (($# >= 2)) || { usage >&2; exit 2; }
      context=$2
      shift 2
      ;;
    --profile)
      (($# >= 2)) || { usage >&2; exit 2; }
      profile=$2
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown KubeVirt preflight argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! $context =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$ ]]; then
  printf 'A bounded explicit kubectl context is required.\n' >&2
  exit 2
fi
if [[ $profile != production && $profile != development-emulation ]]; then
  printf 'KubeVirt profile must be production or development-emulation.\n' >&2
  exit 2
fi

kubectl_bin=${KUBECTL:-kubectl}
node_bin=${NODE:-node}
command -v "$kubectl_bin" >/dev/null 2>&1 || {
  printf 'kubectl is required.\n' >&2
  exit 2
}
command -v "$node_bin" >/dev/null 2>&1 || {
  printf 'Node.js is required for bounded Kubernetes JSON validation.\n' >&2
  exit 2
}

known_context=$($kubectl_bin config get-contexts "$context" -o name 2>/dev/null || true)
if [[ $known_context != "$context" ]]; then
  printf 'The requested kubectl context does not exist.\n' >&2
  exit 1
fi

version_json=$($kubectl_bin --context "$context" version -o json)
server_version=$(printf '%s' "$version_json" | "$node_bin" -e '
let data=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => data += chunk);
process.stdin.on("end", () => {
  const input = JSON.parse(data);
  const version = input.serverVersion?.gitVersion;
  const match = /^v1\.(\d+)\./u.exec(version ?? "");
  if (!match) process.exit(2);
  process.stdout.write(`${version}\t${match[1]}`);
});
')
server_git_version=${server_version%%$'\t'*}
server_minor=${server_version##*$'\t'}
if ((server_minor < 33 || server_minor > 35)); then
  printf 'Kubernetes %s is outside KubeVirt %s supported minors 1.33-1.35.\n' \
    "$server_git_version" "$KUBEVIRT_VERSION" >&2
  exit 1
fi

nodes_json=$($kubectl_bin --context "$context" get nodes -o json)
node_evidence=$(printf '%s' "$nodes_json" | "$node_bin" -e '
const profile = process.argv[1];
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => data += chunk);
process.stdin.on("end", () => {
  const input = JSON.parse(data);
  if (!Array.isArray(input.items) || input.items.length === 0) process.exit(2);
  const ready = input.items.filter(node =>
    node.spec?.unschedulable !== true &&
    node.status?.conditions?.some(condition => condition.type === "Ready" && condition.status === "True")
  );
  if (ready.length === 0) process.exit(3);
  const supported = ready.filter(node => ["amd64", "arm64"].includes(node.status?.nodeInfo?.architecture));
  if (supported.length === 0) process.exit(4);
  const production = supported.filter(node =>
    node.metadata?.labels?.["tutti.singularity-x.ai/vm-node"] === "enabled" &&
    node.metadata?.labels?.["tutti.singularity-x.ai/hardware-virtualization"] === "verified"
  );
  if (profile === "production" && production.length === 0) process.exit(5);
  const architectures = [...new Set(supported.map(node => node.status.nodeInfo.architecture))].sort();
  process.stdout.write(JSON.stringify({
    architectures,
    productionNodes: production.length,
    readyNodes: ready.length,
    supportedNodes: supported.length
  }));
});
' "$profile") || {
  status=$?
  case $status in
    3) printf 'No Ready and schedulable Kubernetes node is available.\n' >&2 ;;
    4) printf 'No Ready amd64 or arm64 node is available.\n' >&2 ;;
    5) printf 'Production requires a Ready node with verified VM and hardware-virtualization labels.\n' >&2 ;;
    *) printf 'Kubernetes node inventory is invalid.\n' >&2 ;;
  esac
  exit 1
}

if [[ $profile == development-emulation ]]; then
  if [[ ${TUTTI_KUBEVIRT_DEVELOPMENT_EMULATION:-} != I_UNDERSTAND_THIS_IS_NOT_PRODUCTION ]]; then
    printf 'Development emulation requires the exact non-production acknowledgement.\n' >&2
    exit 1
  fi
  emulation=true
else
  emulation=false
fi

printf '{"context":"%s","emulation":%s,"kubeVirtVersion":"%s","kubernetesVersion":"%s","nodes":%s,"profile":"%s","status":"ok"}\n' \
  "$context" "$emulation" "$KUBEVIRT_VERSION" "$server_git_version" "$node_evidence" "$profile"
