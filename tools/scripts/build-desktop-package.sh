#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_DIR="${ROOT_DIR}/apps/desktop"
VARIANT="${1:-unpack}"
DAEMON_BUNDLE_DIR="${APP_DIR}/build/tuttid"
CLI_BUNDLE_DIR="${APP_DIR}/build/tutti"
DESKTOP_BUILD_VERSION="${TUTTI_DESKTOP_BUILD_VERSION:-}"
ENTERPRISE_PACKAGE_LOCK_DIR="${ROOT_DIR}/.tmp/desktop-enterprise-package.lock"
ENTERPRISE_PACKAGE_LOCK_HELD=0

release_timing_log() {
  echo "[release-timing] $*"
}

run_timed_phase() {
  local phase="$1"
  shift

  local start_seconds="${SECONDS}"
  local exit_code=0
  local status="done"

  release_timing_log "phase=${phase} status=start"
  set +e
  "$@"
  exit_code=$?
  set -e

  if [[ "${exit_code}" -ne 0 ]]; then
    status="failed"
  fi

  release_timing_log "phase=${phase} status=${status} elapsed=$((SECONDS - start_seconds))s"
  return "${exit_code}"
}

acquire_enterprise_package_lock() {
  mkdir -p "$(dirname "${ENTERPRISE_PACKAGE_LOCK_DIR}")"
  if ! mkdir "${ENTERPRISE_PACKAGE_LOCK_DIR}" 2>/dev/null; then
    echo "Another Enterprise desktop package build owns the workspace output lock." >&2
    return 1
  fi
  if ! printf '%s\n' "${BASHPID:-$$}" >"${ENTERPRISE_PACKAGE_LOCK_DIR}/owner-pid"; then
    rmdir "${ENTERPRISE_PACKAGE_LOCK_DIR}" 2>/dev/null || true
    echo "Enterprise desktop package output lock could not be initialized." >&2
    return 1
  fi
  ENTERPRISE_PACKAGE_LOCK_HELD=1
}

release_enterprise_package_lock() {
  if [[ "${ENTERPRISE_PACKAGE_LOCK_HELD}" -ne 1 ]]; then
    return
  fi
  rm -f "${ENTERPRISE_PACKAGE_LOCK_DIR}/owner-pid"
  if ! rmdir "${ENTERPRISE_PACKAGE_LOCK_DIR}"; then
    echo "Enterprise desktop package output lock could not be removed." >&2
    return 1
  fi
  ENTERPRISE_PACKAGE_LOCK_HELD=0
}

has_env() {
  local name="$1"
  [[ -n "${!name:-}" ]]
}

has_notarization_credentials() {
  (
    has_env APPLE_API_KEY &&
      has_env APPLE_API_KEY_ID &&
      has_env APPLE_API_ISSUER
  ) || (
    has_env APPLE_ID &&
      has_env APPLE_APP_SPECIFIC_PASSWORD &&
      has_env APPLE_TEAM_ID
  ) || (
    has_env APPLE_KEYCHAIN_PROFILE
  )
}

has_signing_identity() {
  has_env CSC_LINK ||
    has_env CSC_NAME ||
    security find-identity -p codesigning -v 2>/dev/null | grep -q "Developer ID Application"
}

is_macos_package_variant() {
  [[ "${VARIANT}" == "mac" || "${VARIANT}" == "mac-unsigned" || "${VARIANT}" == "mac-signed" ]]
}

require_macos_packaging_tools() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "macOS release packaging requires macOS." >&2
    exit 1
  fi

  if ! command -v lipo >/dev/null 2>&1; then
    echo "macOS release packaging requires lipo." >&2
    exit 1
  fi
}

require_linux_packaging_host() {
  local platform
  platform="$(node -p 'process.platform')"
  if [[ "${platform}" != "linux" ]]; then
    echo "Tutti Local Linux packaging requires a native Linux host." >&2
    exit 1
  fi
}

require_enterprise_linux_packaging_host() {
  local platform_arch
  platform_arch="$(node -p '`${process.platform}:${process.arch}`')"
  if [[ "${platform_arch}" != "linux:x64" ]]; then
    echo "Tutti Enterprise Linux packaging requires a native Linux x64 host." >&2
    exit 1
  fi
}

require_signed_macos_release_environment() {
  local unsigned_command="pnpm --filter @tutti-os/desktop build:mac:unsigned"
  if [[ "${VARIANT}" == "enterprise-mac-signed" ]]; then
    unsigned_command="pnpm --filter @tutti-os/desktop build:enterprise:mac:unsigned"
  fi

  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "Signed macOS release packaging requires macOS." >&2
    exit 1
  fi

  if ! has_signing_identity; then
    cat >&2 <<'EOF'
Signed macOS release packaging requires a Developer ID Application signing identity.
Install the certificate in this keychain, or provide CSC_LINK plus CSC_KEY_PASSWORD.
EOF
    echo "Use \"${unsigned_command}\" for packages that do not need Gatekeeper trust." >&2
    exit 1
  fi

  if ! has_notarization_credentials; then
    cat >&2 <<'EOF'
Signed macOS release packaging requires Apple notarization credentials.
Recommended CI variables: APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER.
EOF
    echo "Use \"${unsigned_command}\" for packages that do not need notarization." >&2
    exit 1
  fi
}

require_enterprise_product_module() {
  if [[ -z "${TUTTI_ENTERPRISE_PRODUCT_MODULE:-}" ]]; then
    cat >&2 <<'EOF'
Enterprise desktop packaging requires TUTTI_ENTERPRISE_PRODUCT_MODULE to be set
 to an absolute TypeScript/JavaScript module path that exports the enterprise composition.
EOF
    exit 1
  fi

  # electron.vite.config.ts performs the platform-native absolute-path,
  # regular-file, symlink, extension, and non-empty validation. Do not apply a
  # POSIX-only prefix check here: the same script also runs from Windows Bash.
}

require_enterprise_signed_product_module_policy() {
  if [[ ! "${TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256:-}" =~ ^[a-f0-9]{64}$ ]]; then
    echo "Signed Enterprise packaging requires a pinned lowercase TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256." >&2
    exit 1
  fi
}

require_enterprise_signed_macos_policy() {
  require_enterprise_signed_product_module_policy
  if [[ ! "${TUTTI_ENTERPRISE_MAC_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "Signed Enterprise macOS packaging requires a 10-character TUTTI_ENTERPRISE_MAC_TEAM_ID." >&2
    exit 1
  fi
}

require_native_windows_x64() {
  local platform_arch
  platform_arch="$(node -p '`${process.platform}:${process.arch}`')"
  if [[ "${platform_arch}" != "win32:x64" ]]; then
    echo "Signed Enterprise Windows packaging requires native Windows x64." >&2
    exit 1
  fi
}

clear_windows_signing_environment() {
  unset \
    WIN_CSC_LINK \
    WIN_CSC_KEY_PASSWORD \
    CSC_LINK \
    CSC_KEY_PASSWORD \
    CSC_NAME
}

require_enterprise_signed_windows_environment() {
  # The signed Windows lane accepts exactly one certificate source. Generic CSC
  # inputs must not override or compete with the required local WIN_CSC_* PFX.
  unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME
  require_native_windows_x64

  local required_name
  for required_name in \
    WIN_CSC_LINK \
    WIN_CSC_KEY_PASSWORD \
    TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1 \
    TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT; do
    if ! has_env "${required_name}"; then
      echo "Signed Enterprise Windows packaging requires ${required_name}." >&2
      exit 1
    fi
  done

  node "${APP_DIR}/scripts/verify-enterprise-windows-authenticode.mjs" \
    --validate-environment \
    --arch x64
}

build_macos_universal_go_binary() {
  local package_dir="$1"
  local package_path="$2"
  local output_path="$3"
  local output_name="$4"
  local staging_dir

  staging_dir="$(mktemp -d)" || return
  (
    cd "${package_dir}"
    GOOS=darwin GOARCH=arm64 go build -o "${staging_dir}/${output_name}-arm64" "${package_path}" &&
      GOOS=darwin GOARCH=amd64 go build -o "${staging_dir}/${output_name}-amd64" "${package_path}"
  ) || {
    rm -rf "${staging_dir}"
    return 1
  }
  lipo -create \
    "${staging_dir}/${output_name}-arm64" \
    "${staging_dir}/${output_name}-amd64" \
    -output "${output_path}" || {
    rm -rf "${staging_dir}"
    return 1
  }
  lipo "${output_path}" -verify_arch arm64 x86_64 || {
    rm -rf "${staging_dir}"
    return 1
  }
  chmod 755 "${output_path}" || {
    rm -rf "${staging_dir}"
    return 1
  }
  rm -rf "${staging_dir}"
}

prepare_packaged_daemon() {
  rm -rf "${DAEMON_BUNDLE_DIR}" "${CLI_BUNDLE_DIR}" || return
  mkdir -p "${DAEMON_BUNDLE_DIR}" "${CLI_BUNDLE_DIR}" || return

  local daemon_output_name="tuttid"
  local cli_output_name="tutti"
  if [[ "${VARIANT}" == "win" ]]; then
    daemon_output_name="tuttid.exe"
    cli_output_name="tutti.exe"
  fi

  if is_macos_package_variant; then
    require_macos_packaging_tools
    build_macos_universal_go_binary \
      "${ROOT_DIR}/services/tuttid" \
      "." \
      "${DAEMON_BUNDLE_DIR}/${daemon_output_name}" \
      "${daemon_output_name}" || return
    build_macos_universal_go_binary \
      "${ROOT_DIR}/apps/cli" \
      "./cmd/tutti" \
      "${CLI_BUNDLE_DIR}/${cli_output_name}" \
      "${cli_output_name}" || return
    return
  fi

  if [[ "${VARIANT}" == "win" ]]; then
    (
      cd "${ROOT_DIR}/services/tuttid"
      CGO_ENABLED=0 GOOS=windows GOARCH=amd64 \
        go build -o "${DAEMON_BUNDLE_DIR}/${daemon_output_name}" .
    ) || return
    (
      cd "${ROOT_DIR}/apps/cli"
      CGO_ENABLED=0 GOOS=windows GOARCH=amd64 \
        go build -o "${CLI_BUNDLE_DIR}/${cli_output_name}" ./cmd/tutti
    ) || return
    node "${APP_DIR}/scripts/verify-windows-pe.mjs" \
      "${DAEMON_BUNDLE_DIR}/${daemon_output_name}" \
      "${CLI_BUNDLE_DIR}/${cli_output_name}"
    return
  fi

  (
    cd "${ROOT_DIR}/services/tuttid"
    go build -o "${DAEMON_BUNDLE_DIR}/${daemon_output_name}" .
  ) || return
  (
    cd "${ROOT_DIR}/apps/cli"
    go build -o "${CLI_BUNDLE_DIR}/${cli_output_name}" ./cmd/tutti
  )
}

prepare_builtin_apps() {
  (
    cd "${ROOT_DIR}"
    pnpm generate:builtin-apps
  )
}

prepare_browser_mcp() {
  # Vendors a pinned chrome-devtools-mcp into build/browser-mcp so packaged
  # browser use never fetches it over the network at runtime. The daemon
  # launcher (resolveBrowserMcpDaemonEnv) points the daemon at the bundle.
  node "${ROOT_DIR}/apps/desktop/scripts/vendor-browser-mcp.mjs"
}

prepare_claude_sdk_sidecar() {
  # Vendors the Claude SDK sidecar into build/claude-sdk-sidecar so packaged
  # Claude SDK sessions do not depend on repository source paths at runtime.
  case "${VARIANT}" in
    win)
      TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS=win32 \
        TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS=x64 \
        node "${ROOT_DIR}/apps/desktop/scripts/vendor-claude-sdk-sidecar.mjs"
      ;;
    mac|mac-unsigned|mac-signed)
      TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS=darwin \
        TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS=x64,arm64 \
        node "${ROOT_DIR}/apps/desktop/scripts/vendor-claude-sdk-sidecar.mjs"
      ;;
    *)
      node "${ROOT_DIR}/apps/desktop/scripts/vendor-claude-sdk-sidecar.mjs"
      ;;
  esac
}

run_pnpm_build() {
  pnpm build
}

run_pnpm_build_enterprise() {
  # The public enterprise seam consumes an injected private product module and
  # switches electron-vite to the fixed Remote-only enterprise main entry.
  if [[ "${VARIANT}" == "enterprise-win-signed" ]]; then
    env \
      -u WIN_CSC_LINK \
      -u WIN_CSC_KEY_PASSWORD \
      -u TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1 \
      -u TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT \
      TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT=1 \
      TUTTI_ENTERPRISE_PRODUCT_MODULE="${TUTTI_ENTERPRISE_PRODUCT_MODULE}" \
      pnpm build
    return
  fi
  TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT=1 \
    TUTTI_ENTERPRISE_PRODUCT_MODULE="${TUTTI_ENTERPRISE_PRODUCT_MODULE}" \
    pnpm build
}

prepare_desktop_dist() {
  # A failed or interrupted package build must not leave a previous installer
  # next to a partially refreshed unpacked tree that could pass smoke checks.
  rm -rf "${APP_DIR}/dist" || return
  mkdir -p "${APP_DIR}/dist"
}

prepare_desktop_enterprise_outputs() {
  # Enterprise builds never share Vite output with Local. Clear both generated
  # roots before compilation so stale or interrupted output cannot enter ASAR.
  rm -rf "${APP_DIR}/out-enterprise" "${APP_DIR}/dist-enterprise" || return
  mkdir -p "${APP_DIR}/dist-enterprise"
}

prepare_desktop_enterprise_signed_windows_outputs() {
  # Signed Windows artifacts are independently attestable and must never share
  # a dist root with unsigned cross-build evidence.
  rm -rf "${APP_DIR}/out-enterprise" "${APP_DIR}/dist-enterprise-signed" || return
  mkdir -p "${APP_DIR}/dist-enterprise-signed"
}

resolve_desktop_build_version() {
  if [[ -n "${DESKTOP_BUILD_VERSION}" ]]; then
    return
  fi

  DESKTOP_BUILD_VERSION="$(node "${APP_DIR}/scripts/resolve-build-version.mjs")" || return
  export DESKTOP_BUILD_VERSION
  release_timing_log "desktop_version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_unpack() {
  CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --dir --publish never "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_mac_unsigned() {
  env \
    -u CSC_LINK \
    -u CSC_KEY_PASSWORD \
    -u CSC_NAME \
    -u APPLE_API_KEY \
    -u APPLE_API_KEY_ID \
    -u APPLE_API_ISSUER \
    -u APPLE_ID \
    -u APPLE_APP_SPECIFIC_PASSWORD \
    -u APPLE_TEAM_ID \
    -u APPLE_KEYCHAIN_PROFILE \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    pnpm exec electron-builder --mac --x64 --arm64 --universal --publish never -c.mac.notarize=false "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_mac_signed() {
  pnpm exec electron-builder --mac --x64 --arm64 --universal --publish never -c.mac.notarize=true "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_win() {
  env \
    npm_package_json="${ROOT_DIR}/package.json" \
    INIT_CWD="${ROOT_DIR}" \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    pnpm exec electron-builder --win --x64 --publish never "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_linux() {
  pnpm exec electron-builder --linux AppImage --publish never "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}"
}

run_electron_builder_enterprise_unpack() {
  CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --dir --publish never -c electron-builder.enterprise.yml "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || return
  local platform_arch
  platform_arch="$(node -p '`${process.platform}:${process.arch}`')" || return
  case "${platform_arch}" in
    darwin:arm64)
      verify_enterprise_package_layout darwin arm64
      ;;
    darwin:x64)
      verify_enterprise_package_layout darwin x64
      ;;
    win32:x64)
      verify_enterprise_package_layout win32 x64
      ;;
    *)
      release_timing_log "enterprise_layout_verifier status=skipped reason=unsupported_unpack_host"
      ;;
  esac
}

run_electron_builder_enterprise_mac_unsigned() {
  env \
    -u CSC_LINK \
    -u CSC_KEY_PASSWORD \
    -u CSC_NAME \
    -u APPLE_API_KEY \
    -u APPLE_API_KEY_ID \
    -u APPLE_API_ISSUER \
    -u APPLE_ID \
    -u APPLE_APP_SPECIFIC_PASSWORD \
    -u APPLE_TEAM_ID \
    -u APPLE_KEYCHAIN_PROFILE \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    pnpm exec electron-builder --mac --x64 --arm64 --universal --publish never -c electron-builder.enterprise.yml -c.mac.notarize=false "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || return
  verify_enterprise_package_layout darwin x64 || return
  verify_enterprise_package_layout darwin arm64 || return
  verify_enterprise_package_layout darwin universal
}

run_electron_builder_enterprise_mac_signed() {
  pnpm exec electron-builder --mac --x64 --arm64 --universal --publish never -c electron-builder.enterprise.yml -c.mac.notarize=true "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || return
  verify_enterprise_signed_macos_apps || return
  verify_enterprise_package_layout darwin x64 || return
  verify_enterprise_package_layout darwin arm64 || return
  verify_enterprise_package_layout darwin universal
}

verify_enterprise_signed_macos_apps() {
  local app_path
  local app_count=0
  local signature_details
  local team_id

  while IFS= read -r -d '' app_path; do
    codesign --verify --deep --strict "${app_path}" || return
    signature_details="$(codesign -d --verbose=4 "${app_path}" 2>&1)" || return
    team_id="$(printf '%s\n' "${signature_details}" | awk -F= '/^TeamIdentifier=/{print $2; exit}')"
    if [[ "${team_id}" != "${TUTTI_ENTERPRISE_MAC_TEAM_ID}" ]]; then
      echo "Enterprise macOS package TeamIdentifier mismatch for ${app_path}." >&2
      return 1
    fi
    app_count=$((app_count + 1))
  done < <(find "${APP_DIR}/dist-enterprise" -maxdepth 2 -type d -name 'TuttiEnterprise.app' -print0)

  if [[ "${app_count}" -ne 3 ]]; then
    echo "Expected three signed Enterprise macOS app bundles, found ${app_count}." >&2
    return 1
  fi
}

run_electron_builder_enterprise_win() {
  # Use present-but-empty values rather than `env -u`: electron-builder loads
  # electron-builder.env after startup and only fills absent process keys.
  env \
    WIN_CSC_LINK= \
    WIN_CSC_KEY_PASSWORD= \
    CSC_LINK= \
    CSC_KEY_PASSWORD= \
    CSC_NAME= \
    npm_package_json="${ROOT_DIR}/package.json" \
    INIT_CWD="${ROOT_DIR}" \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    pnpm exec electron-builder --win --x64 --publish never -c electron-builder.enterprise.yml "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || return
  verify_enterprise_package_layout win32 x64
}

run_electron_builder_enterprise_win_signed() {
  # Empty generic identity and debug keys also prevent electron-builder.env
  # from reintroducing a competing signer or credential-bearing command logs.
  local builder_status=0
  env \
    DEBUG= \
    NODE_DEBUG= \
    RUST_LOG= \
    CSC_LINK= \
    CSC_KEY_PASSWORD= \
    CSC_NAME= \
    npm_package_json="${ROOT_DIR}/package.json" \
    INIT_CWD="${ROOT_DIR}" \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    pnpm exec electron-builder --win --x64 --publish never -c electron-builder.enterprise.windows-signed.yml "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || builder_status=$?
  unset WIN_CSC_LINK WIN_CSC_KEY_PASSWORD
  if [[ "${builder_status}" -ne 0 ]]; then
    return "${builder_status}"
  fi
  verify_enterprise_package_layout \
    win32 \
    x64 \
    "${APP_DIR}/dist-enterprise-signed" || return
  verify_enterprise_windows_authenticode
}

run_electron_builder_enterprise_linux() {
  pnpm exec electron-builder --linux AppImage --publish never -c electron-builder.enterprise.yml "-c.extraMetadata.version=${DESKTOP_BUILD_VERSION}" || return
  verify_enterprise_package_layout linux x64
}

verify_enterprise_package_layout() {
  local platform="$1"
  local architecture="$2"
  local dist_directory="${3:-${APP_DIR}/dist-enterprise}"
  node "${APP_DIR}/scripts/verify-enterprise-package-layout.mjs" \
    --platform "${platform}" \
    --dist "${dist_directory}" \
    --arch "${architecture}" \
    --expected-version "${DESKTOP_BUILD_VERSION}"
}

verify_enterprise_windows_authenticode() {
  local dist_directory="${APP_DIR}/dist-enterprise-signed"
  node "${APP_DIR}/scripts/verify-enterprise-windows-authenticode.mjs" \
    --arch x64 \
    --dist "${dist_directory}" \
    --expected-version "${DESKTOP_BUILD_VERSION}"
}

case "${VARIANT}" in
  unpack|mac|mac-unsigned|mac-signed|win|linux)
    if [[ "${VARIANT}" == "linux" ]]; then
      require_linux_packaging_host
    fi
    release_timing_log "variant=${VARIANT} status=start"
    run_timed_phase "prepare_builtin_apps" prepare_builtin_apps
    run_timed_phase "prepare_packaged_daemon" prepare_packaged_daemon
    run_timed_phase "prepare_browser_mcp" prepare_browser_mcp
    run_timed_phase "prepare_claude_sdk_sidecar" prepare_claude_sdk_sidecar
    (
      cd "${APP_DIR}"
      run_timed_phase "resolve_desktop_build_version" resolve_desktop_build_version
      run_timed_phase "pnpm_build" run_pnpm_build
      run_timed_phase "prepare_desktop_dist" prepare_desktop_dist
      case "${VARIANT}" in
        unpack)
          run_timed_phase "electron_builder_unpack" run_electron_builder_unpack
          ;;
        mac|mac-unsigned)
          run_timed_phase "electron_builder_mac_unsigned" run_electron_builder_mac_unsigned
          ;;
        mac-signed)
          run_timed_phase "require_signed_macos_release_environment" require_signed_macos_release_environment
          run_timed_phase "electron_builder_mac_signed" run_electron_builder_mac_signed
          ;;
        win)
          run_timed_phase "electron_builder_win" run_electron_builder_win
          ;;
        linux)
          run_timed_phase "electron_builder_linux" run_electron_builder_linux
          ;;
      esac
    )
    release_timing_log "variant=${VARIANT} status=done"
    ;;
  enterprise-unpack|enterprise-linux|enterprise-mac-unsigned|enterprise-mac-signed|enterprise-win|enterprise-win-signed)
    release_timing_log "variant=${VARIANT} status=start"
    if [[ "${VARIANT}" == "enterprise-linux" ]]; then
      require_enterprise_linux_packaging_host
    fi
    require_enterprise_product_module
    if [[ "${VARIANT}" == "enterprise-mac-signed" ]]; then
      require_signed_macos_release_environment
      require_enterprise_signed_macos_policy
    fi
    if [[ "${VARIANT}" == "enterprise-win-signed" ]]; then
      require_enterprise_signed_product_module_policy
      require_enterprise_signed_windows_environment
    fi
    if [[ "${VARIANT}" == "enterprise-win" ]]; then
      clear_windows_signing_environment
    fi
    (
      acquire_enterprise_package_lock
      trap release_enterprise_package_lock EXIT
      cd "${APP_DIR}"
      run_timed_phase "resolve_desktop_build_version" resolve_desktop_build_version
      if [[ "${VARIANT}" == "enterprise-win-signed" ]]; then
        run_timed_phase "prepare_desktop_enterprise_signed_windows_outputs" prepare_desktop_enterprise_signed_windows_outputs
      else
        run_timed_phase "prepare_desktop_enterprise_outputs" prepare_desktop_enterprise_outputs
      fi
      run_timed_phase "pnpm_build" run_pnpm_build_enterprise
      case "${VARIANT}" in
        enterprise-unpack)
          run_timed_phase "electron_builder_enterprise_unpack" run_electron_builder_enterprise_unpack
          ;;
        enterprise-mac-unsigned)
          run_timed_phase "electron_builder_enterprise_mac_unsigned" run_electron_builder_enterprise_mac_unsigned
          ;;
        enterprise-mac-signed)
          run_timed_phase "electron_builder_enterprise_mac_signed" run_electron_builder_enterprise_mac_signed
          ;;
        enterprise-win)
          run_timed_phase "electron_builder_enterprise_win" run_electron_builder_enterprise_win
          ;;
        enterprise-win-signed)
          run_timed_phase "electron_builder_enterprise_win_signed" run_electron_builder_enterprise_win_signed
          ;;
        enterprise-linux)
          run_timed_phase "electron_builder_enterprise_linux" run_electron_builder_enterprise_linux
          ;;
      esac
    )
    release_timing_log "variant=${VARIANT} status=done"
    ;;
  *)
    echo "Usage: $0 <unpack|mac|mac-unsigned|mac-signed|win|linux|enterprise-unpack|enterprise-linux|enterprise-mac-unsigned|enterprise-mac-signed|enterprise-win|enterprise-win-signed>" >&2
    exit 1
    ;;
esac
