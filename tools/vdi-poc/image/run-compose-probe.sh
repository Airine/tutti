#!/usr/bin/env bash
set -euo pipefail

probe_root=/opt/tutti-vdi/compose-probe
project_name=tutti-vdi-compose-probe

cleanup() {
  docker compose --project-name "$project_name" --file "$probe_root/compose.yml" \
    down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker info --format '{{json .SecurityOptions}}' | grep -q 'rootless'
docker compose --project-name "$project_name" --file "$probe_root/compose.yml" \
  up --build --detach --wait >/dev/null

response=$(curl -fsS --max-time 5 http://127.0.0.1:18080/health.txt)
test "$response" = "tutti-vdi-compose-probe-v1"

cleanup
trap - EXIT
printf '%s\n' "tutti-vdi-compose-probe-ok"
