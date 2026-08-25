#!/usr/bin/env bash
set -u

/usr/bin/desktop_ready

state_directory="$HOME/.local/state/tutti-vdi-poc"
mkdir -p "$state_directory"

if command -v fcitx5 >/dev/null 2>&1; then
  fcitx5 --replace -d >"$state_directory/fcitx5.log" 2>&1 || true
fi

(
  docker_ready=false
  for _ in $(seq 1 120); do
    if docker info >/dev/null 2>&1; then
      docker_ready=true
      break
    fi
    sleep 1
  done
  if [[ "$docker_ready" != "true" ]]; then
    printf '%s\n' "rootless Docker did not become ready" >"$state_directory/docker.failed"
  fi

  /opt/tutti/app/AppRun >"$state_directory/desktop.log" 2>&1 &
  printf '%s\n' "$!" >"$state_directory/desktop.pid"
) &
