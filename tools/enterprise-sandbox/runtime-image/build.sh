#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repository_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)
docker_bin=${DOCKER:-docker}
node_bin=${NODE:-node}
image=tutti-assignment-runtime-artifacts:arm64-dev-v1
agent_image=tutti-sim-agent-runtime:orb-v1
execution_image=alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1
terminal_image=docker:29-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659
execution_local_image=alpine:3.22.1
terminal_local_image=docker:29-dind

"$node_bin" "$script_dir/verify-contract.mjs"

docker_command=$(command -v "$docker_bin" 2>/dev/null || true)
if [[ -z $docker_command ]]; then
  printf 'Docker CLI is required for the runtime bundle build.\n' >&2
  exit 2
fi
docker_bin=$docker_command
PATH="$(dirname -- "$docker_command"):$PATH"
export PATH

server_architecture=$($docker_bin info --format '{{.Architecture}}')
if [[ $server_architecture != aarch64 && $server_architecture != arm64 ]]; then
  printf 'The development runtime bundle requires an Arm64 Docker builder.\n' >&2
  exit 1
fi

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-runtime-bundle.XXXXXX")
container_id=""
cleanup() {
  if [[ -n $container_id ]]; then
    $docker_bin rm -f "$container_id" >/dev/null 2>&1 || true
  fi
  rm -rf "$temporary_directory"
}
trap cleanup EXIT HUP INT TERM

$docker_bin build \
  --platform linux/arm64 \
  --tag "$agent_image" \
  "$repository_root/tools/docker-simulations/agent-runtime"
$docker_bin pull --platform linux/arm64 "$execution_image" >/dev/null
$docker_bin pull --platform linux/arm64 "$terminal_image" >/dev/null
$docker_bin image tag "$execution_image" "$execution_local_image"
$docker_bin image tag "$terminal_image" "$terminal_local_image"
$docker_bin save \
  --output "$temporary_directory/runtime-images-arm64.tar" \
  "$agent_image" "$execution_local_image" "$terminal_local_image"

$docker_bin build \
  --platform linux/arm64 \
  --build-context "runtime-images=$temporary_directory" \
  --file "$script_dir/Dockerfile" \
  --tag "$image" \
  "$repository_root"

container_id=$($docker_bin create "$image")
$docker_bin cp "$container_id:/srv/SHA256SUMS" \
  "$temporary_directory/SHA256SUMS"
bundle_sha=$(awk '$2 == "assignment-runtime-arm64.tar.gz" { print $1 }' \
  "$temporary_directory/SHA256SUMS")
runtime_images_sha=$(awk '$2 == "runtime-images-arm64.tar" { print $1 }' \
  "$temporary_directory/SHA256SUMS")
if [[ ! $bundle_sha =~ ^[a-f0-9]{64}$ || \
      ! $runtime_images_sha =~ ^[a-f0-9]{64}$ ]]; then
  printf 'The built runtime artifact digest record is invalid.\n' >&2
  exit 1
fi

printf '{"architecture":"arm64","artifactImage":"%s","bundle":"assignment-runtime-arm64.tar.gz","bundleSha256":"%s","runtimeImages":"runtime-images-arm64.tar","runtimeImagesSha256":"%s","status":"built"}\n' \
  "$image" "$bundle_sha" "$runtime_images_sha"
