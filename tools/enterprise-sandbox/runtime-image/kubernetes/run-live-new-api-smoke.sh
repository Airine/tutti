#!/usr/bin/env bash
set -Eeuo pipefail

ssh_target=${TUTTI_SANDBOX_SSH_TARGET:-}
if [[ ! $ssh_target =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._:-]+$ ]]; then
  printf 'TUTTI_SANDBOX_SSH_TARGET must be an explicit user@host.\n' >&2
  exit 2
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
local_port=18085
remote_port=$((20000 + RANDOM % 20000))
namespace=tutti-assignment-local-demo-runtime
remote_kubectl=${TUTTI_REMOTE_KUBECTL:-/usr/local/bin/kubectl}
tunnel_pid=""

if [[ ! $remote_kubectl =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  printf 'Remote kubectl must be an explicit absolute path.\n' >&2
  exit 2
fi

launcher_pod=$(
  ssh "$ssh_target" \
    "$remote_kubectl --context orbstack -n $namespace get pod -l 'kubevirt.io=virt-launcher,app.kubernetes.io/component=assignment-vm,tutti.singularity-x.ai/assignment=assignment-local-demo' -o name"
)
launcher_pod=${launcher_pod//$'\r'/}
if [[ -z $launcher_pod || $launcher_pod == *$'\n'* || \
      ! $launcher_pod =~ ^pod/virt-launcher-assignment-local-demo-runtime-[a-z0-9]+$ ]]; then
  printf 'Expected exactly one assignment VM launcher Pod; got %q.\n' \
    "$launcher_pod" >&2
  exit 1
fi

cleanup() {
  if [[ -n $tunnel_pid ]]; then
    kill "$tunnel_pid" >/dev/null 2>&1 || true
    wait "$tunnel_pid" >/dev/null 2>&1 || true
  fi
  ssh -o ConnectTimeout=5 "$ssh_target" \
    "pkill -TERM -f '^$remote_kubectl --context orbstack -n $namespace port-forward --address 127[.]0[.]0[.]1 $launcher_pod $remote_port:8085$'" \
    >/dev/null 2>&1 || true
}
trap cleanup EXIT HUP INT TERM

ssh -o ExitOnForwardFailure=yes \
  -L "127.0.0.1:${local_port}:127.0.0.1:${remote_port}" \
  "$ssh_target" \
  "$remote_kubectl --context orbstack -n $namespace port-forward --address 127.0.0.1 $launcher_pod $remote_port:8085" \
  >/dev/null 2>&1 &
tunnel_pid=$!

for _ in $(seq 1 60); do
  if ! kill -0 "$tunnel_pid" >/dev/null 2>&1; then
    wait "$tunnel_pid"
  fi
  if node -e '
    const socket = require("node:net").connect(18085, "127.0.0.1");
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); process.exit(0); });
    socket.once("timeout", () => { socket.destroy(); process.exit(1); });
    socket.once("error", () => process.exit(1));
  ' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

node -e '
  const socket = require("node:net").connect(18085, "127.0.0.1");
  socket.setTimeout(1000);
  socket.once("connect", () => { socket.destroy(); process.exit(0); });
  socket.once("timeout", () => { socket.destroy(); process.exit(1); });
  socket.once("error", () => process.exit(1));
' >/dev/null 2>&1 || {
  printf 'Assignment VM LLM proxy port-forward did not become ready.\n' >&2
  exit 1
}

ssh "$ssh_target" \
  "$remote_kubectl --context orbstack -n tutti-sandbox-v1 get secret tutti-sandbox-runtime -o jsonpath='{.data.llm-token-exchange-token}'" | \
  node "$script_dir/live-new-api-smoke.mjs"
