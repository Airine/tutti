#!/usr/bin/env bash
set -Eeuo pipefail

archive=/state/runtime-cache/runtime-images-arm64.tar
expected=$(tr -d '\r\n' </etc/tutti/runtime-images.sha256)
[[ $expected =~ ^[a-f0-9]{64}$ ]]
printf '%s  %s\n' "$expected" "$archive" | sha256sum -c - >/dev/null

marker="/workspace/.tutti/runtime-images-${expected}.loaded"
if [[ -f $marker ]] && \
  docker image inspect tutti-sim-agent-runtime:orb-v1 >/dev/null 2>&1 && \
  docker image inspect alpine:3.22.1 >/dev/null 2>&1 && \
  docker image inspect docker:29-dind >/dev/null 2>&1
then
  exit 0
fi

printf 'TUTTI_RUNTIME_IMAGES loading archive\n'
docker load --input "$archive"
docker image inspect tutti-sim-agent-runtime:orb-v1 >/dev/null
docker image inspect alpine:3.22.1 >/dev/null
docker image inspect docker:29-dind >/dev/null
install -m 0600 /dev/null "$marker"
printf 'TUTTI_RUNTIME_IMAGES ready\n'
