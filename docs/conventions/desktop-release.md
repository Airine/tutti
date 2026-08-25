# Desktop Release

This document defines the durable release conventions for the Tutti desktop app.

## Scope

Desktop releases for `apps/desktop` use three GitHub Release shapes:

- stable releases such as `v1.12.20`, which should become `Latest`
- release candidates such as `v1.12.19-rc.0`, which should remain `Pre-release`
- beta releases such as `v1.12.19-beta.0`, which should remain `Pre-release`

The current release flow intentionally includes:

- GitHub Release publishing
- signed and notarized macOS desktop artifacts
- local packaging commands for unsigned Windows and Linux artifacts
- Electron auto-update metadata
- release candidate (`rc`) prereleases
- beta prereleases for development-branch packaging
- Feishu release notification

The current release flow intentionally excludes:

- nightly releases
- S3 runtime artifacts

## Workflow Status

The desktop release workflow is currently soft-disabled.

`.github/workflows/desktop-release.yml` only runs release jobs when this repository variable is set:

```text
TUTTI_DESKTOP_RELEASE_WORKFLOW_ENABLED=true
```

When the variable is missing or set to any other value, the workflow may be triggered by GitHub, but the release jobs are skipped.

Use this switch when release infrastructure exists in the repository but should not publish artifacts yet.

## Release Workflow

The release workflow file is `.github/workflows/desktop-release.yml`.

Supported triggers:

- pushing a tag matching `v*`
- scheduled run at `20:16 UTC` every day (`04:16` Beijing time)
- manual `workflow_dispatch`

Supported manual modes:

- `patch_rc_release`: default manual mode, used for the usual next RC such as `1.12.21-rc.0` then `1.12.21-rc.1`
- `patch_beta_release`: resolve the next patch beta tag, publish it as an isolated development-branch prerelease, and keep it out of stable latest metadata
- `patch_release`: resolve the next patch stable tag and publish it
- `minor_release`: resolve the next minor stable tag and publish it
- `major_release`: resolve the next major stable tag and publish it
- `explicit_version_release`: publish an explicit release semver such as `0.1.0`, `0.1.0-beta.0`, `0.1.0-rc.0`, `1.13.0-rc.0`, or `2.0.0`
- `unsigned_dry_run`: build unsigned artifacts without publishing a GitHub Release

Manual RC and stable release modes (`patch_rc_release`, `patch_release`, `minor_release`, and `major_release`) are branch-gated before tag resolution or artifact builds:

- the workflow dispatch branch must be `main` or `release/*`
- if any remote `release/*` branch exists, stable releases must be dispatched from a `release/*` branch instead of `main`

Every manual release is bound to the selected workflow ref's commit at dispatch time. The optional `target_commitish` input is only a compatibility assertion: when supplied, it must be the exact full `github.sha` for that triggering ref. It cannot redirect signing or publishing to another branch, tag, or commit.

Less common RC bump shapes are still supported by the release resolver, but the manual workflow form intentionally keeps `minor_rc_release` and `major_rc_release` behind explicit version entry to reduce operator choice overload.

The release tag prefix is:

```text
v
```

The desktop package version is aligned from the release tag during CI.

Stable releases must use plain semver such as `1.12.20`.

Release candidates must use the `-rc.<n>` suffix, such as `1.12.19-rc.0`.

Beta builds must use the `-beta.<n>` suffix, such as `1.12.19-beta.0`.

Use beta for earlier development-branch packaging that should not affect RC validation or stable public downloads. Use RC for release-candidate validation after the team believes a stable release is close.

Do not introduce nightly-only desktop version suffixes. Use `beta` or `rc` prereleases instead when a build should be published ahead of the next stable release.

## Artifacts

Packaging is driven by:

```text
tools/scripts/build-desktop-package.sh
```

Before running `electron-builder`, the script builds `services/tuttid` and places the daemon under:

```text
apps/desktop/build/tuttid/
```

For macOS packages, the bundled `tuttid` daemon and `tutti` CLI must be universal binaries. Build both `darwin/arm64` and `darwin/amd64`, merge them with `lipo`, and verify the resulting binary contains `arm64` and `x86_64` slices before packaging.

Vendored Node runtimes that bring their own Mach-O binaries, such as `claude-sdk-sidecar`, must be compatible with Electron's universal merge. If the same packaged binary is copied into both the x64 and arm64 app bundles, cover that path with `build.mac.x64ArchFiles` so `@electron/universal` can skip `lipo` for the duplicate resource.

`electron-builder` then packages that daemon into the desktop app as:

```text
Contents/Resources/bin/tuttid
```

The application ASAR uses an explicit allowlist: the production `out/` bundle,
the transformed package metadata, and production dependencies pruned by
`electron-builder`. Source trees, tests, build/release scripts,
`dev-app-update.yml`, dot-env files, and source maps must not enter the packaged
application. Runtime packages must therefore stay in `dependencies`, not only
`devDependencies`. The daemon, CLI, Browser MCP, and Claude SDK sidecar remain
separate `extraResources` and are not part of the ASAR allowlist. The Claude
SDK sidecar vendor step must copy only runtime source files declared by its
package manifest; it must not copy colocated tests. Vendored resource filters
and the post-pack Node-module copy also remove test/spec files, source maps,
and dot-env files before distribution.

Packaged Electron binaries also flip production fuses: disable
`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, and Node inspector CLI activation;
enable cookie encryption and embedded ASAR integrity; and load application code
only from `app.asar`. Release validation must inspect the built executable, not
only the JSON configuration, whenever Electron or electron-builder changes.

The release workflow defaults the token to read-only. Tag reservation alone
gets `contents: write`; the macOS signing build remains read-only; and only the
publish job gets release write plus AWS OIDC permission. Notification gets
artifact read only. Do not move `id-token: write` or repository write access
back to the signing job.

Read-only build and notification checkouts set
`persist-credentials: false`. The publish job may keep its checkout credential
because it refreshes the stable tag, but it must not download executable tools
at runtime: use the AWS CLI supplied by the declared GitHub-hosted runner image
or fail closed.

Every third-party `uses:` entry in the sensitive desktop release workflow must
be pinned to the audited 40-hex commit from the Action's official repository.
Keep the intended major version as an inline comment, such as `# v6`; never use
a mutable major tag, branch, or `latest` reference in this workflow. Resolve and
review the official tag's current commit before deliberately updating a pin.

On Windows the package command targets x64 explicitly and cross-compiles both
Go binaries with `CGO_ENABLED=0 GOOS=windows GOARCH=amd64`; never rename a
host-format binary to `.exe`. The bundled daemon filename is `tuttid.exe`.
After compilation, parse both binaries' DOS, PE, COFF machine, and optional
headers and require AMD64 PE32+ before invoking `electron-builder`.
Sidecar vendoring is also target-aware: Windows packages must contain only
`claude-agent-sdk-win32-x64/claude.exe`, while macOS universal packages carry
both Darwin x64 and arm64 SDK binaries. Reject a package that contains a native
Claude dependency for the build host instead of the package target. Browser MCP
and Claude SDK production trees are installed with `npm ci` from committed
lockfile-v3 inputs whose exact npm-registry package/version URLs and SHA-512
integrities are validated before use. The installed package manifests must then
match their lock paths, names, versions, and runtime dependency/optional/peer
graph metadata; do not replace this with a mutable generated-manifest
`npm install`.
Universal macOS vendoring materializes each architecture in an isolated locked
install before copying the second native package into the final tree. Windows
invokes the npm command script through `ComSpec` with fixed arguments rather
than trying to execute a `.cmd` file directly. Immediately before
`electron-builder`, every package variant recreates `apps/desktop/dist`; never
allow a failed build to leave a previous installer beside a partially refreshed
unpacked tree that a later smoke could mistake for one coherent build.
Because npm versions may leave empty incompatible optional-package directories,
and Linux can materialize both glibc and musl variants, vendoring requires the
selected package's non-empty metadata and executable, prunes every other locked
Claude native package, and then validates the exact remaining target set.

The currently enabled public release workflow publishes only:

- macOS x64, arm64, and universal `.dmg`
- macOS x64, arm64, and universal `.zip`

The repository still exposes local Windows `.exe` and Linux `.AppImage` build
commands, but they are not release jobs or signed enterprise artifacts. Add
platform-native signing, install/update verification, and release integration
before documenting either as published output.

- update metadata such as `.yml` and `.blockmap`
- `SHA256SUMS.txt`

Release notes and Feishu notifications should point the primary macOS download at the universal `.dmg`. The x64 and arm64 artifacts remain attached to the GitHub Release for users or deployment tools that want an architecture-specific installer.

## Enterprise Remote Package Seam

Enterprise packages use a separate, fail-closed build path and never reuse the
Local packaging branch:

```bash
export TUTTI_ENTERPRISE_PRODUCT_MODULE=/absolute/path/to/company-product.ts
pnpm --filter @tutti-os/desktop build:enterprise:unpack
pnpm --filter @tutti-os/desktop build:enterprise:mac:unsigned
pnpm --filter @tutti-os/desktop build:enterprise:win
```

`enterprise-linux`, `enterprise-mac-signed`, and the corresponding package
scripts are also available. Signed Enterprise Windows packaging is a separate,
native-only variant rather than a signing side effect of the cross-build lane:

```powershell
$env:TUTTI_ENTERPRISE_PRODUCT_MODULE = "C:\absolute\company-product.ts"
$env:TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256 = "<pinned-lowercase-sha256>"
$env:WIN_CSC_LINK = "<private-pfx-input>"
$env:WIN_CSC_KEY_PASSWORD = "<secret>"
$env:TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1 = "<EXPECTED-UPPERCASE-SHA1>"
$env:TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT = "<exact-subject>"
pnpm --filter @tutti-os/desktop build:enterprise:win:signed
```

The signed variant fails unless the host is native Windows x64, requires every
pin above, ignores competing generic `CSC_*` inputs, and writes only to the
independent ignored `dist-enterprise-signed` root. Its dedicated builder overlay
forces code signing, uses SHA-256 with the fixed DigiCert RFC 3161 timestamp
service, keeps Windows update-signature verification enabled, and forces
`DEBUG`, `NODE_DEBUG`, and `RUST_LOG` empty in the electron-builder child
because dependency/runtime command tracing can expose certificate passwords.
The wrapper also passes present-but-empty generic `CSC_*` values (and all
signing values in the unsigned lane), so an optional `electron-builder.env`
cannot refill absent variables after the shell preflight. Never print, upload,
or commit `WIN_CSC_KEY_PASSWORD` or the private certificate contents. The
wrapper unsets both `WIN_CSC_*` values immediately after electron-builder
returns; layout and Authenticode verification receive only the public expected
signer pins. The product module is a build input, not a runtime environment
override. It must export a synchronous
`createEnterpriseDesktopComposition()` and return the complete private
OIDC/bootstrap/Gateway/updater composition. The public product main loads that
module inside an explicit rejection boundary, calls the fixed
`bootstrapEnterpriseDesktopApp` path, requires the declared `tutti-enterprise`
callback scheme, and reports only a fixed startup failure for module-load,
composition-factory, or bootstrap rejection. Native crashes and crash-dump
redaction still require private release validation. Module loading is bounded
to 15 seconds so a stalled top-level await fails closed, while the fixed asset
scheme is registered synchronously before that load. Because the module is
bundled into the ASAR, it must contain public endpoints/verification material
only—never client secrets or long-lived credentials.

`electron-builder.enterprise.yml` owns a separate `sh.tutti.enterprise` /
`Tutti Enterprise` identity, `TuttiEnterprise` executable, protocol
registration, native menu/about product name, and `dist-enterprise` output.
Enterprise variants build only the
fixed product main, production renderer, and self-contained workspace
`remote.cjs` plus no-bridge `remote-preview.cjs` preloads into an ignored,
separately cleaned `out-enterprise` root. Local builds
continue to use `out`, so stale or concurrent Local output cannot enter the
Enterprise ASAR. Enterprise variants skip builtin apps, the Local daemon and
CLI, Browser MCP, and the Claude SDK sidecar; the builder config has no Local
`extraResources`, public GitHub updater, or Local post-pack vendoring hook. An
Enterprise-only post-pack hook removes Electron's arbitrary/local macOS
transport allowances before signing. A compile-time edition resolver uses the
isolated renderer root for packaged window loading, request containment, and
asset resolution. The main build fails if Rollup reaches Local
daemon/CLI/updater fallbacks, Computer Use, local provider probing, Local
file/app/browser IPC, developer logs, workspace app guests, or static/dynamic
bare/`node:` `child_process`. Remote host composition supplies no local file
chooser and uses an explicit Remote-only IPC registry. The macOS config also
uses a dedicated entitlement set without `disable-library-validation` or
`get-task-allow`.

Linux x64, macOS, and Windows package variants run
`scripts/verify-enterprise-package-layout.mjs` after packaging. It parses the
ASAR without extracting it, requires the fixed package metadata and
`out-enterprise` main/renderer plus exactly the self-contained workspace and
no-bridge preview Remote preloads,
requires the fixed pre-private-module crash-reporter denial and temporary
crash-directory policy markers in the built main and parses its AST to require
the policy call before the private product-loader call,
scans every main, preload, and renderer JavaScript asset through an AST-backed
gate for fixed New API/provider, GitLab, JuiceFS, Vault, local-daemon, and
daemon-capability credential-channel markers plus private-key PEM headers,
rejects non-empty or malformed inline renderer script elements,
rejects Local output, local runtime resources, public update metadata,
unpacked/native modules, and sensitive file types, and verifies six Electron
fuses. The Linux x64 lane requires one exact executable ELF64 little-endian
x86-64 AppImage and independently checks the adjacent `linux-unpacked`
Enterprise executable and ASAR before applying the shared fuse/ASAR gates. It
additionally checks macOS bundle identity/protocol or Windows AMD64 PE and
installer blockmap structure. Critical product paths must not traverse
symlinks. The Windows resolver additionally requires a non-empty, regular
`win-unpacked/resources/elevate.exe` and returns only the exact absolute
installer, main-executable, and elevation-helper paths needed by the separate
signature verifier; it does not return certificate inputs or credentials. On
Windows, the product executable must be AMD64 PE32+, while electron-builder's
NSIS installer stub and elevation helper may be either their upstream i386
PE32 form or AMD64 PE32+; both bootstrap files are parsed as PE rather than
accepted by filename alone. On macOS the verifier also requires strict
code-signature validation,
the requested Mach-O architecture set and hardened runtime across the main
executable, four helpers, and Electron Framework. Main/helper executables must
carry the two explicit Electron JIT entitlements, and every checked code object
must omit debug/library-validation bypass entitlements. On Windows it validates
the installer PE stub architecture as well as the application executable. It
also matches macOS `ElectronAsarIntegrity` to the actual ASAR header and rejects
arbitrary loads, local-network allowances, and ATS exception domains. This is
layout evidence, not OIDC,
Gateway, installer execution, or runtime security evidence.
The credential-channel gate catches explicit static references such as known
environment/config names after bundling and ignores comments and longer
unrelated identifiers. It cannot recognize an arbitrary hardcoded secret,
computed marker construction, compromised dependency, or credential received
over a private protocol. The protected release pipeline must still run secret
and provenance scanning and the deployed acceptance suite must inspect process,
environment, filesystem, log, SQLite, and crash-dump surfaces.

After the signed native Windows build passes the same layout gate,
`verify-enterprise-windows-authenticode.mjs` checks the exact main executable,
elevation helper, and NSIS installer in that canonical order. Its internal
schema-v1 `enterprise-windows-authenticode` evidence requires `Valid` /
`Authenticode`, the exact expected signer SHA-1 and subject, Code Signing EKU,
a present timestamp certificate with Time Stamping EKU, and successful signer
and timestamp chain builds with zero chain-status entries for every artifact.
Normal stdout is deliberately reduced to the schema, scope, verified flag,
artifact count, and three roles; certificate metadata and PowerShell failures
must not be echoed into logs. The collector uses the canonical system Windows
PowerShell with a fixed system-module path and minimal environment, and its
150-second outer deadline covers the six bounded online chain builds rather
than aborting at less than their combined network budget.
The verifier resolves the five canonical package files itself, hashes the
main/elevation-helper/installer/ASAR/blockmap before layout inspection, and
requires identical hashes after Authenticode collection. Callers cannot supply
substitute artifact paths, and a supported concurrent package command is also
excluded by the outer workspace lock. The hashes remain internal and are not a
replacement for the private publisher's upload manifest.

The public verifier proves Windows trust, signer/timestamp certificates, EKUs,
and clean chains, while the checked builder configuration is the current proof
that signing requests SHA-256 and the fixed RFC 3161 endpoint. It does not yet
parse the PE CMS signer-digest OID or RFC 3161 unsigned attribute independently.
The private release pipeline must retain a structured CMS or trusted Windows
SDK attestation, bind the exact verified hashes to an upload allowlist, and
install/extract the NSIS package before treating its embedded payload as equal
to the adjacent `win-unpacked` tree.

The checked-in
`apps/desktop/test/fixtures/enterpriseProductModule.ts` fixture deliberately
throws and is only for compile/package validation. A package built with it is
not a usable Enterprise client. Real signed/authenticated bootstrap, internal updater,
company identity configuration, signing/notarization, and deployed platform
tests remain private release inputs. Local package commands and output remain
unchanged. `apps/desktop/out-enterprise`, `apps/desktop/dist-enterprise`, and
`apps/desktop/dist-enterprise-signed` are ignored generated directories that
can contain the private product module;
never commit them or present a fixture-built artifact as public release
evidence. The signed-mac command requires an externally pinned entry-module
SHA-256 and expected TeamIdentifier, then rechecks all three app bundles, but
the private pipeline must still pin the exact certificate and validate
notarization/stapling. The ordinary Windows variant remains public POSIX-host
cross-build layout evidence only. The independent signed variant is a public
native signing and certificate-validation seam, not a public production release
workflow: the company pipeline must still provide the private product and
certificate, protect signing access, retain approved evidence, and validate
NSIS install/uninstall, signed update and rollback, SmartScreen reputation,
DPAPI/DACL/reparse-point behavior, and real OIDC/Gateway runtime behavior.
The current PFX path also causes electron-builder/signing tools to hold the
password in process environment/arguments. Run it only on an ephemeral,
single-task Windows signer with protected process telemetry and cleanup; a
production pipeline should prefer a certificate-store, HSM, or managed signing
service that does not hand the PFX password to electron-builder.

All supported Enterprise package variants take the same repository-local
`.tmp/desktop-enterprise-package.lock` before resolving the version, clearing
outputs, compiling, packaging, or verifying. This serializes the shared
`out-enterprise` compile root, so an unsigned build cannot replace it while a
signed build is packaging. Do not bypass `build-desktop-package.sh` in a
release pipeline or run two direct Enterprise Vite builds against one checkout.

## Windows Local Package Smoke

`.github/workflows/desktop-windows-package-smoke.yml` is an independent,
read-only `windows-latest` lane for relevant pull requests and manual runs. It
builds the unsigned x64 NSIS Local package, verifies updater metadata against
the installer bytes and the exact four-field Tutti Local GitHub updater
configuration/version, rejects every additional endpoint/auth option, parses
the gzip blockmap and requires its chunks to cover the installer, and requires
AMD64 PE32+ for `Tutti.exe`, `tuttid.exe`,
the `tutti` CLI, and the target-aware Claude win32-x64 executable. It rejects
Darwin/Linux Claude platform packages, forbidden runtime test/source-map/env
files, unexpected ASAR unpacking, runtime manifest/lock version drift, and
signed artifacts in this explicitly unsigned lane. The validated dist,
installer, and evidence paths reject symbolic-link/reparse indirection before
the smoke reads, writes, or recursively cleans them. Before desktop startup it
also runs bounded native probes for `tutti.exe --help`, `claude.exe --version`,
the Browser MCP help entry, and a Node 24 TypeScript import of the packaged
Claude SDK sidecar source and its imports.

The smoke first proves the unpacked executable rejects a remote-debugging
switch and a forged Remote watermark argument. It then starts `win-unpacked`
with isolated user/state paths below an OS temporary directory, an ephemeral
loopback daemon port, and analytics disabled. The runtime stays outside the
evidence root and passes only after authenticated Local daemon health returns
the exact `tuttid`/`ok` JSON contract, a descendant Electron renderer process is
observed, and both remain healthy through a one-second stabilization recheck.
Every bounded runtime probe cleans up its spawned process tree. Desktop cleanup
snapshots and kills the tracked process tree, verifies the tracked descendants
are gone, and then deletes the temporary runtime tree. CI uploads
only the fixed sanitized
`smoke.log` and `summary.json` evidence files, plus the intended package/update
artifacts; it must never recursively upload runtime state or the daemon listener
credential. The machine-readable summary uses scope
`public-local-windows-package-smoke`.

This check does not run NSIS install/uninstall, Authenticode/timestamp/
SmartScreen, signed updating, DPAPI/DACL/reparse-point hardening, Windows ARM64,
or any OIDC/Gateway/VM/runner/tenant-isolation path. It is a Tutti Local package
check, not an Enterprise client, Windows release, or production security gate.

## Linux Package Smoke

`.github/workflows/desktop-linux-package-smoke.yml` is an independent,
read-only CI lane for relevant pull requests and manual runs. It builds the
unsigned Linux AppImage, extracts it without relying on FUSE, verifies the
AppImage and bundled Go executables are ELF files, checks the ASAR plus Browser
MCP and Claude SDK sidecar entries, and first proves the packaged executable
fails closed when launched with a Chromium remote-debugging switch or a forged
Remote watermark product argument. It then starts the extracted Local desktop
under Xvfb with a temporary home and state root. The probe passes only after
both hostile launches are rejected, an authenticated request to the bundled
`tuttid` health endpoint succeeds, and an Electron renderer process is present.
Its uploaded evidence contains the AppImage, SHA-256 checksum, a sanitized
bounded log, and a machine-readable summary; daemon listener credentials and
temporary state are not uploaded.

Local Linux packaging is native-host-only. `build-desktop-package.sh linux`
must reject a non-Linux host before generating builtin apps, Go binaries,
vendored runtimes, or desktop output. The Local package embeds `tuttid` and the
CLI, so using the host Go defaults while electron-builder targets Linux can
otherwise produce a misleading AppImage whose outer shell is Linux but whose
service binaries are Darwin. Build the artifact on Linux and retain the ELF
checks in the package smoke.

This lane does not publish a Linux release, validate signing or auto-update,
or prove VDI, KasmVNC/noVNC, VM/KubeVirt, nested-Docker, egress, credential, or
tenant-isolation controls. Keep those deployment and security acceptance gates
separate.

`tools/vdi-poc` is that separate Phase 1 experience fixture. It consumes one
already-built AppImage without changing release metadata or publishing it, and
rejects any artifact that is not ELF64 little-endian x86-64 before extraction.
Its Kasm/rootless-Docker evidence remains under `.tmp/vdi-poc`. The separate
manual recorder accepts no free-form notes and binds the closed reviewer
verdicts to the successful automated summary hash, but is not an attestation of
those assertions or VM destruction. A passing Linux
package-smoke lane does not imply the VDI fixture built or ran; conversely, a
VDI PoC result is not release, signing, update, KubeVirt, or production
isolation evidence.

## Auto Update

The desktop app uses `electron-updater` and GitHub Releases as the update source.

Current updater behavior:

- stable packages default to the stable release channel
- RC packages default to the `rc` release channel when no stored preference exists
- `rc` release channel is available as an internal opt-in from developer settings
- beta release artifacts can be published independently, but beta auto-update is not exposed in developer settings yet
- packaged builds only
- default policy is `prompt`
- scheduled update check interval is three hours
- macOS update checks are disabled for unsupported unsigned or ad-hoc bundles
- packaged macOS builds launched from `/Volumes` must stop before the main
  desktop services start, prompt the user to move Tutti to `/Applications`, and
  quit if the user declines or the automatic move cannot complete
- macOS update installs must let `quitAndInstall()` trigger the app quit, then
  use the desktop `before-quit` gate to stop managed `tuttid`, destroy windows,
  and allow the app process to exit before Squirrel.Mac replaces the bundle

Channel meanings:

- `stable`: maps to electron-updater `channel="latest"` with `allowPrerelease=false`
- `rc`: maps to electron-updater `channel="rc"` with `allowPrerelease=true`
- `beta`: reserved for beta prerelease artifacts such as `v1.12.19-beta.0`; expose it in developer settings only if the team decides beta users should auto-update between beta builds

When no desktop preference has been stored yet, the initial update channel follows the package version: plain stable versions use `stable`, `-rc.N` versions use `rc`, and `-beta.N` versions still use `stable` until beta auto-update is explicitly exposed. Existing stored `rc` defaults from older stable builds are migrated back to `stable` once. After that migration, users who explicitly select `rc` in developer settings keep that preference.

Prerelease auto-update depends on both release shape and update metadata:

- RC tags must use semver prerelease shape, such as `v1.12.21-rc.1`
- beta tags must use semver prerelease shape, such as `v1.12.21-beta.1`
- desktop minimum-version and prefixed-release comparison accepts only
  canonical, safe-integer numeric identifiers (no leading zeroes) and compares
  nonnumeric prerelease identifiers with case-sensitive ASCII ordering; do not
  use locale-aware comparison for this security gate
- RC GitHub Releases must remain `Pre-release` and must not become GitHub `Latest`
- beta GitHub Releases must remain `Pre-release` and must not become GitHub `Latest`
- prerelease build artifacts must include channel updater metadata such as `rc-mac.yml` or `beta-mac.yml`; the release workflow materializes `${channel}-mac.yml` from the generated macOS updater metadata before uploading prerelease artifacts

macOS auto-update metadata must keep x64, arm64, and universal zip entries in `latest-mac.yml` and prerelease channel equivalents such as `rc-mac.yml` or `beta-mac.yml`. The file names must include `${arch}` so `electron-updater` can distinguish `mac-x64`, `mac-arm64`, and `mac-universal` assets.

For automatic updates, electron-updater should download the same-architecture zip first: Intel Macs use `mac-x64.zip`, Apple Silicon Macs use `mac-arm64.zip`, and `mac-universal.zip` remains a fallback and the primary manual download. Do not make universal the only auto-update zip while architecture-specific packages exist.

Policy meanings:

- `off`: update checks are disabled
- `prompt`: check for updates and let the user choose when to download and restart
- `auto`: download automatically and install on app quit

Renderer update copy must stay in the desktop i18n resources.

## Feishu Notification

Release notification is handled by:

```text
apps/desktop/scripts/send-release-feishu-card.mjs
```

After a successful publish, the workflow sends a Feishu card when:

- `notify_feishu` is true
- the `FEISHU_RELEASE_WEBHOOK_URL` secret is configured

If the webhook secret is missing, the workflow skips notification instead of failing the release.

The card links to available macOS, Windows, Linux, GitHub Release, and workflow run URLs.

When `TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL` is configured, the download buttons prefer the mirrored release asset base URL instead of GitHub asset URLs. If the explicit base URL is absent but S3 mirroring is configured, the workflow falls back to the S3 accelerate base URL.

After a successful mirrored upload, the workflow also upserts a managed `Direct Downloads` section into the GitHub Release body so the release description matches the Feishu direct links.

After every published desktop release, including RC and beta releases, the workflow refreshes a floating GitHub Release named `stable`. This release is a navigation alias for the current concrete stable version, such as `v1.12.20`, so GitHub's Releases page opens with the stable entry before newer prereleases. The alias must be recreated with `--latest=false`, and the concrete stable version release must remain the GitHub `Latest` release.
The `stable` tag must be refreshed as a lightweight tag pointing directly at the concrete stable release commit. Do not create an annotated `stable` tag: annotated tags require a configured Git committer identity on the runner and do not match the `stable` tag shape used by upstream projects such as n8n. Refresh the tag before deleting and recreating the floating `stable` GitHub Release, and do not use `gh release delete --cleanup-tag`; a failed release recreation must not leave the alias tag missing.

Stable mirrored desktop releases also write mutable `latest.json` metadata at the release asset prefix root. That file lists the current stable desktop release tag, version, channel, preferred downloads, and CloudFront/static URLs for every uploaded asset:

```text
https://<asset-base-url>/latest.json
```

The prefix-root `latest.json` is a public stable contract. Release candidates and beta builds may upload immutable assets under their tag directory, but they must not update the prefix-root `latest.json`.

Prerelease builds may also update channel-scoped latest metadata:

```text
https://<asset-base-url>/channels/preview/latest.json
https://<asset-base-url>/channels/rc/latest.json
https://<asset-base-url>/channels/beta/latest.json
```

`preview` is the user-facing name for the RC channel. RC releases write both `channels/preview/latest.json` and `channels/rc/latest.json`. Beta releases write only `channels/beta/latest.json`.

The `latest.json` metadata must include stable-identifying fields:

- `channel: "stable"`
- `prerelease: false`
- a plain semver `version`, without `-rc` or `-beta`
- a stable `tag`, such as `v1.12.20`
- `preferredDownloads.macosUniversalDmg`

External download workers should treat these fields as a fail-closed contract. If the metadata is missing, malformed, or points at an RC or beta tag, the worker must not return that package as the public download.

The download worker may expose `channel=preview` and `channel=beta` query parameters for internal links. Missing `channel` must default to `stable`. `channel=preview` must read RC metadata only; it must not fall back to beta.

The `tutti-desktop-download` Worker is currently maintained directly in the Cloudflare Dashboard production editor, not in this repository. Update the production Worker there and keep this document aligned with the public contract.

The Worker supports:

```text
/desktop/download?platform=macos&arch=universal&format=dmg
/desktop/download?channel=stable&platform=macos&arch=universal&format=dmg
/desktop/download?channel=preview&platform=macos&arch=universal&format=dmg
/desktop/download?channel=beta&platform=macos&arch=universal&format=dmg
```

Stable mirrored releases also update the aggregate changelog feed:

```text
https://<asset-base-url>/changelog.json
```

`changelog.json` is updated only for stable releases. RC and beta builds can still generate per-run summaries for Feishu and GitHub Release notes, but they should not appear on the public changelog feed unless that policy is changed explicitly.

## Release Summaries

The desktop release workflow generates `release-summary.json` for every published desktop release.

Summary generation is best-effort:

- if `AGNES_API_KEY` is configured, the workflow asks Agnes to summarize commits and diff stats
- if the key is missing, the API fails, or the response is invalid, the workflow falls back to a deterministic commit-based summary

The summary is used to:

- upsert a managed English `Release Summary` section into the GitHub Release body
- enrich the Feishu release card with the Chinese summary when Feishu notification is enabled
- update `changelog.json` for stable releases

Do not commit real model API keys. Configure `AGNES_API_KEY` as a GitHub secret.

## Required Secrets

Signed macOS releases require:

- `MACOS_CSC_LINK`
- `MACOS_CSC_KEY_PASSWORD`

They also require exactly one complete Apple notarization credential mode:

- App Store Connect API key: `APPLE_API_KEY` (the local `.p8` path), `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`. The public CI workflow materializes `APPLE_API_KEY` from the `APPLE_API_KEY_P8_BASE64` secret.
- Apple ID: `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`.
- Keychain profile: `APPLE_KEYCHAIN_PROFILE`.

Partial, blank, or multiple notarization credential modes fail the DMG notarization hook before `notarytool` runs. Signed CI releases currently use the API-key mode.

Feishu notification requires:

- `FEISHU_RELEASE_WEBHOOK_URL`

`GITHUB_TOKEN` is provided by GitHub Actions.

## Optional Release Asset Mirror

Desktop release assets can optionally be mirrored to AWS S3 and exposed through CloudFront or another static base URL.

Repository variables:

- `AWS_REGION`
- `TUTTI_ARTIFACTS_AWS_ROLE_ARN`
- `TUTTI_DESKTOP_RELEASE_ASSETS_S3_BUCKET`
- `TUTTI_DESKTOP_RELEASE_ASSETS_S3_PREFIX`
- `TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL`

Recommended setup:

- set `TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL` to the CloudFront distribution path, such as `https://d111111abcdef8.cloudfront.net/desktop-release-assets`
- keep the S3 bucket and prefix configured so the workflow can upload mirrored assets

If `TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL` is omitted, the workflow falls back to:

```text
https://<bucket>.s3-accelerate.amazonaws.com/<prefix>
```

## Local Validation

Before changing release infrastructure, run the narrowest useful checks first, then broaden.

Useful commands:

```bash
pnpm --filter @tutti-os/desktop build
pnpm --filter @tutti-os/desktop build:unpack
pnpm check:full
```

Use `build:unpack` to verify that the Electron bundle can be assembled locally and that `tuttid` is present under the packaged app resources.

## Operational Notes

Stable releases should remain the only builds that claim the GitHub `Latest` slot.

Release candidates and beta builds should always publish as GitHub prereleases and must not replace the current stable `Latest` release.

Workspace app runtime artifacts are a separate release surface owned by [Workspace App Runtime](./workspace-app-runtime.md). Do not publish or rebuild those artifacts from the desktop release workflow.

When changing desktop release behavior, update this document in the same change.
