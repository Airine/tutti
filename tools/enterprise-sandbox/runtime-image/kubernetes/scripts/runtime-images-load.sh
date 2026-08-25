#!/usr/bin/env bash
set -Eeuo pipefail

archive=/state/runtime-cache/runtime-images-arm64.tar
expected=$(tr -d '\r\n' </etc/tutti/runtime-images.sha256)
[[ $expected =~ ^[a-f0-9]{64}$ ]]
printf '%s  %s\n' "$expected" "$archive" | sha256sum -c - >/dev/null

marker="/workspace/.tutti/runtime-images-${expected}.loaded"
if [[ -f $marker ]] && \
  docker image inspect tutti-sim-agent-runtime:orb-v1 >/dev/null 2>&1 && \
  docker image inspect alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1 >/dev/null 2>&1 && \
  docker image inspect docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 >/dev/null 2>&1
then
  exit 0
fi

docker load --input "$archive" >/dev/null
docker image inspect tutti-sim-agent-runtime:orb-v1 >/dev/null
docker image inspect alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1 >/dev/null
docker image inspect docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 >/dev/null
install -m 0600 /dev/null "$marker"
