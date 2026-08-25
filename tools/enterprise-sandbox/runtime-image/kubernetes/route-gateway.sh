#!/usr/bin/env bash
set -Eeuo pipefail

context=""
target=""
while (($# > 0)); do
  case "$1" in
    --context)
      (($# >= 2)) || exit 2
      context=$2
      shift 2
      ;;
    --target)
      (($# >= 2)) || exit 2
      target=$2
      shift 2
      ;;
    *)
      printf 'Unknown Gateway route option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

if [[ ! $context =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$ || \
      ! $target =~ ^(assignment-vm|reference)$ ]]; then
  printf 'Usage: route-gateway.sh --context <context> --target assignment-vm|reference\n' >&2
  exit 2
fi

kubectl_bin=${KUBECTL:-kubectl}
namespace=tutti-sandbox-v1
case "$target" in
  assignment-vm)
    runtime_url=http://assignment-runtime.tutti-assignment-local-demo-runtime.svc.cluster.local
    tuttid_url=${runtime_url}:4545
    runner_url=${runtime_url}:8082
    ;;
  reference)
    tuttid_url=http://tuttid-full:4545
    runner_url=http://runnerd:8082
    ;;
esac

$kubectl_bin --context "$context" -n "$namespace" set env deployment/gateway \
  TUTTID_URL="$tuttid_url" \
  RUNNERD_URL="$runner_url" \
  TERMINAL_RUNNER_URL="$runner_url" \
  PREVIEW_RUNNER_URL="$runner_url" >/dev/null
$kubectl_bin --context "$context" -n "$namespace" rollout status \
  deployment/gateway --timeout=5m
printf '{"context":"%s","gatewayTarget":"%s","runnerUrl":"%s","status":"routed","tuttidUrl":"%s"}\n' \
  "$context" "$target" "$runner_url" "$tuttid_url"
