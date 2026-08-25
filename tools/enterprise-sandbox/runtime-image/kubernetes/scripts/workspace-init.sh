#!/usr/bin/env bash
set -Eeuo pipefail

report_failure() {
  local exit_code=$?
  printf 'TUTTI_WORKSPACE_INIT failed line=%s exit=%s\n' \
    "${BASH_LINENO[0]}" "$exit_code" >&2
  exit "$exit_code"
}
trap report_failure ERR

printf 'TUTTI_WORKSPACE_INIT starting\n'
if [[ ! -f /workspace/README.md ]]; then
  printf '# Tutti Enterprise Sandbox\n\nThis workspace is served from the Assignment VM.\n' \
    >/workspace/README.md
fi
if [[ ! -d /workspace/.git ]]; then
  git -C /workspace init --initial-branch=main >/dev/null
  git -C /workspace config user.name 'Tutti Sandbox'
  git -C /workspace config user.email 'sandbox@example.invalid'
  git -C /workspace add -- README.md
  git -C /workspace commit -m 'Initialize assignment workspace' >/dev/null
fi
printf 'TUTTI_WORKSPACE_INIT git-ready\n'
/opt/tutti/bin/tuttid-bootstrap
printf 'TUTTI_WORKSPACE_INIT ready\n'
