#!/bin/sh
set -eu

mkdir -p "${CODEX_HOME:-/tmp/codex}"
case "${TUTTI_HARNESS:-codex}" in
  codex) exec codex "$@" ;;
  claude-code) exec claude-agent-acp "$@" ;;
  pi)
    pi_agent_dir="${PI_CODING_AGENT_DIR:-/tmp/pi-agent}"
    mkdir -p "$pi_agent_dir"
    node /opt/tutti-agent-runtime/generate-pi-model-config.mjs \
      "$pi_agent_dir/models.json"
    exec pi-acp "$@"
    ;;
  *) echo "unsupported enterprise harness: ${TUTTI_HARNESS}" >&2; exit 64 ;;
esac
