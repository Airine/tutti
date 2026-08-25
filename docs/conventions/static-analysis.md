# Static Analysis

This document defines the repository-managed static analysis baseline.

## Purpose

Static analysis should catch:

- common correctness issues in TypeScript and Go
- repository boundary violations that are cheap to detect mechanically
- oversized business files before they become long-term maintenance hotspots

It should not:

- turn formatting concerns already handled by Oxfmt, Prettier, or `gofmt` into duplicate failures
- enforce broad stylistic preferences with weak product value
- apply business-file limits to tests, generated code, or type-only surfaces

## Commands

Repository entrypoints:

- `pnpm setup:dev`
- `pnpm check:golangci-version`
- `pnpm lint`
- `pnpm lint:ts`
- `pnpm lint:go`
- `pnpm typecheck`
- `pnpm check:codexproto-generated`

`pnpm check:full` remains the full local and CI validation command and includes linting and typechecking.

`pnpm test:tools` also guards the public Enterprise Docker protocol
simulations. It parses the Compose dependency graph, syntax-checks every
simulation module, requires every published fixture port to remain
loopback-only, starts the zero-dependency OIDC fixture on an ephemeral
loopback port, and proves S256 PKCE rejection/acceptance, ES256 signatures,
ID-token access-token binding, and refresh-token rotation. It also starts the
Git broker without Docker and proves that authentication, fixed-assignment,
fixed sandbox-branch, and query validation happen before repository side
effects, while raw Git failures are suppressed. The test then performs a real
local Git Smart HTTP clone and fast-forward sandbox push and proves protected
main, deletion/non-fast-forward policy, wrong-token, and foreign-assignment
operations fail; this is local `git http-backend` fixture evidence, not GitLab
or a deployed broker. The isolated Gateway test also performs raw HTTP Upgrade
handshakes to prove that malformed handshakes and assignment/route mismatch do
not consume a ticket. A real Node WebSocket client consumes the exact
assignment/route-bound synthetic ready frame for both event and terminal
routes, observes a normal close, and proves successful consumption rejects
replay. The runner
test proves that wrong authentication, assignment, and request shape fail
before its Docker seam; structural assertions keep the child image
digest-pinned and its network/capability/write/resource flags closed, while an
injected fake Docker executable proves start/stop/retry uses exactly one `run`
and one `kill` and retains an exited generation tombstone. The
Gateway/LLM-proxy test exchanges a short HMAC fixture token, checks signature
canonicalization, assignment and expiry, denies a non-allowlisted model,
exercises synthetic Responses/Messages SSE, and proves a prompt canary does not
return in stream or process output. This is fixture evidence only; its single
synthetic ready frame must not be reported as a deployed WebSocket stream,
upstream frame proxy, shared Gateway replay store, real
New API/token exchange, real Docker execution, runner isolation, GitLab, VM, or
production identity acceptance.

The same tool lane runs the zero-network New API dual-protocol contract tests.
Those tests exercise bounded LF/CRLF SSE framing, OpenAI Responses and
Anthropic Messages text/tool event shapes, abort-after-delta behavior, exact
model-denial status, request-ID sanitization, stdin-only credential parsing,
and evidence redaction with injected `fetch` responses. They protect the
public harness implementation; only an explicit `pnpm contract:new-api` run
against the company endpoint is live compatibility evidence, and even that is
not LLM-proxy, credential-exchange, provider-cancellation, or retained-audit
record evidence.

`pnpm test:tools` also parses the public VDI PoC Compose files, checks the fixed
Kasm rootless-DinD tag/digest and explicit privileged/loopback/no-host-socket shape,
syntax-checks startup/probe scripts, and validates AppImage path/ELF/regular-file
selection, bounded CLI arguments, generated-password handling, and the
registry-free inner Compose fixture. The lane also rejects unknown or free-form
manual-acceptance fields and checks that a passing reviewer record is bound to
one successful automated-summary hash. These are zero-runtime structural
tests: they do not download/build Kasm, run Electron/rootless Docker, observe
manual exercises, or prove VM destruction, and must not be reported as Phase 1
acceptance without a real isolated-VM run.

Validation runners that spawn nested pnpm commands should read the root
`packageManager` field and invoke that pinned version through Corepack. Do not
let runner-spawned lanes resolve a bare `pnpm` from `PATH`, because local
package-manager shims can differ from the repository pin.

## TypeScript Baseline

TypeScript linting uses Oxlint.

The current baseline includes:

- Oxlint correctness checks
- `noUncheckedIndexedAccess` in the shared TypeScript base config

Oxlint's `no-control-regex` rejects regular expressions containing ASCII
control-character ranges even when the pattern spells them with Unicode
escapes. For bounded header, token, or protocol-field validation, iterate the
string's code points and reject `<= 0x1f` and `0x7f` instead of disabling the
rule or hiding the same range in another regular expression.

Generated TypeScript is not linted by the human-authored TypeScript rule set. Generated output should be controlled through its generator and generation checks instead of hand-edited to satisfy repository lint style.

Generated Codex app-server protocol artifacts under
`packages/agent/daemon/runtime/codexproto` are checked by
`pnpm check:codexproto-generated`. The check fetches the pinned Codex source
commit, compares the committed upstream schema snapshot as canonical JSON,
reruns the local Go generator, and fails when generated files drift. The schema
comparison intentionally ignores JSON formatting differences so vendored
upstream artifacts can coexist with repository Prettier formatting. Do not
hand-edit generated `*_gen.go` files; update the vendored schema or generator,
then regenerate.

The codexproto generator runs during `pnpm check:full` alongside full-repository
boundary scanners. Generator scratch files must stay outside the repository
tree, even when they are removed before the generator exits, so parallel checks
cannot observe transient files and fail nondeterministically.

Historical or ported-source snapshots that are intentionally kept outside a
package's active `tsconfig.json` during migration should also stay out of the
type-aware TypeScript lint target. Treat those directories as migration inputs,
not as first-class analyzed source, until they are promoted into the active
package seam.

`exactOptionalPropertyTypes` is intentionally not part of the shared TypeScript baseline yet. The current generated `@hey-api/client-fetch` runtime emits optional properties with explicit `undefined` values that do not typecheck under that option, and the available generator settings do not remove those conflicts. Revisit this after changing the generator version or generated-client strategy.

Every TypeScript workspace package that contains source files should provide:

- a package-local `tsconfig.json` extending the repository TypeScript base config
- a package-local `typecheck` script that runs the repository `tsgo` typecheck wrapper

This keeps `pnpm typecheck` authoritative across desktop, shared clients, contracts, and UI packages instead of relying on incidental imports from another package to expose type errors.

The wrapper runs native TypeScript with `--noEmit --incremental` and stores
package `.tsbuildinfo` files under `.tmp/tsbuildinfo`. This keeps warm local
typecheck runs fast without committing cache files.

The root `pnpm typecheck` command uses a compact runner that executes package
typechecks concurrently, prints only a short summary on success, and stores
package logs under `.tmp/typecheck-runs`. Package discovery reflects the
current worktree rather than only the Git index: non-ignored untracked package
manifests are included, while tracked manifests already removed from the
worktree are skipped. `pnpm check:changed` uses the same discovery seam when it
maps changed files to package test lanes. This keeps pre-staging package moves
and additions from reading stale paths or silently omitting new packages.

TypeScript package `tsconfig.json` files must not use `baseUrl`; use explicit relative `paths` entries when aliases are needed so the configuration stays compatible with native TypeScript.

The repository-specific UI boundary policy remains in `pnpm check:ui-boundaries`.
It scans source trees, not generated desktop packages: directory basenames
`out`, `out-enterprise`, `dist`, `dist-enterprise`, and
`dist-enterprise-signed` are excluded. Add a new generated output root here and
in the scanner together; never suppress a source directory merely because it
contains generated-looking assets.

Renderer feature implementation boundaries are checked by `pnpm check:renderer-boundaries`.
That check also enforces the Workbench-specific rule that
`workspace-workbench/ui/**` imports public service or controller seams instead
of `workspace-workbench/services/internal/**`.

`pnpm check:ui-boundaries` has a package-scoped temporary migration exception
for `packages/agent/gui` while the carried agent activity renderer is
being ported into tutti. During that migration the package may keep its
existing local SVG and icon-library imports, but new reusable icons and
design-system primitives should still move through `@tutti-os/ui-system`
before being shared elsewhere. Remove or replace the package-wide exception
once the carried renderer no longer duplicates its original UI asset tree.

Desktop user-visible copy and locale resources are checked by `pnpm check:i18n`.

Electron `main` and `preload` runtime import graphs are checked by `pnpm check:electron-runtime-boundaries`.
That script is intentionally narrow: it ignores type-only imports and test files, then follows reachable runtime imports to catch React/TSX leaks and Electron-externalized workspace packages that still resolve to raw source files.

The i18n check enforces:

- locale key parity across supported desktop locales
- interpolation placeholder parity across locale values
- valid references for literal i18n keys used from desktop code
- likely hardcoded user-visible copy in desktop renderer and Electron UI surfaces

The i18n check discovers locale-resource modules through manifest exports
instead of a central script-side registry. Desktop-owned resources use
`tuttiI18nModule`; reusable packages may use a package-specific manifest name
when that keeps the package vocabulary product-neutral, such as
`browserNodeI18nModule` or `agentGuiI18nModule`.

Prefer constructing that manifest through the shared helpers exported from
`@tutti-os/ui-i18n-runtime`:

- `createLocaleObjectI18nModuleManifest(...)`
- `createScopedLocaleObjectsI18nModuleManifest(...)`

Current manifest modes:

- `locale-object`
  Use this when a module owns top-level locale files such as
  `locales/en.ts` and `locales/zh-CN.ts`.
- `scoped-locale-objects`
  Use this when a reusable package owns a scoped default dictionary under one
  namespace and the host merges that package resource into the app-level i18n
  runtime.

Current manifest expectations:

- desktop-owned locale resources should expose a manifest from
  `apps/desktop/src/shared/i18n/*`
- reusable package default i18n resources should expose a manifest from the
  owning package source tree under `packages/*`
- reusable package `scoped-locale-objects` manifests should include:
  `name`, `namespace`, `sourceRoot`, and `localeObjectByLocale`
- desktop or package `locale-object` manifests should include:
  `name` and `fileByLocale`; package-owned `locale-object` manifests should
  also include `sourceRoot`

When adding a new reusable package that owns default i18n resources, do all of
the following in the same change:

- keep the default resource in the owning package instead of copying it into
  `apps/desktop`
- export an i18n manifest next to that package's i18n resource
- merge the package resource into the desktop app-level i18n runtime when the
  desktop host consumes that package
- run `pnpm check:i18n`

## Go Baseline

Go linting uses `golangci-lint` across the repository's current Go modules.
The current root entrypoint runs the linter from:

- `packages/agent/daemon`
- `packages/appcli/core`
- `packages/execution/backend`
- `packages/workspace/files`
- `packages/workbench/service`
- `services/tuttid`

The shared lint configuration currently lives in `services/tuttid/.golangci.yml`.

The shared agent daemon runtime under `packages/agent/daemon` and the public
execution contract under `packages/execution/backend` are linted and tested by
the root `pnpm lint:go`, `pnpm test:go`, and `pnpm check:full` entrypoints.
During the migration, selected historical files carry file-local
`revive:disable:file-length-limit` comments. New tutti-owned daemon
service/API code should stay outside those exceptions and must continue to
satisfy the normal Go lint baseline.

Changed-aware Go validation includes the nested `packages/agent/daemon` module.
Codex app-server protocol changes should also run
`pnpm check:codexproto-generated` when schema, generator, or generated protocol
files are touched.

Changed-aware validation starts independent Go-module lint lanes concurrently.
Those invocations must pass golangci-lint's `--allow-parallel-runners` flag;
without it, the tool's process-wide file lock makes otherwise valid parallel
lanes fail before analysis starts. The root lint wrapper uses the same flag so
it can coexist with another repository validation run without lock collisions.

The root Go lint and test entrypoints both refresh the embedded onboarding app
before starting their Go consumers, and `pnpm check:full` runs those entrypoints
concurrently. Built-in app generators must therefore serialize shared build
scratch work, create archive staging files outside every `go:embed` source
tree, and publish the final artifact with a same-filesystem atomic rename. A
temporary archive under `services/tuttid/builtin-apps/generated/**` is invalid:
a concurrent Go process can enumerate that path and then fail when the
generator renames or removes it before the compiler opens it.

Local runs expect a `golangci-lint` binary on `PATH`. The repository pins the CI version through `services/tuttid/.golangci-lint-version`.

If you plan to run `pnpm lint:go` or `pnpm check:full` locally, install `golangci-lint` first and keep it available on `PATH`.

Use `pnpm check:golangci-version` when you only want to verify that the installed binary matches the repository pin without running the broader setup checks.

Recommended local install command, using the pinned repository version:

```sh
pnpm install:golangci-lint
```

This follows the current official binary-install guidance from golangci-lint and keeps local runs aligned with the version pinned for CI.

The current baseline enables a small, high-value set of linters:

- `errcheck`
- `govet`
- `ineffassign`
- `nolintlint`
- `staticcheck`
- `unused`
- `revive`

In golangci-lint v2, `staticcheck` also covers checks that were previously exposed as separate `gosimple` and `stylecheck` linters.

`nolintlint` keeps lint suppressions explicit and valid when an exception is necessary.

## Business File Size Limit

Business-code files must stay at or below `800` lines.

This limit is a refactoring trigger:

- when a business file exceeds the limit, prefer splitting responsibilities or extracting focused helpers before adding more logic
- do not treat the limit as a suggestion to bypass with casual exceptions

The limit does not apply to:

- test files
- generated files
- pure type declarations
- contracts packages
- bootstrap or helper surfaces outside the configured business paths

Current first-pass scope:

- TypeScript business paths under `apps/desktop/src/main/*`, `apps/desktop/src/preload/*`, and `packages/clients/*`
- Go business paths under `packages/workspace/files/*` and `services/tuttid/app/*`, `api/*`, `biz/*`, `data/*`, `server/*`, and `service/*`

## Workflow Rules

- keep `pre-commit` focused on staged formatting and cheap boundary checks
- keep linting in `pre-push` and pull-request CI through the shared root scripts
- prefer extending the existing lint configs before adding new one-off repository scripts
- add repository-specific scripts only when standard lint tooling cannot express the rule cleanly
