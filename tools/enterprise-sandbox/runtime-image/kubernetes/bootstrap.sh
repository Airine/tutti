#!/usr/bin/env bash
set -Eeuo pipefail

readonly assignment_id=assignment-local-demo
readonly artifact_origin=http://assignment-runtime-artifacts:8088
readonly bootstrap_version=arm64-dev-v1
readonly sandbox_group=sandbox
readonly sandbox_user=sandbox

log() {
  printf 'TUTTI_ASSIGNMENT_BOOTSTRAP %s\n' "$*" >/dev/ttyS0
}

fail() {
  log "failed: $*"
  exit 1
}

wait_for_device() {
  local serial=$1
  local path="/dev/disk/by-id/virtio-${serial}"
  local attempt
  for attempt in $(seq 1 180); do
    if [[ -b $path ]]; then
      readlink -f "$path"
      return 0
    fi
    sleep 1
  done
  fail "disk ${serial} did not appear"
}

mount_read_only_disk() {
  local serial=$1
  local target=$2
  local device
  device=$(wait_for_device "$serial")
  install -d -m 0700 "$target"
  mount -o ro,nosuid,nodev,noexec "$device" "$target"
}

mount_persistent_disk() {
  local serial=$1
  local label=$2
  local target=$3
  local device filesystem
  device=$(wait_for_device "$serial")
  filesystem=$(blkid -o value -s TYPE "$device" 2>/dev/null || true)
  if [[ -z $filesystem ]]; then
    mkfs.ext4 -q -F -L "$label" "$device"
    filesystem=ext4
  fi
  [[ $filesystem == ext4 ]] || fail "disk ${serial} has unexpected filesystem"
  install -d -m 0750 -o "$sandbox_user" -g "$sandbox_group" "$target"
  mount -o rw,nosuid,nodev "$device" "$target"
}

read_digest() {
  local path=$1
  local value
  value=$(tr -d '\r\n' <"$path")
  [[ $value =~ ^[a-f0-9]{64}$ ]] || fail "invalid artifact digest"
  printf '%s' "$value"
}

read_token() {
  local path=$1
  local value
  value=$(tr -d '\r\n' <"$path")
  [[ ${#value} -ge 1 && ${#value} -le 256 ]] || fail "invalid runtime credential"
  [[ $value =~ ^[A-Za-z0-9._~-]+$ ]] || fail "invalid runtime credential"
  printf '%s' "$value"
}

download_verified() {
  local url=$1
  local digest=$2
  local destination=$3
  local temporary="${destination}.partial"
  if [[ -f $destination ]] && printf '%s  %s\n' "$digest" "$destination" | sha256sum -c - >/dev/null 2>&1; then
    return 0
  fi
  rm -f "$temporary"
  curl --fail --silent --show-error --location --max-time 900 \
    "$url" --output "$temporary"
  printf '%s  %s\n' "$digest" "$temporary" | sha256sum -c - >/dev/null
  chmod 0444 "$temporary"
  mv -f "$temporary" "$destination"
}

install_systemd_unit() {
  local name=$1
  install -m 0644 "/mnt/tutti-bootstrap/${name}" "/etc/systemd/system/${name}"
}

log "starting version=${bootstrap_version}"
mount_read_only_disk TUTTIIDENTITY /mnt/tutti-identity
mount_read_only_disk TUTTIMTLS /mnt/tutti-mtls
mount_persistent_disk TUTTISTATE TUTTI_STATE /state
mount_persistent_disk TUTTIWORKSPACE TUTTI_WORKSPACE /workspace

install -d -m 0750 -o "$sandbox_user" -g "$sandbox_group" \
  /state/runtime-cache /workspace/.docker /workspace/.docker-rootless \
  /workspace/.tutti
setfacl -Rm u:1000:rwx,d:u:1000:rwx /workspace

bundle_sha=$(read_digest /mnt/tutti-identity/bundle.sha256)
runtime_images_sha=$(read_digest /mnt/tutti-identity/runtime-images.sha256)
bundle=/state/runtime-cache/assignment-runtime-arm64.tar.gz
runtime_images=/state/runtime-cache/runtime-images-arm64.tar
download_verified \
  "${artifact_origin}/assignment-runtime-arm64.tar.gz" "$bundle_sha" "$bundle"
download_verified \
  "${artifact_origin}/runtime-images-arm64.tar" "$runtime_images_sha" "$runtime_images"

tar -xzf "$bundle" -C /
ln -sfn /opt/tutti/docker/cli-plugins /workspace/.docker/cli-plugins
install -d -m 0755 /etc/tutti /run/tutti-secrets
chown "$sandbox_user:$sandbox_group" /run/tutti-secrets

for file in ca.pem server-cert.pem server-key.pem client-cert.pem client-key.pem; do
  [[ -s "/mnt/tutti-mtls/${file}" ]] || fail "missing runner identity"
  install -o "$sandbox_user" -g "$sandbox_group" -m 0400 \
    "/mnt/tutti-mtls/${file}" "/run/tutti-secrets/${file}"
done

runner_token=$(read_token /mnt/tutti-identity/runner-token)
tuttid_token=$(read_token /mnt/tutti-identity/tuttid-token)
llm_token_secret=$(read_token /mnt/tutti-identity/llm-token-secret)
llm_exchange_token=$(read_token /mnt/tutti-identity/llm-token-exchange-token)

umask 0077
printf 'FIXTURE_BEARER_TOKEN=%s\nLLM_TOKEN_EXCHANGE_TOKEN=%s\n' \
  "$runner_token" "$llm_exchange_token" >/run/tutti-secrets/runner.env
printf 'TUTTID_ACCESS_TOKEN=%s\nTUTTI_RUNNER_TOKEN=%s\n' \
  "$tuttid_token" "$runner_token" >/run/tutti-secrets/tuttid.env
printf 'LLM_TOKEN_SECRET=%s\nLLM_TOKEN_EXCHANGE_TOKEN=%s\n' \
  "$llm_token_secret" "$llm_exchange_token" >/run/tutti-secrets/llm.env
chown "$sandbox_user:$sandbox_group" /run/tutti-secrets/*.env
chmod 0400 /run/tutti-secrets/*.env
unset runner_token tuttid_token llm_token_secret llm_exchange_token

cat >/etc/tutti/runtime.env <<'EOF'
ASSIGNMENT_ID=assignment-local-demo
DOCKER_CONFIG=/workspace/.docker
DOCKER_HOST=unix:///run/tutti-docker/docker.sock
HOME=/workspace
LLM_MESSAGES_MODELS=claude-sonnet-4-5
LLM_PROXY_URL=http://127.0.0.1:8085
LLM_RESPONSES_MODELS=gpt-5.5
MTLS_CA_FILE=/run/tutti-secrets/ca.pem
MTLS_CERT_FILE=/run/tutti-secrets/server-cert.pem
MTLS_KEY_FILE=/run/tutti-secrets/server-key.pem
MTLS_PORT=8443
PATH=/opt/tutti/docker:/opt/tutti/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
PORT=8082
PREVIEW_TARGET_HOST=localhost
TERMINAL_DOCKER_SOCKET=/run/tutti-docker/docker.sock
TUTTI_AGENT_RUNTIME_IMAGE=tutti-sim-agent-runtime:orb-v1
WORKSPACE_HOST_PATH=/workspace
EOF

cat >/etc/tutti/tuttid.env <<'EOF'
HOME=/workspace
TUTTI_ANALYTICS_DISABLED=true
TUTTI_ASSIGNMENT_ID=assignment-local-demo
TUTTI_ASSIGNMENT_NAME=Enterprise-Sandbox
TUTTI_ASSIGNMENT_PHYSICAL_ROOT=/workspace
TUTTI_ASSIGNMENT_PROVIDER_MANIFEST={"providers":[{"provider":"codex","command":["codex","app-server"],"models":[{"id":"gpt-5.5","displayName":"GPT-5.5","isDefault":true}]}]}
TUTTI_ENTERPRISE_SANDBOX=1
TUTTI_ENV=production
TUTTI_RUNNER_CA_FILE=/run/tutti-secrets/ca.pem
TUTTI_RUNNER_CLIENT_CERT_FILE=/run/tutti-secrets/client-cert.pem
TUTTI_RUNNER_CLIENT_KEY_FILE=/run/tutti-secrets/client-key.pem
TUTTI_RUNNER_URL=https://runnerd:8443
TUTTI_STATE_DIR=/state
TUTTID_ADDR=0.0.0.0:4545
EOF
chmod 0644 /etc/tutti/runtime.env /etc/tutti/tuttid.env
printf '%s\n' "$runtime_images_sha" >/etc/tutti/runtime-images.sha256
chmod 0644 /etc/tutti/runtime-images.sha256

grep -qE '^127\.0\.0\.1[[:space:]]+runnerd$' /etc/hosts || \
  printf '127.0.0.1 runnerd\n' >>/etc/hosts

install -m 0755 /mnt/tutti-bootstrap/runtime-images-load.sh \
  /usr/local/sbin/tutti-runtime-images-load
install -m 0755 /mnt/tutti-bootstrap/workspace-init.sh \
  /usr/local/sbin/tutti-workspace-init
for unit in \
  tutti-rootless-docker.service \
  tutti-runtime-images.service \
  tutti-llm-proxy.service \
  tutti-preview.service \
  tutti-runnerd.service \
  tutti-workspace-init.service \
  tuttid.service
do
  install_systemd_unit "$unit"
done

systemctl daemon-reload
systemctl enable --now tutti-rootless-docker.service
systemctl enable --now tutti-runtime-images.service
systemctl enable --now tutti-llm-proxy.service tutti-preview.service
systemctl enable --now tutti-runnerd.service
systemctl enable --now tutti-workspace-init.service
systemctl enable --now tuttid.service

for port in 4545 8082 8443 4173; do
  timeout 180 bash -c "until exec 3<>/dev/tcp/127.0.0.1/${port}; do sleep 1; done"
done
log "ready version=${bootstrap_version}"
