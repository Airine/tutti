#!/usr/bin/env bash
set -Eeuo pipefail

readonly assignment_id=assignment-local-demo
readonly artifact_origin=http://assignment-runtime-artifacts:8088
readonly bootstrap_version=arm64-dev-v1
readonly mapped_agent_uid=100999
readonly mapped_execution_uid=165531
readonly sandbox_group=sandbox
readonly sandbox_uid=2000
readonly sandbox_user=sandbox

log() {
  # x86 guests commonly expose ttyS0 while Arm64 guests may expose ttyAMA0.
  # Serial logging is diagnostic only and must never prevent the runtime from
  # starting when the selected console device is unavailable.
  printf 'TUTTI_ASSIGNMENT_BOOTSTRAP %s\n' "$*" >/dev/ttyS0 2>/dev/null || \
    printf 'TUTTI_ASSIGNMENT_BOOTSTRAP %s\n' "$*" >/dev/console 2>/dev/null || true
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
  chown "$sandbox_user:$sandbox_group" "$target"
  chmod 0750 "$target"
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

read_runtime_session_id() {
  local path=$1
  local value
  value=$(tr -d '\r\n' <"$path")
  [[ $value =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || \
    fail "invalid New API runtime session identity"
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

install_rootless_systemd_user_unit() {
  install -d -m 0755 /etc/systemd/user
  install -m 0644 \
    /mnt/tutti-bootstrap/tutti-rootless-docker.service \
    /etc/systemd/user/tutti-rootless-docker.service
}

rootless_systemctl() {
  runuser -u "$sandbox_user" -- env \
    XDG_RUNTIME_DIR="/run/user/${sandbox_uid}" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${sandbox_uid}/bus" \
    systemctl --user "$@"
}

start_rootless_systemd_user_manager() {
  install -d -m 0755 /etc/systemd/system/user@.service.d
  cat >/etc/systemd/system/user@.service.d/tutti-delegate.conf <<'EOF'
[Service]
Delegate=cpu cpuset io memory pids
EOF
  systemctl daemon-reload
  loginctl enable-linger "$sandbox_user"
  systemctl start "user@${sandbox_uid}.service"
  local attempt
  for attempt in $(seq 1 60); do
    if [[ -S /run/user/${sandbox_uid}/bus ]]; then
      rootless_systemctl daemon-reload
      if rootless_systemctl enable --now tutti-rootless-docker.service; then
        return 0
      fi
      break
    fi
    sleep 1
  done
  journalctl --no-pager -n 120 \
    "_SYSTEMD_USER_UNIT=tutti-rootless-docker.service" || true
  fail "rootless Docker user service did not start"
}

install_rootlesskit_apparmor_profile() {
  local profile_name=state.runtime-root.opt.tutti.docker.rootlesskit
  local profile_path="/etc/apparmor.d/${profile_name}"
  local rootlesskit_path=/state/runtime-root/opt/tutti/docker/rootlesskit

  [[ -x $rootlesskit_path ]] || fail "rootlesskit binary is missing"
  [[ $(readlink -f /opt/tutti/docker/rootlesskit) == "$rootlesskit_path" ]] || \
    fail "rootlesskit runtime path drifted"
  command -v apparmor_parser >/dev/null || fail "apparmor parser is missing"
  cat >"$profile_path" <<EOF
abi <abi/4.0>,
include <tunables/global>

"${rootlesskit_path}" flags=(unconfined) {
  userns,

  include if exists <local/${profile_name}>
}
EOF
  chmod 0644 "$profile_path"
  apparmor_parser -r "$profile_path"
}

log "starting version=${bootstrap_version}"
mount_read_only_disk TUTTIIDENTITY /mnt/tutti-identity
mount_read_only_disk TUTTIMTLS /mnt/tutti-mtls
mount_persistent_disk TUTTISTATE TUTTI_STATE /state
mount_persistent_disk TUTTIWORKSPACE TUTTI_WORKSPACE /workspace

install -d -m 0750 -o "$sandbox_user" -g "$sandbox_group" \
  /state/runtime-cache /workspace/.docker /workspace/.docker-rootless \
  /workspace/.tutti
setfacl -R -x u:1000 /workspace 2>/dev/null || true
find /workspace -type d -exec setfacl -x d:u:1000 {} + 2>/dev/null || true
setfacl -Rm \
  "u:${sandbox_user}:rwx,u:${mapped_agent_uid}:rwx,u:${mapped_execution_uid}:rwx" \
  /workspace
find /workspace -type d -exec setfacl -m \
  "d:u:${sandbox_user}:rwx,d:u:${mapped_agent_uid}:rwx,d:u:${mapped_execution_uid}:rwx" \
  {} +

bundle_sha=$(read_digest /mnt/tutti-identity/bundle.sha256)
runtime_images_sha=$(read_digest /mnt/tutti-identity/runtime-images.sha256)
bundle=/state/runtime-cache/assignment-runtime-arm64.tar.gz
runtime_images=/state/runtime-cache/runtime-images-arm64.tar
download_verified \
  "${artifact_origin}/assignment-runtime-arm64.tar.gz" "$bundle_sha" "$bundle"
download_verified \
  "${artifact_origin}/runtime-images-arm64.tar" "$runtime_images_sha" "$runtime_images"

runtime_root=/state/runtime-root
rm -rf "$runtime_root"
install -d -m 0755 "$runtime_root"
tar -xzf "$bundle" -C "$runtime_root"
[[ -x "$runtime_root/opt/tutti/node/bin/node" ]] || fail "runtime bundle is incomplete"
[[ -d "$runtime_root/opt/enterprise-sandbox" ]] || fail "runtime contract bundle is incomplete"
install -d -m 0755 /opt
ln -sfn "$runtime_root/opt/tutti" /opt/tutti
ln -sfn "$runtime_root/opt/enterprise-sandbox" /opt/enterprise-sandbox
ln -sfn /opt/tutti/docker/cli-plugins /workspace/.docker/cli-plugins
install_rootlesskit_apparmor_profile
install -d -m 0755 /etc/tutti /run/tutti-secrets
install -d -m 0700 -o "$sandbox_user" -g "$sandbox_group" /run/tutti-docker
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

new_api_exchange_files=(
  new-api-exchange-ca.pem
  new-api-exchange-client-cert.pem
  new-api-exchange-client-key.pem
  new-api-exchange-runtime-session-id
)
new_api_exchange_present=0
for file in "${new_api_exchange_files[@]}"; do
  if [[ -e "/mnt/tutti-identity/${file}" ]]; then
    ((new_api_exchange_present += 1))
  fi
done
if [[ $new_api_exchange_present -ne 0 && $new_api_exchange_present -ne ${#new_api_exchange_files[@]} ]]; then
  fail "incomplete New API exchange identity"
fi
if [[ $new_api_exchange_present -eq ${#new_api_exchange_files[@]} ]]; then
  for file in "${new_api_exchange_files[@]}"; do
    [[ -s "/mnt/tutti-identity/${file}" ]] || fail "empty New API exchange identity"
  done
  install -o "$sandbox_user" -g "$sandbox_group" -m 0400 \
    /mnt/tutti-identity/new-api-exchange-ca.pem \
    /run/tutti-secrets/new-api-exchange-ca.pem
  install -o "$sandbox_user" -g "$sandbox_group" -m 0400 \
    /mnt/tutti-identity/new-api-exchange-client-cert.pem \
    /run/tutti-secrets/new-api-exchange-client-cert.pem
  install -o "$sandbox_user" -g "$sandbox_group" -m 0400 \
    /mnt/tutti-identity/new-api-exchange-client-key.pem \
    /run/tutti-secrets/new-api-exchange-client-key.pem
  new_api_runtime_session_id=$(read_runtime_session_id \
    /mnt/tutti-identity/new-api-exchange-runtime-session-id)
fi

umask 0077
printf 'FIXTURE_BEARER_TOKEN=%s\nLLM_TOKEN_EXCHANGE_TOKEN=%s\n' \
  "$runner_token" "$llm_exchange_token" >/run/tutti-secrets/runner.env
printf 'TUTTID_ACCESS_TOKEN=%s\nTUTTI_RUNNER_TOKEN=%s\n' \
  "$tuttid_token" "$runner_token" >/run/tutti-secrets/tuttid.env
printf 'LLM_TOKEN_SECRET=%s\nLLM_TOKEN_EXCHANGE_TOKEN=%s\n' \
  "$llm_token_secret" "$llm_exchange_token" >/run/tutti-secrets/llm.env
if [[ $new_api_exchange_present -eq ${#new_api_exchange_files[@]} ]]; then
  cat >>/run/tutti-secrets/llm.env <<'EOF'
NEW_API_BASE_URL=https://api.singularity-x.ai:9443
NEW_API_EXCHANGE_URL=https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443
NEW_API_MTLS_CA_FILE=/run/tutti-secrets/new-api-exchange-ca.pem
NEW_API_MTLS_CERT_FILE=/run/tutti-secrets/new-api-exchange-client-cert.pem
NEW_API_MTLS_KEY_FILE=/run/tutti-secrets/new-api-exchange-client-key.pem
EOF
  printf 'NEW_API_RUNTIME_SESSION_ID=%s\n' \
    "$new_api_runtime_session_id" >>/run/tutti-secrets/llm.env
fi
chown "$sandbox_user:$sandbox_group" /run/tutti-secrets/*.env
chmod 0400 /run/tutti-secrets/*.env
unset runner_token tuttid_token llm_token_secret llm_exchange_token \
  new_api_runtime_session_id

cat >/etc/tutti/runtime.env <<'EOF'
ASSIGNMENT_ID=assignment-local-demo
DOCKER_CONFIG=/workspace/.docker
DOCKER_HOST=unix:///run/tutti-docker/docker.sock
HOME=/workspace
LLM_MESSAGES_MODELS=gpt-5.5
LLM_PROXY_URL=http://assignment-runtime.tutti-assignment-local-demo-runtime.svc.cluster.local:8085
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
TUTTI_EXECUTION_IMAGE=alpine:3.22.1
TUTTI_REFERENCE_LOCAL_IMAGE=1
TUTTI_TERMINAL_IMAGE=docker:29-dind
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
install_rootless_systemd_user_unit
for unit in \
  tutti-runtime-images.service \
  tutti-llm-proxy.service \
  tutti-preview.service \
  tutti-runnerd.service \
  tutti-workspace-init.service \
  tuttid.service
do
  install_systemd_unit "$unit"
done

start_rootless_systemd_user_manager
systemctl enable --now tutti-runtime-images.service
systemctl enable --now tutti-llm-proxy.service tutti-preview.service
systemctl enable --now tutti-runnerd.service
systemctl enable --now tutti-workspace-init.service
systemctl enable --now tuttid.service

for port in 4545 8082 8085 8443 4173; do
  timeout 180 bash -c "until exec 3<>/dev/tcp/127.0.0.1/${port}; do sleep 1; done"
done
log "ready version=${bootstrap_version}"
