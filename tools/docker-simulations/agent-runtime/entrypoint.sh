#!/bin/sh
set -eu

mkdir -p "${CODEX_HOME:-/tmp/codex}"
exec codex "$@"
