#!/usr/bin/env bash
set -Eeuo pipefail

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
/opt/tutti/bin/tuttid-bootstrap
