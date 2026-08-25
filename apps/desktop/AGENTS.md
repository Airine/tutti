# AGENTS.md

## Scope

This file applies to `apps/desktop/*`.

`apps/desktop` owns:

- Electron main-process lifecycle
- preload bridge and IPC exposure
- renderer UI
- native desktop integration
- backend runtime selection and, in Local mode, starting, monitoring, and
  reconnecting to managed `tuttid`

`apps/desktop` must not become a second business core.

## Setup commands

- Start desktop development: `pnpm --filter @tutti-os/desktop dev`
- Build desktop: `pnpm --filter @tutti-os/desktop build`
- Typecheck desktop: `pnpm --filter @tutti-os/desktop typecheck`

## Directory guide

- `src/main/*`: Electron main-process code, including transport, host access, IPC, update, logging, and window creation
  Current composition is layered through `bootstrap.ts`, `desktopAppServices.ts`, `desktopBackendRuntime.ts`, the Local-only `desktopDaemonRuntime.ts`, `desktopHostServices.ts`, and `desktopAppLifecycle.ts`.
- `src/preload/*`: safe bridge surface exposed to the renderer
- `src/renderer/src/app/windows/*`: renderer window composition shells
- `src/renderer/src/features/*`: reusable renderer feature modules; `services/internal/**` stays private to the owning feature
- `src/shared/*`: desktop-local contracts, shared error helpers, and i18n resources shared across main, preload, and renderer

The authoritative desktop directory shape lives in [docs/conventions/desktop-layering.md](../../docs/conventions/desktop-layering.md). Keep this file focused on change-time rules and checks rather than repeating the full structure spec.

Current naming guidance:

- use `workspaceWindow` for the primary in-workspace shell window
- use `agentWindow` for the detached Agent-only window
- prefer the current `view=workspace` and `view=agent` route names over vague
  names such as `main`

## Action rules

- keep business rules out of renderer, preload, and main-process code
- prefer calling the typed business client for the selected endpoint (Local
  `tuttid` or the remote Gateway) or desktop IPC adapters instead of
  re-implementing workflows in Electron
- keep preload surfaces narrow and explicit
- keep webview guest preload entries self-contained at runtime. Avoid runtime imports from shared contracts or helpers in `src/preload/entries/browserNodeGuest.ts`, `src/preload/entries/workspaceApp.ts`, and directly imported guest-preload helpers unless the build output proves they are inlined. `import type` is fine.
- keep Electron-only concerns in `src/main/*` and renderer window composition under `src/renderer/src/app/windows/*`
- keep Local managed-daemon shutdown deterministic; when Local quit flow
  depends on daemon cleanup, gate app exit instead of firing cleanup in the
  background
- keep renderer feature logic in feature-local services; services assemble commands, adapters, request flow, and side effects
- treat `window.tutti` as a renderer window-composition input; feature UI and feature services must not read it directly
- render UI from state-library snapshots and selectors; React handles DOM events, subscriptions, and rendering rather than feature orchestration
- treat fewer `useEffect` calls as an architecture constraint; move feature data flow into services, stores, reducers, or selectors when possible
- do not import another feature's `services/internal/**`
- do not mutate feature stores outside their owning service
- route desktop-owned user-visible copy through `src/shared/i18n`; this includes renderer product text, Electron dialog labels, status copy, empty states, host-owned workbench text, and user-facing error messages
- keep reusable package default i18n resources with the owning package; the renderer app-level i18n runtime should merge package defaults with desktop-owned resources instead of copying package strings back into `src/shared/i18n`
- prefer consuming shared visuals from `@tutti-os/ui-system` instead of growing a second token or primitive layer in renderer
- use `@tutti-os/ui-system` components wherever practical for renderer React UI, especially components under `src/renderer/src/features/*/ui`
- load `@tutti-os/ui-system/styles.css` once from the renderer style entrypoint rather than per component
- if a dedicated launcher surface is introduced later, keep it lighter and more
  welcoming, while workspace surfaces stay denser and more workbench-like

## Testing defaults

- Run `pnpm --filter @tutti-os/desktop typecheck`
- Run `pnpm --filter @tutti-os/desktop test` when changing lifecycle, host access, or update-access helpers
- Run `pnpm check:electron-runtime-boundaries` for Electron `main`/`preload` runtime import changes or shared package-import changes that can affect those execution paths
- Run `pnpm check:i18n` for renderer UI text, Electron dialog labels, empty states, status copy, or user-facing error messages
- Run `pnpm --filter @tutti-os/desktop build` for desktop-facing behavior changes
- For webview guest preload changes, verify the build succeeds with the self-contained guest preload guard and that guest preload output does not contain relative chunk requires such as `require("./ipc-*.cjs")`
- For Remote preload or Remote window-selection changes, build first and run `pnpm --filter @tutti-os/desktop test:remote-preload-smoke`; the built `remote.cjs` and no-bridge `remote-preview.cjs` must stay self-contained and load under Electron `sandbox: true`
- For enterprise bootstrap, OIDC, Remote runtime composition, assignment-session, event-stream reconnect, terminal ticket/WSS, authoritative API-401 invalidation, or logout cleanup changes, also run `pnpm --filter @tutti-os/desktop test:enterprise-remote-client-smoke`; this is an unpackaged public client-composition fixture with a loopback-only HTTPS/WSS server and a pinned public test certificate. It proves one automatic fresh-ticket reconnect/restored subscription, one bidirectional terminal-frame exchange/replay denial, and synchronous window/session/ticket cleanup plus server-observed closure of the live event-stream socket after a real permitted current-assignment API `401`, not repeated-failure backoff timing, deployed offboarding, production Gateway/terminal-adapter/public-trust behavior, runner execution, or signed-installer evidence
- For the Enterprise product entry or packaging seam, build with an explicit platform-absolute `TUTTI_ENTERPRISE_PRODUCT_MODULE` and run `pnpm --filter @tutti-os/desktop build:enterprise:unpack`; Linux x64, macOS, and Windows package variants automatically run `scripts/verify-enterprise-package-layout.mjs` against the isolated `out-enterprise`/`dist-enterprise` output, fixed identity, ASAR, the workspace and no-bridge preview Remote preloads, fuses, absence of Local privileged resources/inline renderer scripts, and absence of fixed service/daemon credential-channel markers from runtime JavaScript. Linux additionally requires one exact executable ELF64 x86-64 AppImage plus its `linux-unpacked` executable; macOS and Windows retain their native identity/signature or PE/blockmap checks. The public fixture module is compile/package evidence only, not a deployable company client, and the marker gate is not a general secret scanner.
- The fixed Enterprise product main installs the crash-data policy before importing the private product module. Do not start or replace Electron/process `crashReporter`, and keep the package verifier's crash-policy markers and real-Electron smoke aligned with that invariant.
- Keep Remote workspace and preview sessions on the shared fail-closed
  permission policy: ordinary permissions, HID/USB/serial device grants, and
  display capture (including the macOS system picker bypass) must all be
  denied. Remote windows also keep spellcheck, native/page context menus, and
  keyboard activation of local file inputs disabled; do not rely only on
  hidden renderer controls.
- For the independent signed Enterprise Windows variant, use `pnpm --filter @tutti-os/desktop build:enterprise:win:signed` only on native Windows x64 with the pinned product-module digest, private `WIN_CSC_*` certificate input, and exact expected signer SHA-1/subject. Its ignored `dist-enterprise-signed` output must pass the ordinary layout verifier plus Authenticode checks for the main executable, `resources/elevate.exe`, and installer. Never log the certificate password or treat this public signing seam as install/update/SmartScreen or production-release evidence.
- For Windows packaging or target-native runtime vendoring changes, run `node --test tools/scripts/desktop-release-config.test.mjs tools/scripts/desktop-windows-package-smoke.test.mjs tools/scripts/enterprise-desktop-package-layout.test.mjs tools/scripts/enterprise-windows-authenticode.test.mjs`; the native `pnpm --filter @tutti-os/desktop build:win && pnpm smoke:desktop-windows-package` lane is unsigned Tutti Local evidence, not an Enterprise release
- If a change affects `@tutti-os/ui-system` consumption or renderer import shape, also run `pnpm check:ui-boundaries`
- If a change affects renderer feature structure or imports, also run `pnpm check:renderer-boundaries`
- If a change affects daemon interaction, also run the relevant `services/tuttid` checks

## Related docs

- [docs/conventions/README.md](../../docs/conventions/README.md)
- [docs/conventions/desktop-layering.md](../../docs/conventions/desktop-layering.md)
- [docs/conventions/desktop-visual-language.md](../../docs/conventions/desktop-visual-language.md)
- [docs/architecture/desktop-transport.md](../../docs/architecture/desktop-transport.md)
- [docs/architecture/desktop-windows.md](../../docs/architecture/desktop-windows.md)
- [docs/conventions/logging.md](../../docs/conventions/logging.md)
- [docs/conventions/tuttid-layering.md](../../docs/conventions/tuttid-layering.md)
- [packages/ui/system/ui-system.md](../../packages/ui/system/ui-system.md)
