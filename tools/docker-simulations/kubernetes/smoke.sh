#!/bin/sh
set -eu

namespace="${TUTTI_SANDBOX_NAMESPACE:-tutti-sandbox-v1}"
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
simulation_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
pids=""

if [ "${TUTTI_SANDBOX_RESET_FIXTURE_STATE:-0}" = "1" ]; then
  "$script_dir/reset-fixture-state.sh"
fi

cleanup() {
  for pid in $pids; do
    kill "$pid" >/dev/null 2>&1 || true
    wait "$pid" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT INT TERM

forward() {
  service=$1
  mapping=$2
  kubectl --namespace "$namespace" port-forward \
    "service/$service" "$mapping" >/dev/null 2>&1 &
  pids="$pids $!"
}

forward gateway 8080:8080
forward oidc 8081:8081
forward runnerd 8082:8082
forward gitlab-broker 8083:8083
forward hsm 8084:8084
forward llm-proxy 8085:8085
forward juicefs-gateway 9002:9002
forward docker-engine 2375:2375

sleep 1
for pid in $pids; do
  if ! kill -0 "$pid" >/dev/null 2>&1; then
    printf 'a Kubernetes port-forward failed; stop local services using the fixture ports\n' >&2
    exit 1
  fi
done

attempt=0
until curl --noproxy '*' -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    printf 'port-forwarded Gateway did not become ready\n' >&2
    exit 1
  fi
  sleep 1
done

attempt=0
until DOCKER_HOST=tcp://127.0.0.1:2375 docker info >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    printf 'port-forwarded Docker engine did not become ready\n' >&2
    exit 1
  fi
  sleep 1
done

offline_execution_image="${TUTTI_SANDBOX_OFFLINE_EXECUTION_IMAGE:-}"
if [ -n "$offline_execution_image" ]; then
  if [ "$offline_execution_image" != "alpine:3.22.1" ]; then
    printf 'refusing unverified offline execution image %s\n' \
      "$offline_execution_image" >&2
    exit 1
  fi
  DOCKER_HOST=tcp://127.0.0.1:2375 \
    TUTTI_REFERENCE_LOCAL_IMAGE=1 \
    TUTTI_SIM_EXECUTION_IMAGE="$offline_execution_image" \
    node "$simulation_dir/scripts/smoke.mjs"
else
  DOCKER_HOST=tcp://127.0.0.1:2375 \
    node "$simulation_dir/scripts/smoke.mjs"
fi
