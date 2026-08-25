# Workspace Terminal

Reusable terminal node contracts and shared frontend surface for Tutti
workspace hosts.

The package owns host-agnostic terminal semantics. Hosts own concrete process
launching, daemon clients, VM routing, Electron bridges, product copy, and
durable terminal storage.

See `docs/architecture/workspace-terminal.md` for the migration plan and
package boundary.

## Internal Layering

The shared terminal surface is intentionally split into narrow layers:

- `src/core/sessionController.ts`
  Owns terminal session orchestration. It composes recovery, state storage,
  input queueing, and transport lifetime, but should stay thin. Failed/exited
  sessions are permanently input-gated; transient write failures retain their
  queued input while generation-safe automatic recovery retries with bounded
  exponential backoff. Ready-state writes and recovery flushes share one
  serialized queue drain, so a late failure cannot let newer input overtake the
  failed entry. Releasing the last owner cancels pending retry work.
- `src/core/sessionControllerStore.ts`
  Owns in-memory terminal session state such as `rawOutput`, `inputReady`, and
  `surfaceError`.
- `src/core/sessionControllerRecovery.ts`
  Owns `snapshot -> attach -> replay` recovery semantics and transport event
  hydration. Authoritative byte frames are deduplicated by sequence, and replay
  gaps or detach events invalidate stale hydration generations before a fresh
  attempt. Every recovery that needs a new stream re-enters
  `TerminalTransport.attach(...)`, so hosts that use short-lived stream tickets
  must mint them inside `attach` rather than cache them in the shared
  controller.
- `src/core/sessionDiagnostics.ts`
  Owns diagnostic event shaping so core and react layers do not scatter event
  names and payload shapes.
- `src/react/terminalSurfaceRuntime.ts`
  Owns xterm wiring, buffered terminal writes, screen-cache restore/persist,
  resize observation, and host-agnostic terminal view behavior. Without a
  string output transform it writes transport `Uint8Array` chunks directly so
  xterm can preserve UTF-8 decoder state across frames.
- `src/react/TerminalSurface.tsx`
  Owns composition only. It should bind hooks, runtime handles, and UI
  controls, but should not become the owner of terminal transport recovery.

## Guardrails

- React view remounts must not directly own `snapshot`, `attach`, or `detach`.
- Recovery behavior should be testable in `src/core/*` without mounting React.
- Terminal view sync behavior should be testable in small `src/react/*` helper
  tests without constructing full host adapters.
- New diagnostics should be added through `sessionDiagnostics.ts` instead of
  scattering raw event strings across the package.
- Host-specific bridges, preload APIs, daemon clients, and absolute-path
  policies stay outside this package.

## Maintenance Rule Of Thumb

When adding new behavior, prefer:

1. pure helper in `src/core` or `src/react`
2. narrow composition in `sessionController` or `terminalSurfaceRuntime`
3. minimal wiring in `TerminalSurface` or `TerminalNode`

If a change wants to put transport lifetime, recovery sequencing, or daemon
policy back into a React component, that is usually a sign the boundary is
slipping.
