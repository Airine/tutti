# Desktop Layering

This document defines the layering rules for `apps/desktop`.

## Document Authority

This is the authoritative document for the durable directory shape and ownership model inside `apps/desktop`.

Other documents should stay shorter:

- [docs/architecture/project-structure.md](../architecture/project-structure.md) summarizes the desktop area at repository scope
- [apps/desktop/AGENTS.md](../../apps/desktop/AGENTS.md) gives execution rules for changes inside `apps/desktop`

If the durable desktop directory shape or ownership model changes, update this document first, then update the summaries that point to it.

## Purpose

The desktop app is an Electron shell around the selected `tuttid` business
backend: managed loopback in Local mode, or the public Gateway-backed runtime
seam in remote mode.

Its job is to provide:

- window lifecycle
- preload bridge exposure
- Electron and OS integration
- backend runtime selection
- Local daemon supervision

It must not become a second business layer.

## Current Layout

```text
apps/desktop/
  src/
    main/
    preload/
    renderer/
    shared/
```

Current concrete shape is still intentionally small:

- `main` contains bootstrap composition, backend runtime selection, Local daemon supervision, host access, transport, IPC, update, generated defaults, logging, and window modules
- `preload` has separate Local and Remote top-level entries plus restricted
  guest entries; Local retains native desktop capabilities while Remote is a
  self-contained Electron-sandbox bridge with no Node filesystem access
- `renderer` currently resolves workspace and Agent-only route views from one
  bundle and one `WorkspaceWindow` entry
- `renderer` organizes growing UI behavior as feature modules with service-owned state
- `shared` is used for narrow desktop-local contracts and i18n resources shared across main, preload, and renderer

The rules below describe both the current implementation and the allowed growth path.

## Recommended Ownership Shape

The desktop tree should be read by ownership, not as a checklist of required files.
Concrete filenames may evolve; preserve the responsibilities and dependency direction below.

```text
apps/desktop/src/
  main/
    daemon/
    generated/
    host/
    ipc/
    desktopAppLifecycle.ts
    desktopAppServices.ts
    desktopBackendRuntime.ts
    desktopRemoteBackendConfig.ts
    desktopDaemonRuntime.ts
    desktopHostServices.ts
    transport/
    update/
    windows/
  preload/
    entries/
    api/
  renderer/
    src/
      app/
        windows/
          workspace/
      features/
        <feature>/
          services/
            <feature>Service.interface.ts
            <feature>Types.ts
            register<Feature>Services.ts
            internal/
              adapters/
          ui/
      i18n/
      lib/
  shared/
    contracts/
    errors/
    i18n/
```

Reading rules:

- `main/host/*` owns host-side desktop capabilities such as file dialogs, workspace window handoff, and host-assisted workspace file access
- `main/desktopBackendRuntime.ts` owns the mode-aware Local/remote backend runtime contract and re-exports its stable config helpers; `main/desktopRemoteBackendConfig.ts` owns schema normalization, capability checks, defensive config copying, and the derived network policy; `main/desktopRemoteWebSocketTicket.ts` owns abortable ticket issuance, fixed rejection errors, and returned-URL validation
- `main/desktopDaemonRuntime.ts` owns the Local daemon endpoint, client, and managed-process runtime composition
- `main/desktopHostServices.ts` owns host-side service composition such as preferences, file dialogs, and workspace launch wiring
- `main/desktopAppServices.ts` composes the selected backend runtime, host services, and updater into the app-facing service set used by bootstrap
- `main/desktopAppLifecycle.ts` owns Electron application lifecycle event registration
- `main/windows/*` are Electron window shells, not business modules
- `main/windows/*` owns native window intents such as close and development reload shortcuts; renderer should respond to typed close requests instead of inferring native lifecycle from `beforeunload`
- `preload/entries/*` are capability-entry assembly points; Local and Remote
  must stay separate because their host and Electron sandbox capabilities are
  materially different
- `renderer/src/app/windows/*` owns renderer window composition; the current
  `workspace` entry serves both the full workspace and Agent-only route views
- `renderer/src/features/*` are reusable renderer feature modules
- `renderer/src/features/*/services/internal/**` is private implementation for the owning feature
- desktop business-facing capabilities should usually surface through `ipc/*` and `preload/api/*`
- `shared/contracts/*` is for stable desktop-local bridge contracts, not a general utility bucket
- `shared/errors/*` owns desktop-local error codes and non-Electron error classification shared across desktop layers
- `shared/i18n/*` owns desktop-local i18n resources, typed translation helpers, and app-level i18n-runtime composition shared across desktop layers

When adding or moving a desktop directory, update this ownership shape only when the new directory creates a durable boundary. Do not add every new implementation file to this document.

## Layer Responsibilities

## Desktop I18n Ownership Rule

Desktop i18n resources should be organized by ownership, not by where they are rendered.

Rules:

- keep desktop-owned product i18n resources in `src/shared/i18n/*`
- keep reusable package default i18n resources in the owning package instead of copying those strings into `apps/desktop`
- compose the renderer app-level i18n runtime from desktop-owned resources plus reusable package default i18n resources
- let host overrides win over package defaults during runtime merge
- keep user-facing error i18n resources under the desktop i18n layer, even when the error semantics originate from shared protocol clients

Current ownership model:

- `apps/desktop/src/shared/i18n/*` owns desktop launcher i18n resources, workspace host i18n resources, desktop workbench product i18n resources, and desktop error i18n resources
- reusable package defaults such as file-manager i18n resources and generic workbench window-chrome i18n resources stay in their owning `packages/*` modules
- `apps/desktop/src/renderer/src/i18n/index.tsx` merges desktop-owned i18n resources with package defaults into one app-level i18n runtime

Do not duplicate package default strings inside `apps/desktop/src/shared/i18n/*` unless the desktop app is intentionally taking ownership of that wording as a product override.

### `src/main`

`main` owns Electron-specific capabilities and the controlled bridge to `tuttid`.

Current responsibilities include:

- app bootstrap
- app-service composition
- window creation
- Local daemon start and stop
- transport endpoint resolution
- IPC registration
- desktop main-process logging
- desktop update integration
- generated desktop defaults consumption

`main` may:

- know Local managed-loopback backend details
- supervise Local `tuttid`
- call Electron-native APIs

`main` must not:

- implement business rules
- reinterpret business workflows
- hold complex business state that belongs in `tuttid`

If logic is not Electron-specific, it should usually move out of `apps/desktop`.

### Main Composition Rule

Keep `main` composition layered and explicit.

Preferred shape:

- `bootstrap.ts` coordinates startup order and top-level error handling
- `desktopAppServices.ts` assembles the service set that the app needs at runtime
- `desktopBackendRuntime.ts` defines the Local/remote runtime boundary and remote route-resolution seam
- `desktopRemoteBackendConfig.ts` keeps pure Remote config and network-policy validation out of the stateful runtime
- `desktopDaemonRuntime.ts` assembles managed-local-backend concerns
- `desktopHostServices.ts` assembles host-facing service concerns
- `desktopAppLifecycle.ts` registers Electron app lifecycle listeners
- `ipc/*` adapts typed host and runtime services into preload-facing handlers

Do not collapse these responsibilities back into one long bootstrap file once
the boundaries exist.

Lifecycle-specific rule:

- when Local desktop shutdown depends on daemon cleanup, `before-quit` should act
  as an async gate instead of firing cleanup and exiting immediately
- Local managed `tuttid` shutdown, listener-info cleanup, and similar teardown
  work should finish before the final app quit path resumes
- repeated `before-quit` events must remain prevented while cleanup is in
  progress; only the internally re-issued final quit may pass the gate
- lifecycle tests should cover the quit gate whenever Local desktop changes
  alter daemon-stop timing
- Remote `stop()` is an authorization/transport barrier, not OIDC logout. It
  must invalidate synchronously, release event/terminal resources and destroy
  Remote windows before waiting for asynchronous cleanup; routine quit must not
  delete or revoke the secure refresh credential
- Remote authorization cleanup must isolate every resource, window, session,
  and diagnostic failure; a throwing logger must never stop the remaining
  fail-closed cleanup sequence
- Remote partition cleanup must await connection shutdown before clearing
  browsing/auth/code/storage/cache data, and synchronous or asynchronous failure
  in one clear operation must not prevent later surfaces from being attempted
- explicit logout, refresh failure, assignment revocation, and routine quit may
  share the same idempotent runtime cleanup, but only explicit logout/revocation
  owns credential deletion or IdP/Gateway revoke calls
- register explicit logout/refresh work and the complete authorization-code
  exchange/late-credential cleanup before their first asynchronous step; make
  the final quit gate await that existing work, while waiting must not itself
  initiate logout
- keep interactive OIDC authorization and refresh mutually exclusive; require
  logout before direct reauthentication instead of silently replacing a stored
  refresh credential
- require the OIDC token client to expose a matching issuer/client/endpoint
  context and token-family revocation. Persist only the context-bound V2 state;
  delete V1/future/mismatched state without sending it to the current provider
- Remote runtime startup owns an abortable renderer-session bootstrap in main;
  its short-lived token and cleanup contract must never be projected through
  preload or moved into renderer business code
- an enterprise Electron entry must synchronously compose authentication from
  already-imported platform bindings and invoke the statically imported desktop
  bootstrap before its first await. Privileged protocol registration cannot be
  deferred through top-level await or a dynamic bootstrap import after Electron
  is ready
- Remote operational logging is discard-only in the public desktop and Remote
  renderer analytics is disabled; private audited telemetry is an explicit
  enterprise composition concern, not a fallback to Local logs or `/v1/track`

### Main IPC Rule

Keep `main/ipc/*` thin.

Preferred shape:

- `ipc/*` binds channel names to typed handlers
- `ipc/handle.ts` owns the shared `ipcMain.handle(...)->toDesktopIpcResult(...)` wrapper
- `main/host/*` owns host-side payload normalization, window broadcast, file dialog use, and other native side effects
- `main/update/*` owns updater-specific payload normalization and updater-facing access helpers
- `shared/contracts/*` may own the typed `channel -> payload/result` mapping used by both preload invoke helpers and main IPC registration

Do not grow `register*Ipc` files into ad hoc business or host orchestration
surfaces once a typed access/helper layer exists.

Normalization-specific rule:

- host access layers should return durable product-shaped values, not raw Electron dialog outputs
- updater access layers should validate the full preload contract instead of silently coercing unsupported fields
- examples include deriving a usable workspace name from selected local directories and rejecting unsupported update channel values at the access boundary

### `src/preload`

`preload` is the renderer-facing desktop SDK layer.

Current state:

- Local workspace and Agent windows use the full desktop preload
- Remote workspace and Agent windows use a dedicated self-contained preload
  under Electron `sandbox: true`
- Remote assignment previews use a second self-contained preload that installs
  export/input/watermark policy but exposes no `window.tutti` bridge
- restricted webview guests use their own self-contained preload entries

It should:

- expose typed APIs such as `window.tutti.runtime.getBackendConfig()`
- hide IPC channel names
- define capability surfaces per window when needed

It should not:

- expose a generic `invoke(channel, payload)` surface to renderer code
- own business orchestration
- know daemon endpoint details
- let a sandboxed Remote entry depend on relative Rollup chunks or Node
  filesystem/OS modules; the production build must fail if that entry is not
  self-contained

After changing the Remote preload or its window selection, run the production
desktop build followed by
`pnpm --filter @tutti-os/desktop test:remote-preload-smoke`. The smoke check
opens a real hidden sandboxed `BrowserWindow` against the built entry and
asserts the Remote runtime projection, watermark, absent Local bridges, and
clipboard/file-picker/file-host denials. Remote preloads must also suppress
context menus and keyboard file-input activation; main owns the separate
ordinary/device/display permission denial and disables OS spellcheck. The smoke
also loads the built no-bridge preview preload and verifies assignment
JavaScript sees neither Tutti nor Node.

For changes that span enterprise authentication, bootstrap ordering, Remote
runtime startup, the production renderer, assignment-session setup, or logout
cleanup, also run
`pnpm --filter @tutti-os/desktop test:enterprise-remote-client-smoke`. This
test-only isolated entry exercises the public composition in real Electron with
isolated state and emits a fixed-schema success summary plus canary-sanitized
logs/failure evidence under
`.tmp/enterprise-remote-client-smoke/evidence`. It is deliberately unpackaged:
the fixture opens the main-owned interactive preview WebContents and verifies
its separate partition, no-bridge preload, watermark, and logout cleanup. It
also verifies against real Electron that the fixed Enterprise crash-data policy
irreversibly denies `crashReporter.start()` and removes its isolated temporary
directory, and that display capture is denied by the Remote preview session.
Spellcheck is pinned by the pure window-preference test because Electron's
`getLastWebPreferences()` does not report that explicit false value. The smoke
does not intentionally crash Electron or inspect a native
minidump. Its schema-v4 loopback HTTPS/WSS fixture pins a public synthetic test
certificate only in the ephemeral workspace/preview sessions, proves real
Chromium CORS plus `Set-Cookie` delivery, real route/method filter denial, and
an initial WSS ticket handshake and replay denial. It also gives the production
renderer event-stream client a valid `ready` frame, closes its first subscribed
socket, and proves the client's automatic reconnect obtains a distinct
one-shot ticket and restores the subscription. The same smoke obtains an
assignment/session/sequence-bound terminal ticket through the production
preload/IPC/main path, exchanges adapter-shaped `input`, `resize`, and `output`
frames over real WSS, and proves URL replay denial. It does not exercise company
DNS, proxy, HTTP/2, public certificate trust, repeated-failure backoff timing,
production event or terminal-adapter semantics, or a runner, and it does not
prove a deployed Gateway, Keychain/DPAPI, signing, updating, VM, GitLab,
JuiceFS, or New API.

### `src/renderer`

`renderer` is a consumer of desktop capabilities.

Current state:

- renderer currently uses one React bundle and resolves window shells by startup view
- renderer window shells create window-scoped dependency containers and assemble features
- feature services own renderer-local state, commands, and preload adapters

It should:

- keep window shells under `renderer/src/app/windows/*`
- organize reusable product UI by feature where practical as the workspace interior grows
- keep feature UI under `renderer/src/features/<feature>/ui/*`
- keep feature service public surfaces under `renderer/src/features/<feature>/services/*`
- keep feature service implementation under `renderer/src/features/<feature>/services/internal/**`
- use `@tutti-os/infra/di` for renderer feature service tokens and window-scoped composition
- expose feature stores to UI as readonly state and mutate them only inside the owning service
- consume shared tokens, icons, and primitives from `@tutti-os/ui-system`
- prefer the `@tutti-os/ui-system` root export for runtime imports instead of reaching into package internals
- load `@tutti-os/ui-system/styles.css` once from the renderer style entrypoint
- call typed preload APIs
- consume a typed tuttid client created by renderer window or platform composition from preload-provided runtime config

It should not:

- import Electron APIs directly
- let feature UI or feature services construct daemon clients
- discover or derive daemon transport endpoints
- import another feature's `services/internal/**`
- mutate another module's feature store directly from UI
- recreate a second design system inside `apps/desktop`
- deep-import from `@tutti-os/ui-system` internal source files or per-file component paths

## Renderer Feature Rule

Renderer features are organized around a feature-owned service.

The preferred feature shape is:

```text
renderer/src/features/<feature>/
  index.ts
  services/
    <feature>Service.interface.ts
    <feature>Types.ts
    register<Feature>Services.ts
    internal/
      <feature>Service.ts
      <feature>Store.ts
      <feature>Model.ts
      adapters/
  ui/
    use<Feature>Service.ts
    <Feature>.tsx
```

Rules:

- `services/*.interface.ts` declares the DI token and public service interface.
- `services/*Types.ts` contains public state and view-facing types.
- `services/register*Services.ts` registers the feature service for a window container.
- `services/internal/**` contains concrete service, store, model, and adapters.
- `ui/*` subscribes to the feature service store and calls service commands.
- `index.ts` exports only the stable feature surface needed by window composition or other features.

Do not create empty template files. Add optional files such as `<feature>Dependencies.ts` only when a feature has real external dependencies that are not already represented by another public service interface.

## Renderer Data Flow Rule

Renderer features should keep the data layer, logic layer, and UI layer distinct.

Rules:

- feature services are the logic boundary for assembling commands, adapters, request flow, and side effects
- feature stores are the data boundary for UI-facing state
- reducers or equivalent pure transition helpers should own deterministic state changes when store mutations become non-trivial
- selectors should own derived render data, filtering, grouping, and presentation-ready projections
- UI should render from state-library snapshots (currently `valtio` store snapshots) and call service commands in response to user events

Do not push orchestration into React components just because the workflow starts from a click, route, or subscription. If the flow needs to combine preload APIs, daemon data, local state, derived flags, or cross-step error handling, it belongs behind the owning service and store contract.

## Renderer Store Rule

Renderer service stores are for UI responsiveness, not daemon-owned durable state.

Rules:

- the feature service owns the store and all mutations
- UI reads `service.store` through a reactive snapshot hook
- UI invokes service commands for writes and side effects
- public service interfaces should expose readonly store types
- concrete mutable stores should stay under `services/internal/**`

This keeps rendering responsive while preserving the service as the feature's logic and state authority.

### Workspace Agent Activity Source Of Truth

Workspace agent activity is a renderer feature-service concern, not an AgentGUI
or MessageCenter local store concern.

Rules:

- register one `WorkspaceAgentActivityService` in the workspace window
  container
- pass that service into AgentGUI, MessageCenter, and other workspace workbench
  contributions that need agent activity
- keep controller/cache ownership inside `WorkspaceAgentActivityService`
- use the shared business-event stream only as a live update signal
- reconcile session and message state through the normal `tuttid` HTTP client
  APIs, including message `afterVersion` reads after reconnect

Do not reintroduce a per-session SSE client, a workspace-scoped SSE client, or a
second renderer-side agent activity controller when a consumer can use
`WorkspaceAgentActivityService`.

## Renderer React Boundary Rule

Treat fewer `useEffect` calls as a core architecture constraint, not just a style preference.

React components should stay close to DOM concerns: render snapshots, handle DOM events, and subscribe to external state through the feature's UI hook. Feature-level data flow belongs in services, stores, reducers, and selectors.

React effects are escape hatches for synchronizing with real external systems such as browser APIs, timers, subscriptions, and imperative third-party widgets. They should not become the default place for feature orchestration, derived state, command sequencing, or cross-feature coordination.

When a component needs an effect to keep local state in sync with other state, prefer moving that flow into the owning service, reducer, selector, or a small subscription hook. UI event handlers should call service commands; they should not directly mutate stores or coordinate business workflows.

## Renderer Render Stability Rule

Treat render stability as a feature-boundary concern, not as a late micro-optimization pass.

The renderer is not a traditional React app where components are expected to absorb most orchestration and synchronization work. `tutti` prefers logic and view separation: services own commands and side effects, stores own UI-facing state, selectors own derived render data, and React stays focused on subscriptions, DOM events, and presentation.

Rules:

- in the desktop renderer, treat the renderer build's React Compiler pass as the default memoization baseline; do not cargo-cult `React.memo`, `useMemo`, or `useCallback` into every component
- reach for handwritten memoization only when it expresses a real cache boundary, stabilizes a known hot prop surface, or profiling shows the compiler and current structure are not enough
- split UI by ownership and update frequency; do not let one large container mix unrelated high-churn state such as text input, polling state, panel visibility, and broad workspace shells
- keep expensive projection work out of raw render paths; filtering, grouping, sorting, and presentation-ready view-model shaping should live in selectors or in narrowly-scoped memoized projections
- subscribe as narrowly as the rendered surface needs; broad store subscriptions inside large container components defeat the value of fine-grained state updates
- keep hot props stable across render boundaries when they feed large subtrees or repeated list rows; large object literals, action bags, and repeated inline handler creation should not be the default shape at those boundaries
- prefer explicit event handlers, selector inputs, reducer transitions, and service commands over effect-driven local-state synchronization
- use `startTransition` or `useDeferredValue` only for clearly non-urgent UI updates or known expensive derived renders when a feature intentionally trades immediacy for smoother interaction

Practical review questions:

- is this component doing orchestration, projection, and rendering at the same time
- would a small state change here force unrelated UI regions to re-render
- should this derived data move into a selector or service-owned projection instead of being recomputed during every render
- is this list or subtree receiving unstable object or function props that could be avoided by better boundaries
- is a `useEffect` compensating for state placement that should be fixed structurally instead

Avoid these renderer anti-patterns:

- giant top-level components that accumulate unrelated state domains and then fan that churn into large child trees
- expensive projection functions executed directly inside render without a selector boundary or a narrowly-scoped memoized projection
- large inline `labels`, `actions`, or similar object literals passed through hot component boundaries
- broad store subscriptions in large container components that only need a smaller derived slice
- list rows that recreate multiple inline handlers or helper objects on every parent render
- `useCallback` dependencies that point at unstable object properties instead of a stable command boundary
- defining helper components or heavy render helpers inside another component when they can be extracted or hoisted

Prefer fixing structure before adding defensive memoization. In this repository, a better service boundary, selector, store subscription, or component split is usually the right first move.

## Renderer DI Rule

Renderer DI is used for feature composition and replaceable capabilities.

Rules:

- use `@tutti-os/infra/di` for service tokens and window-scoped containers
- window shells create the container and register the features they compose
- feature services may depend on other public service interfaces or on feature-local adapters
- prefer explicit registration in `renderer/src/app/windows/*/create*Container.ts`
- do not use DI as a global service locator from arbitrary UI components
- do not import another feature's `services/internal/**`; use its public interface or feature `index.ts`

Feature-to-feature dependencies should be wired by the window composition layer unless a direct dependency on another feature's public service interface is intentionally part of the feature contract.

Renderer DI should distinguish feature services from host adapters:

- use `@I<Feature>Service` tokens for public feature services that other renderer features may depend on
- use `@I<Capability>Service` tokens for shared renderer capabilities that are host-agnostic and reusable across feature services, such as `INotificationService`
- pass external capabilities as explicit adapter or registration parameters when they are not renderer feature services, including `tuttid` clients, event-stream clients, preload host APIs, platform APIs, runtime APIs, browser APIs, and terminal command runners
- keep host-specific adaptation at the window composition or feature registration boundary, then inject public service dependencies through the DI container
- do not create thin DI wrapper services only to rename a preload or daemon client; add a service token only when there is a real renderer-owned contract or shared capability

Notification-specific rule:

- feature services that need user-visible feedback should depend on `INotificationService` instead of receiving ad hoc toast callbacks from the window shell
- UI-only feedback may stay in UI code when it is purely local presentation behavior, but repeated or cross-step notification logic should move behind the owning service
- actionable notifications should get a dedicated contract when needed instead of overloading the basic notification service with workflow-specific button semantics

The mechanical guard for private feature implementation imports is:

```sh
pnpm check:renderer-boundaries
```

The staged-file variant is:

```sh
pnpm check:renderer-boundaries:staged
```

Workspace Workbench is stricter than the generic renderer feature rule because
it is a product host adapter for shared Workbench packages. Its UI must use
public service or controller seams instead of importing
`workspace-workbench/services/internal/**`. See [Workbench](./workbench.md).

## Renderer Preload Access Rule

Treat `window.tutti` as a renderer composition-root input.

Rules:

- window container files under `renderer/src/app/windows/**/create*Container.ts` may read `window.tutti` to pass the typed preload API into feature registrations
- feature services should receive preload capabilities through explicit adapters created by their registration function
- feature UI, feature services, renderer libraries, and ordinary app files must not read `window.tutti` directly
- `renderer/src/global.d.ts` may declare `Window.tutti` for type support

The mechanical guard is part of:

```sh
pnpm check:renderer-boundaries
```

### `src/shared`

`shared` is intentionally narrow.

Only place code here when it is:

- stable
- clearly cross-cutting
- not strongly owned by `main`, `preload`, or `renderer`

Do not turn `shared` into a generic bucket for convenience extraction.

## Call Path Rule

Desktop feature calls should choose a path by responsibility and runtime mode:

```text
Local:      renderer -> managed localhost tuttid
Remote:     renderer -> Sandbox Gateway -> assignment tuttid
Both:       renderer -> preload -> IPC -> main native capability -> OS
Local only: renderer -> preload -> IPC -> main host-assisted flow -> tuttid and OS
```

This rule keeps the layers understandable:

- renderer stays focused on UI and business-facing backend calls
- preload stays focused on typed host capability exposure and runtime bootstrap metadata
- main stays focused on Electron, runtime selection, Local daemon supervision,
  native policy, local process integration, and narrow host-assisted flows

Ordinary business queries, mutations, and streams should use the typed
renderer-side `tuttid` client. Host capabilities such as file pickers, shell
open, updater, preferences, and window lifecycle should go through preload and
main. Flows that need both native host authority and daemon authority should
stay explicit and few. Existing host-assisted filesystem and shell flows are
Local capabilities unless a remote contract defines a safe assignment-scoped
equivalent.

## Transport Boundary Rule

`apps/desktop` treats transport as a `main` concern.

Rules:

- renderer must not derive backend endpoints, runtime mode, or lifecycle policy
  on its own
- preload may expose the minimum discriminated backend config renderer needs to
  talk to the managed Local backend or the remote Gateway
- renderer window/platform composition may construct the typed backend client
  from that preload-provided config before injecting it into feature services
- `main/desktopBackendRuntime.ts` owns mode-aware backend startup and stream URL
  resolution
- `main/desktopRemoteBackendConfig.ts` owns the exact Remote bootstrap config
  schema and the network policy projected from it
- only Local `main/transport` and `main/desktopDaemonRuntime.ts` own managed
  localhost endpoint discovery, token issuance, daemon fetch behavior, and
  daemon lifecycle
- public enterprise helpers in `main/enterprise` own PKCE session
  orchestration, safe-storage adaptation, bootstrap verification interfaces,
  minimum-version comparison, and the fail-closed Remote updater-state guard;
  they do not own company identity, signed feeds, installers, or update services
- a private enterprise main must use the synchronous Electron-runtime
  authentication factory and pass a statically imported `bootstrapDesktopApp`
  into `bootstrapEnterpriseDesktopApp`; this preserves Electron's pre-ready
  privileged-protocol phase
- remote config normalization in main is the only source for schema-v1 typed
  capability, watermark, and origin projection into preload and renderer
- company OIDC registration/endpoints and product construction, concrete
  authenticated/signed bootstrap, Gateway authorization, internal updating,
  and assignment lifecycle remain enterprise/private responsibilities; the
  public standard token/JWKS client is not a deployed identity integration
- capability-specific private Gateway schemas must enter through explicit
  main-process resolvers that return untrusted data for public normalization;
  do not add a public default route merely because a renderer DTO exists

This lets transport evolve without forcing feature rewrites.

## IPC Rules

IPC modules should stay thin.

They may:

- register handlers
- receive renderer calls
- forward requests into transport or native helpers

They should not:

- accumulate business orchestration layers by default
- become a second application service tier

If a deeper abstraction is needed later, add it only when complexity proves the need.

## Multi-Window Rule

Windows are shells, not separate products.

Current implementation:

- workspace and Agent-only forms are separate Electron windows created through
  the same workspace-window factory
- both resolve through one renderer bundle and the `WorkspaceWindow` renderer
  entry; `view=workspace` and `view=agent` select the presentation
- both select the preload for their runtime mode: Local uses the full bridge and
  Remote uses the restricted sandbox bridge

Preferred growth path:

- window-specific shells under renderer `app/`
- reusable feature domains under renderer `features/`
- separate preload entries only when capability or Electron sandbox boundaries
  differ, as they do between Local and Remote

That means:

- `renderer/src/app/windows/workspace` remains the current composition entry for
  workspace and Agent-only views
- future reusable product modules should grow under `renderer/src/features/*`
- a future dedicated launcher or dashboard would be a new explicit shell, not a
  current startup fallback
- do not split route views into separate renderer bundles unless capability
  boundaries truly diverge

Do not copy feature code per window unless the behavior truly diverges.
Do not split into separate preload entries or renderer bundles just because
multiple windows exist; split only when capability or sandbox boundaries become
materially different.

## Current Window Model

The current user-facing shell model is:

- ask the selected backend to resolve the startup workspace
- open that workspace in a workspace window
- fail startup resolution when the backend does not return a workspace
- allow a workspace window to open an Agent-only window for the same workspace

See [Desktop Windows](../architecture/desktop-windows.md) for the current window behavior and lifecycle model.

## Related Docs

- [Desktop Visual Language](./desktop-visual-language.md)
- [Desktop Transport](../architecture/desktop-transport.md)
- [Desktop Windows](../architecture/desktop-windows.md)
- [Logging](./logging.md)
- [Workbench](./workbench.md)

## Review Questions

When reviewing desktop changes, ask:

1. Does this logic belong to Electron, or does it belong to `tuttid`?
2. Is transport knowledge leaking upward into preload or renderer?
3. Is `main` acting as a thin bridge, or is it starting to accumulate business logic?
4. Is a new shared helper truly cross-cutting, or should it stay local to its layer?
5. Would this change make transport or window growth harder later?
6. Is React being used for rendering, DOM events, and subscriptions, or is `useEffect` becoming hidden feature orchestration?
