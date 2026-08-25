#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=versions.env
. "$script_dir/versions.env"

usage() {
  cat <<'EOF'
Usage: install.sh --context <kubectl-context> [--profile production|development-emulation]

The release operator and CR assets are pinned by SHA-256. Software emulation is
accepted only by the development-emulation preflight and is never production
evidence.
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
      printf 'Unknown KubeVirt install argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

"$script_dir/preflight.sh" --context "$context" --profile "$profile"

kubectl_bin=${KUBECTL:-kubectl}
curl_bin=${CURL:-curl}
command -v "$curl_bin" >/dev/null 2>&1 || {
  printf 'curl is required.\n' >&2
  exit 2
}

installed_version=$($kubectl_bin --context "$context" -n kubevirt get \
  kubevirt/kubevirt -o jsonpath='{.status.observedKubeVirtVersion}' \
  2>/dev/null || true)
reuse_existing_release=false
if [[ $installed_version == "$KUBEVIRT_VERSION" ]]; then
  reuse_existing_release=true
fi

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-kubevirt-install.XXXXXX")
trap 'rm -rf "$temporary_directory"' EXIT HUP INT TERM
operator_manifest="$temporary_directory/kubevirt-operator.yaml"
release_cr="$temporary_directory/kubevirt-cr.yaml"
configured_cr="$temporary_directory/kubevirt-configured-cr.yaml"
release_base="https://github.com/kubevirt/kubevirt/releases/download/$KUBEVIRT_VERSION"

download_and_verify() {
  local url=$1
  local destination=$2
  local expected=$3
  "$curl_bin" --fail --location --http1.1 --silent --show-error \
    --connect-timeout 15 --max-time 300 --retry 3 --retry-all-errors \
    --output "$destination" "$url"
  local actual
  actual=$(shasum -a 256 "$destination" | awk '{print $1}')
  if [[ $actual != "$expected" ]]; then
    printf 'KubeVirt release asset digest mismatch.\n' >&2
    exit 1
  fi
}

if [[ $reuse_existing_release != true ]]; then
  download_and_verify "$release_base/kubevirt-operator.yaml" \
    "$operator_manifest" "$KUBEVIRT_OPERATOR_SHA256"
  download_and_verify "$release_base/kubevirt-cr.yaml" \
    "$release_cr" "$KUBEVIRT_CR_SHA256"
fi

if [[ $profile == development-emulation ]]; then
  cat >"$configured_cr" <<EOF
apiVersion: kubevirt.io/v1
kind: KubeVirt
metadata:
  name: kubevirt
  namespace: kubevirt
spec:
  configuration:
    developerConfiguration:
      featureGates:
        - Sidecar
      useEmulation: true
EOF
elif [[ $reuse_existing_release == true ]]; then
  cat >"$configured_cr" <<EOF
apiVersion: kubevirt.io/v1
kind: KubeVirt
metadata:
  name: kubevirt
  namespace: kubevirt
spec: {}
EOF
else
  cp "$release_cr" "$configured_cr"
fi

if [[ $reuse_existing_release != true ]]; then
  $kubectl_bin --context "$context" apply -f "$operator_manifest"
  $kubectl_bin --context "$context" wait \
    --for=condition=Established crd/kubevirts.kubevirt.io --timeout=300s
fi
$kubectl_bin --context "$context" apply -f "$configured_cr"
desired_generation=$($kubectl_bin --context "$context" -n kubevirt get \
  kubevirt/kubevirt -o jsonpath='{.metadata.generation}')
reconciled=false
for _ in $(seq 1 180); do
  observed_generation=$($kubectl_bin --context "$context" -n kubevirt get \
    kubevirt/kubevirt -o jsonpath='{.status.observedGeneration}')
  available=$($kubectl_bin --context "$context" -n kubevirt get \
    kubevirt/kubevirt \
    -o jsonpath='{.status.conditions[?(@.type=="Available")].status}')
  if [[ $observed_generation == "$desired_generation" && $available == True ]]; then
    reconciled=true
    break
  fi
  sleep 5
done
if [[ $reconciled != true ]]; then
  printf 'KubeVirt did not reconcile the requested configuration.\n' >&2
  exit 1
fi

observed_emulation=$($kubectl_bin --context "$context" -n kubevirt get \
  kubevirt/kubevirt -o jsonpath='{.spec.configuration.developerConfiguration.useEmulation}')
observed_feature_gates=$($kubectl_bin --context "$context" -n kubevirt get \
  kubevirt/kubevirt \
  -o go-template='{{range .spec.configuration.developerConfiguration.featureGates}}{{println .}}{{end}}')
sidecar_enabled=false
while IFS= read -r feature_gate; do
  if [[ $feature_gate == Sidecar ]]; then
    sidecar_enabled=true
  fi
done <<<"$observed_feature_gates"
if [[ $profile == development-emulation && $observed_emulation != true ]]; then
  printf 'KubeVirt did not retain the required development emulation setting.\n' >&2
  exit 1
fi
if [[ $profile == development-emulation && $sidecar_enabled != true ]]; then
  printf 'KubeVirt did not retain the Arm64 emulation compatibility hook gate.\n' >&2
  exit 1
fi
if [[ $profile == production && $observed_emulation == true ]]; then
  printf 'Production KubeVirt unexpectedly enables software emulation.\n' >&2
  exit 1
fi
if [[ $profile == production && $sidecar_enabled == true ]]; then
  printf 'Production KubeVirt unexpectedly enables the development CPU hook gate.\n' >&2
  exit 1
fi

printf '{"context":"%s","cpuCompatibilityHook":%s,"emulation":%s,"kubeVirtVersion":"%s","profile":"%s","releaseReused":%s,"status":"installed"}\n' \
  "$context" "$sidecar_enabled" \
  "$([[ $observed_emulation == true ]] && printf true || printf false)" \
  "$KUBEVIRT_VERSION" "$profile" "$reuse_existing_release"
