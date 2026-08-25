# Troubleshooting

Use this document for recurring bug patterns, debugging traps, and fixes that
engineers are likely to hit again in normal repository work.

This is not an incident log or a scratchpad for one-off investigations. Keep
entries durable, narrow, and reusable.

## When To Add An Entry

Add or update an entry when all of the following are true:

- the same bug pattern has already happened more than once, or is very likely
  to recur
- the root cause is not obvious from the owning API, type, or file layout
- there is a stable fix, guardrail, or validation step worth repeating

Prefer recording:

- hidden contract requirements
- renderer or store subscription traps
- state-shape or snapshot-identity pitfalls
- package-specific debugging checklists that are likely to save future time

Do not record:

- temporary branch-specific debugging notes
- one-off local environment mishaps
- issues that are already fully explained by a nearby durable convention

## Entry Format

Use this shape for new entries:

### Short issue name

- Symptom:
- Quick checks:
- Root cause:
- Fix:
- Validation:
- References:

## Current Entries

### Enterprise provider rail shows retired or placeholder harnesses

- Symptom:
  The remote Agent rail exposes a provider that is not installed or approved
  in the assignment runtime.
- Root cause:
  Fixed-assignment targets are projected from
  `TUTTI_ASSIGNMENT_PROVIDER_MANIFEST`; adding a generic provider identifier or
  UI icon does not make a harness remotely runnable.
- Fix:
  Keep the immutable assignment manifest, runner command policy, pinned runtime
  image, and manifest verifier on the same approved provider set. Preserve old
  provider identifiers only when historical Local session compatibility needs
  them.
- Validation:
  Render the remote-client kustomization through
  `kubernetes/remote-client/verify-manifest.mjs`, query
  `/v1/agent-targets`, and confirm the provider rail contains exactly the
  approved assignment targets.
- References:
  `docs/architecture/enterprise-sandbox.md`

### Agent provider picker shows only Claude Code and Codex

- Symptom:
  Desktop settings, App Center, Issue Manager, or an installed workspace app
  only shows Claude Code and Codex even after Cursor/OpenCode are enabled.
- Quick checks:
  For host-owned pickers, compare `/v1/agent-targets` with
  `/v1/agent-providers/status`. The target list must include enabled
  `local:cursor`/`local:opencode`, and provider status must report them as
  `ready`. For workspace apps, inspect the app server's provider detection;
  host preferences are not injected into app-owned provider lists.
- Root cause:
  Host-owned app/workbench pickers are derived from daemon agent targets plus
  provider readiness and visibility preferences. The desktop default provider
  preference is a separate OpenAPI/event schema enum. Workspace apps own their
  runtime provider policy through `@tutti-os/agent-acp-kit`, so generated or
  packaged app UIs can still be limited to the providers the app implements.
- Fix:
  Keep the host default-provider enum, desktop settings options, daemon
  validation, and generated clients/protocol schemas in sync. For installed
  workspace apps, update the app's provider detection/runtime integration
  instead of expecting host settings to expand the app UI.
- Validation:
  Run `pnpm generate:api`, `pnpm generate:event-protocol`,
  `pnpm check:api-generated`, `pnpm check:event-protocol-generated`, desktop
  typecheck, and focused daemon preferences/API tests. If local `pnpm` resolves
  to the wrong version inside generator subprocesses, run the checks with a
  temporary `pnpm` PATH shim that delegates to `corepack pnpm@10.11.0`.
- References:
  [core.ts](../../apps/desktop/src/shared/preferences/core.ts)
  [model.go](../../services/tuttid/biz/preferences/model.go)
  [tuttid.v1.yaml](../../services/tuttid/api/openapi/tuttid.v1.yaml)
  [workspace-app-runtime.md](./workspace-app-runtime.md)

### Desktop stable release alias disappears after an RC publish

- Symptom:
  The desktop release workflow publishes a concrete release, but the
  `Refresh stable release alias` step fails with `Committer identity unknown`,
  or the GitHub Releases page no longer has a `stable` entry after a failed RC
  publish.
- Quick checks:
  Inspect the failed `Desktop Release` run's `Refresh stable release alias`
  step. If the log shows `git tag -a` or `gh release delete stable --cleanup-tag`,
  the workflow is using the unsafe annotated-tag refresh path. Also check
  `gh release view stable` and `git ls-remote --tags origin stable` to confirm
  whether the release, tag, or both are missing.
- Root cause:
  Annotated tags require a configured Git committer identity in GitHub Actions.
  Deleting the old floating release and tag before creating the replacement
  leaves the repository in a half-refreshed state if tag creation fails.
- Fix:
  Refresh `stable` as a lightweight tag with `git tag -f stable "${stable_sha}"`
  and force-push it before deleting and recreating the floating `stable`
  GitHub Release. Delete only the old release (`gh release delete stable --yes`)
  and never pass `--cleanup-tag` from this step.
- Validation:
  Run `node --test ./tools/scripts/desktop-release-config.test.mjs` and verify
  the workflow test rejects `git tag -a`, `--cleanup-tag`, and deleting
  `refs/tags/stable`.
- References:
  [.github/workflows/desktop-release.yml](../../.github/workflows/desktop-release.yml)
  [desktop-release-config.test.mjs](../../tools/scripts/desktop-release-config.test.mjs)

### App Factory job keeps loading after AgentGUI Stop

- Symptom:
  An App Center create-app job stays `generating` after the user stops the
  linked AgentGUI turn. The AgentGUI transcript looks settled/canceled, but App
  Center keeps showing the loading spinner.
- Quick checks:
  Inspect the App Factory job row and linked agent session. A common shape is
  `app_factory_jobs.status = generating`,
  `workspace_agent_sessions.status = active`, `current_phase = idle`, with the
  latest assistant `tool_call` message `status = failed` and payload/error
  fields such as `status: canceled`, `reason: interrupted`, or
  `message: interrupted`.
- Root cause:
  AgentGUI sessions are resumable, so stopping one turn does not necessarily
  make the durable session terminal. App Factory job lifecycle is a separate
  projection: it must treat explicit canceled session/turn outcomes as job
  cancellation, but it must not collapse every raw `interrupted` turn into a
  canceled job because approval rejections and transient turn-level
  interruptions can use the same vocabulary.
- Fix:
  Keep plain active-session `interrupted` turn outcomes non-terminal. Cancel an
  active App Factory job only when the state carries an explicit canceled
  outcome, or when accepted message updates contain the runtime's canceled
  interrupted non-approval tool-call shape.
- Validation:
  Add App Factory service tests for plain `interrupted` staying non-terminal,
  explicit `canceled` outcome canceling the job, canceled interrupted
  non-approval tool calls canceling the job, and canceled approval updates being
  ignored.
- References:
  [app_factory_agent_state.go](../../services/tuttid/service/workspace/app_factory_agent_state.go)
  [app_factory_test.go](../../services/tuttid/service/workspace/app_factory_test.go)

### AgentGUI Stop reports no active turn after cancel succeeds

- Symptom:
  Pressing Stop settles the AgentGUI turn as canceled, but the renderer also
  logs a `workspace_operation_failed`/502 error whose daemon cause is
  `agent session has no active turn`.
- Quick checks:
  Compare daemon `agent_session.cancel.adapter_failed` with nearby activity
  state patches. If the same turn reports `turnPhase = settled` and
  `outcome = canceled` at the same timestamp, the cancel result won the event
  race while the synchronous cancel RPC still observed a stale controller turn
  record.
- Root cause:
  The runtime controller and provider adapter keep separate active-turn views.
  During cancel-after-settle races, the controller can still have a turn record
  while the Codex app-server adapter has already cleared its active turn and
  returns `ErrSessionNoActiveTurn`.
- Fix:
  Treat `ErrSessionNoActiveTurn` from the controller active-turn cancel path as
  an idempotent settled-turn result: clear the stale controller turn record,
  reconcile any still-blocked view, and return without surfacing a 502.
- Validation:
  Add controller coverage where `controller.turns` still has a record, the
  stored session is already settled/canceled, and the adapter returns
  `ErrSessionNoActiveTurn`.
- References:
  [controller.go](../../packages/agent/daemon/runtime/controller.go)
  [controller_test.go](../../packages/agent/daemon/runtime/controller_test.go)

### ACP terminal settlement races streamed normalizer updates

- Symptom:
  `go test -race ./runtime/...` reports concurrent access to
  `acpTurnNormalizer` string builders or tool/compaction maps. In product logs,
  the same bug can appear as a streamed update arriving after the turn outcome,
  a duplicated terminal snapshot, or returned events differing from events sent
  to the activity sink.
- Quick checks:
  Identify whether one stack is the ACP/app-server reader goroutine appending a
  notification while another is the `Exec`/cancel goroutine calling
  `FinishCompleted`, `FinishFailed`, or `FinishInterrupted`. Also check whether
  the adapter appends to its returned event slice while the reader invokes the
  sink.
- Root cause:
  Provider notifications and the blocking call result are deliberately handled
  on different goroutines. Treating the per-turn normalizer or adapter event
  buffer as goroutine-confined lets terminal settlement race the last streamed
  assistant, thinking, tool, or compaction update.
- Fix:
  Serialize every mutable normalizer operation behind its per-turn mutex and
  latch the first terminal transition so late reducer updates become no-ops.
  Separately serialize adapter event-buffer/sink delivery, mark the turn closed
  once, and make its final outcome the last observable event. Do not repair the
  race with sleeps or UI-side deduplication.
- Validation:
  Add a concurrent normalizer regression that races streamed updates against a
  terminal call, then run `go test -race ./runtime/...` from
  `packages/agent/daemon` as well as the ordinary package tests.
- References:
  [acp_turn_normalizer.go](../../packages/agent/daemon/runtime/acp_turn_normalizer.go)
  [standard_acp_adapter.go](../../packages/agent/daemon/runtime/standard_acp_adapter.go)
  [codex_appserver_adapter.go](../../packages/agent/daemon/runtime/codex_appserver_adapter.go)

### Codex goal state stalls or regresses around asynchronous responses

- Symptom:
  A `/goal` turn completes or fails, the goal banner still says active, but no
  continuation turn starts. The continuation test may fail only under parallel
  load even though increasing its polling timeout sometimes hides the problem.
  A related failure resumes a paused goal successfully, then the in-memory goal
  unexpectedly returns to `paused`.
- Quick checks:
  Compare the `thread/goal/set` response with `turn/started` and
  `turn/completed`. If the notifications settle the turn before the response
  waiter projects `result.goal`, the settle path may have observed an empty
  session goal and skipped its nudge. For a resume regression, check whether an
  asynchronous startup `thread/goal/get` captured the old paused goal before
  `thread/goal/resume`, then applied its response after resume completed.
- Root cause:
  App-server responses and notifications share the read loop, but waking the
  pending response does not schedule the blocked `Exec` goroutine before the
  reader consumes later notifications. The terminal path can therefore run
  before `applyGoalUpdate`; returning immediately from the already-settled
  shell then loses the only continuation schedule. Separately, NoHandler
  metadata reads run asynchronously; without session identity and revision
  guards, an older startup read can overwrite a newer pause, resume, update, or
  clear result.
- Fix:
  Coalesce nudge scheduling per settled turn. Let the notification-owned settle
  path schedule normally, and after applying the goal response retry scheduling
  when the turn already settled. The per-turn atomic guard must allow the early
  empty-goal attempt to retry while preventing two actual nudges. Guard
  asynchronous goal restoration with both the captured live-session identity
  and a per-session goal revision; increment the revision on every applied
  update or clear so stale reads cannot resurrect or regress goal state.
- Validation:
  Make the scripted app-server deliver goal-turn notifications before the
  `goal/set` response, wait on event channels rather than polling sleeps, and
  add a channel-synchronized case where startup goal restore returns after a
  newer resume. Run both cases repeatedly in ordinary and race modes.
- References:
  [codex_appserver_adapter.go](../../packages/agent/daemon/runtime/codex_appserver_adapter.go)
  [codex_appserver_adapter_test.go](../../packages/agent/daemon/runtime/codex_appserver_adapter_test.go)

### Fast Local Agent process loses stdout before its exit frame

- Symptom:
  A short-lived provider/helper process exits successfully but its final stdout
  or stderr bytes are missing, or a transport test intermittently times out
  waiting for output under parallel load.
- Quick checks:
  Inspect whether the transport calls `StdoutPipe`/`StderrPipe`, starts its own
  read goroutines, and calls `Cmd.Wait` concurrently. Reproduce with a fresh
  temporary executable that writes a payload larger than one pipe buffer and
  exits immediately; do not diagnose it by only increasing a wall-clock test
  timeout.
- Root cause:
  `os/exec.Cmd.Wait` is allowed to close pipe descriptors after observing
  process exit. Calling it concurrently with external pipe readers can race
  those readers and truncate fast output. Scheduler-dependent test deadlines
  can hide or amplify the same ordering defect.
- Fix:
  Assign concurrency-safe frame writers to `Cmd.Stdout` and `Cmd.Stderr` so
  `os/exec` owns the copy goroutines. Publish the exit frame only after `Wait`
  has drained both writers. Tests should synchronize on output and exit frames,
  not an arbitrary short scheduler timeout.
- Validation:
  Assert a fast process's complete multi-buffer payload arrives before its exit
  frame, then stress the focused Local transport tests in ordinary and race
  modes and run the full Agent runtime suite.

### Codex turn becomes active again after its terminal notification

- Symptom:
  A Codex turn has already emitted `turn/completed` and the UI looks settled,
  but runtime state still contains the same `activeTurnId`. Follow-up sends or
  cancel operations may then behave as if a ghost turn were running. Tests can
  reproduce this only under parallel load if they poll for the ID to clear.
- Quick checks:
  Compare the ordering of `turn/started`, `turn/completed`, and the matching
  `turn/start` RPC response. If both notifications are dispatched before the
  response waiter resumes, inspect whether response handling writes the
  provider turn ID after terminal settlement already cleared it.
- Root cause:
  App-server notifications and RPC responses share the reader, but their
  consumers run independently. A valid fast-server ordering can settle the
  local turn before the blocked RPC caller runs. Unconditionally applying the
  late response then resurrects the provider ID without resurrecting the turn
  that owned it.
- Fix:
  Bind response-derived provider turn IDs only while the exact local turn still
  owns the session and remains nonterminal. Apply the same scoped binding to
  normal, goal, review, adopted-turn, and reducer paths. During terminal
  settlement, preserve the authoritative provider ID as `lastTurnID` before
  clearing active state so child lifecycle markers retain a valid turn owner.
- Validation:
  Make the scripted app-server deterministically dispatch the complete
  notification stream before the `turn/start` response, assert settled state
  immediately without polling, then repeat the focused test in ordinary and
  race modes and run the full runtime suite.
- References:
  [codex_appserver_adapter.go](../../packages/agent/daemon/runtime/codex_appserver_adapter.go)
  [codex_appserver_adapter_test.go](../../packages/agent/daemon/runtime/codex_appserver_adapter_test.go)

### AgentGUI send blocked by active_turn after settled snapshot

- Symptom:
  AgentGUI shows `turnPhase = settled` and no `activeTurnId`, but a follow-up
  prompt fails with `agent session already has an active turn`, or the runtime
  snapshot still reports `submitAvailabilityState = blocked` with
  `reason = active_turn`.
- Quick checks:
  Compare renderer state with `tuttid.log` submit traces. If `api.send.failed`
  reports `agent session already has an active turn` after a settled/available
  state patch, inspect whether the controller still has an in-memory `c.turns`
  entry while the adapter lifecycle snapshot has already settled.
- Root cause:
  The controller's async turn registry is separate from adapter lifecycle
  projection. Async execution must clear `c.turns` when the owning adapter
  publishes a non-live `TurnLifecycleSnapshot`, even if the event type is not a
  terminal `turn.completed`/`turn.failed` event.
- Fix:
  Treat same-turn non-live lifecycle snapshots as async turn completion, in
  addition to terminal event types and steered prompt messages.
- Validation:
  Add controller coverage where an async adapter emits only a settled lifecycle
  snapshot for the turn and no terminal event, then verify a follow-up `Exec`
  no longer returns `ErrSessionActiveTurn`. Run
  `go test ./packages/agent/daemon/runtime`.
- References:
  [controller.go](../../packages/agent/daemon/runtime/controller.go)
  [controller_test.go](../../packages/agent/daemon/runtime/controller_test.go)

### AgentGUI loading disappears before active turn settles

- Symptom:
  AgentGUI loses the in-progress/loading affordance while the app-server turn is
  still active, normal composer sends hit the active-turn guard instead of
  queueing, or a later terminal event arrives for a turn that the runtime
  already cleared.
- Quick checks:
  First compare the renderer `runtimeSession` and `sessionState` diagnostics.
  If `runtimeSession.turnLifecycle.activeTurnId` is non-empty with a live phase
  but `sessionState.turnLifecycle.phase = settled` and
  `submitAvailabilityState = available`, the bug is in AgentGUI derived state:
  the active composer/projection is trusting stale selected-session control
  state over the runtime snapshot. Separately inspect app-server terminal
  payloads. A `turn/completed` or `turn/failed` notification with an empty
  provider turn id must not settle a bound active turn unless that turn was
  explicitly adopted from a preceding goal-continuation `turn/started`.
- Root cause:
  There are two distinct failure modes. In AgentGUI, the runtime activity
  snapshot can be live while the selected session view/control state is stale;
  composer loading, projection turn lifecycle, `canSubmit`, and local queue
  decisions must prefer the runtime live lifecycle. In the Codex app-server
  adapter, `settleActiveTurn` is allowed to adopt a mismatched provider turn id
  only for the steer case where `turn/start` returned an unconfirmed stub id and
  codex later completes the running turn with a non-empty provider id. Treating
  an empty terminal id as a wildcard clears active turn state too early and
  removes loading.
- Fix:
  In AgentGUI, drive active projection, active live state, submit blocking, and
  queue decisions from a live `AgentActivityRuntime` lifecycle before falling
  back to `activeSessionState`. Keep guidance/steer as the explicit queue
  bypass path; ordinary composer sends while busy should queue. In the daemon,
  keep the steer exception, but require the terminal provider id to be non-empty
  and drop empty-id terminal notifications for bound active turns. Keep the
  narrow exception for goal-adopted turns whose ownership came from
  `turn/started`.
- Validation:
  Keep tests for both sides: a stale settled `sessionState` plus live runtime
  lifecycle should still render processing/loading, set `canSubmit = false`,
  allow local queueing, and avoid direct `exec`; steered stub turns must settle
  on the running turn's non-empty completion id; empty-id terminal notifications
  must not settle confirmed or unconfirmed active turns; goal continuation must
  still complete its adopted turn.
- References:
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)
  [useAgentGUINodeController.spec.tsx](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.spec.tsx)
  [codex_appserver_turn_machine.go](../../packages/agent/daemon/runtime/codex_appserver_turn_machine.go)
  [codex_appserver_adapter_test.go](../../packages/agent/daemon/runtime/codex_appserver_adapter_test.go)

### Renderer tile memory warnings from hidden autoplay animation

- Symptom:
  Electron or Chromium logs repeatedly print
  `tile memory limits exceeded, some content may not draw`. DevTools
  performance traces show continuous `FireAnimationFrame`, `Layerize`, and
  `Commit` activity while the visible UI looks mostly idle.
- Quick checks:
  In the trace, group `FunctionCall` or `v8.callFunction` events by `url` and
  `functionName`. Hidden animation players often still appear as repeated
  `requestAnimationFrame` callbacks even when their DOM node has
  `opacity: 0`.
- Root cause:
  CSS-hidden animation elements are still live renderers. An autoplay/looping
  Lottie, canvas, or WebGL player can keep scheduling frames and force layer
  updates across every mounted instance.
- Fix:
  Mount animation players only while the animation is actually visible, and
  defer loading third-party animation runtimes until an active state needs
  them. Do not rely on `opacity`, `visibility`, or off-screen placement to stop
  playback.
- Validation:
  Re-record a short DevTools trace after the fix. Idle UI should no longer show
  the hidden player's function as a high-frequency `requestAnimationFrame`
  source, and Chromium tile memory warnings should stop during idle.

### Agent session stays loading after a completed turn

- Symptom:
  AgentGUI shows the assistant response as completed, but the conversation or
  sidebar remains in a loading/running state. Desktop logs may contain
  `agent.activity.store.session_version_regression` where the previous session
  is `settled`/`available` and the next session is older
  `running`/`active_turn`.
- Quick checks:
  Compare the desktop `reconcile.state_fetch.resolved` session timestamp with
  the latest inline `state_patch` timestamp. In `tuttid.log`, check whether
  runtime emitted a terminal `turn_phase=settled` event before the fetch
  response was applied.
- Root cause:
  Activity projection can accept and broadcast a newer completed state while
  `GetWorkspaceAgentSession` still prefers an older live runtime snapshot for
  the same session. The projection store has timestamp regression protection,
  but the service read path can bypass it when a runtime session is present.
- Fix:
  In service read paths, compare persisted projection freshness against the
  runtime snapshot. If persisted state is newer, return the projected session
  state and synthesize non-live turn lifecycle/submit availability instead of
  exposing the stale runtime active turn.
- Validation:
  Add service coverage where runtime reports `working/running/active_turn` with
  an older `UpdatedAtUnixMS`, while persisted state reports
  `completed/idle/available` with a newer `LastEventUnixMS`. Validate both
  `Get` and `List` do not return the old active turn. Run
  `go test ./services/tuttid/service/agent`.
- References:
  [service_session.go](../../services/tuttid/service/agent/service_session.go)
  [service.go](../../services/tuttid/service/agent/service.go)
  [service_session_list.go](../../services/tuttid/service/agent/service_session_list.go)

### Claude composer model list stays stale after credential switch

- Symptom:
  After an external credential switcher rewrites Claude Code auth or config
  files, the AgentGUI composer still shows the previous model list even though
  `tuttid.log` contains `agent.model_catalog.invalidated` for `claude-code`.
- Quick checks:
  Search `tuttid.log` for `CLAUDE_MODEL_CATALOG_INVALIDATION_DEBUG`. If
  `live_composer_models_invalidated` is followed by
  `running_session_model_options_reused`, inspect that session's
  `createdAtUnixMs` and `updatedAtUnixMs` against the invalidation timestamp.
- Root cause:
  Claude composer model discovery reuses model options from a live Claude
  runtime session to avoid spawning overlapping credential-touching processes.
  After a credential switch, a pre-switch runtime session can still carry the
  old `runtimeContext.configOptions`; reusing it repopulates the just-cleared
  live model cache with stale models.
- Fix:
  Track provider model-catalog invalidation time in `tuttid`. When loading
  Claude composer options, skip running-session model options whose session
  timestamp is older than the provider invalidation, and allow hidden live
  discovery to query the current credentials.
- Validation:
  Add daemon service coverage where invalidation happens after a Claude session
  has advertised old model options; the next composer options request must
  start hidden discovery and return the freshly discovered model list. Run
  `cd services/tuttid && go test ./service/agent`.
- References:
  [composer_live_model_discovery.go](../../services/tuttid/service/agent/composer_live_model_discovery.go)
  [composer_live_model_cache.go](../../services/tuttid/service/agent/composer_live_model_cache.go)

### AgentGUI model switch changes defaults but not the active session

- Symptom:
  A user selects a different AgentGUI model, but the next provider call still
  uses the previous model. Logs may show
  `agent.gui.composer_defaults.remembered` for the new model while
  `workspace_agent_sessions.settings_json`, `runtimeContext.model`, or
  app-server `turn/start` still show the old model.
- Quick checks:
  Search desktop and daemon logs for the full settings chain:
  `agent.gui.composer_settings.default_only`,
  `agent.gui.composer_settings.update_requested`,
  `workspace.agent_session.settings.update_requested`,
  `agent_session.settings.update.requested`,
  `agent_session.app_server.settings.applied`, and
  `agent_session.app_server.turn_start.params`. If only the defaults event is
  present, the UI changed the target default draft, not the active session. If
  daemon settings update completed but `turn_start.params.model` is old or
  empty, inspect the app-server adapter path.
- Root cause:
  AgentGUI has two distinct composer surfaces. The target home composer writes
  remembered defaults and node drafts. An active conversation composer must
  additionally call `updateSessionSettings`; Codex app-server providers then
  apply model changes as per-turn overrides on the next `turn/start`, not to an
  already-running turn. If the daemon applies the settings but the update
  response still reports the old model, check the service merge path:
  `serviceSessionWithPersistedFreshness` must not let a newer activity
  projection snapshot overwrite live runtime settings after an explicit
  settings update.
- Fix:
  Preserve the default-draft path, but make active-session model changes
  observable at every layer. Do not conclude that a provider ignored the model
  until the logs show the active session settings update reached the daemon and
  the following `turn/start` carried the requested model.
- Validation:
  Reproduce by switching a model in a running session and sending a follow-up.
  Confirm the logs include the update chain above and that
  `workspace.agent_session.settings.update_completed` reports the requested
  model and the next `turn/start` carries it. If the persisted
  `workspace_agent_sessions.settings_json.model` is older while the runtime is
  live, `Get` responses should still expose live runtime settings instead of
  the stale projection value.
- References:
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)
  [createDesktopAgentActivityRuntime.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/createDesktopAgentActivityRuntime.ts)
  [workspaceAgentActivityService.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/internal/workspaceAgentActivityService.ts)
  [service_session.go](../../services/tuttid/service/agent/service_session.go)
  [controller.go](../../packages/agent/daemon/runtime/controller.go)
  [codex_appserver_adapter.go](../../packages/agent/daemon/runtime/codex_appserver_adapter.go)

### Claude SDK context window shows 200k for 1M models

- Symptom:
  Claude Code GUI usage shows a 200k context window for a model that should have
  1M context, such as Claude Sonnet 5. The inverse can also happen after a model
  switch: a 200k model such as Haiku keeps showing the prior 1M total.
- Quick checks:
  Inspect the session runtime context for `usage.contextWindow.totalTokens`,
  then trace the Claude SDK sidecar `usage_updated` payload and daemon
  `agent_session.claude_sdk.usage_update` log. If the payload keys include
  `modelUsage` but `raw_total_tokens` is `0`, the daemon did not parse the
  model-usage context window. If `previous_context_model` and
  `current_context_model` differ but `current_total_tokens` equals
  `previous_total_tokens`, daemon usage normalization reused a stale context
  window across models. If switching models without sending a message makes the
  usage entry disappear, inspect whether a forced session-control reload
  returned `runtimeContext` without `usage` and replaced the active control
  state.
- Root cause:
  AgentGUI only renders `runtimeContext.usage`; the total comes from the daemon
  and Claude SDK sidecar. Claude SDK result messages expose model usage as a
  map keyed by model id, for example
  `modelUsage["claude-sonnet-5"].contextWindow`. If either sidecar or daemon
  only parses array-shaped `modelUsage`, the context-window total is missing and
  daemon normalization falls back to 200k.
- Fix:
  Parse `modelUsage` recursively as both arrays and maps before using fallback
  context-window values. Track the model associated with a cached context
  window, and only reuse the previous total for the same model or when the model
  is unknown. Treat `runtimeContext.usage` as incremental telemetry in AgentGUI
  reload races: a full session-control snapshot that omits usage should not
  clear the previous usage display. Do not hard-code alias-to-model mappings in
  Tutti.
- Validation:
  Add sidecar and daemon coverage with map-shaped `modelUsage` carrying
  `contextWindow: 1_000_000`, plus daemon coverage for Haiku -> Sonnet5 -> Haiku
  usage updates where the last payload lacks `totalTokens`. Add AgentGUI
  coverage for session-control reloads that omit `runtimeContext.usage`. Then
  run the Claude SDK sidecar tests, daemon Go tests, AgentGUI tests, and
  typechecks.
- References:
  [main.ts](../../packages/agent/claude-sdk-sidecar/src/main.ts)
  [main.test.ts](../../packages/agent/claude-sdk-sidecar/src/main.test.ts)
  [claude_sdk_adapter.go](../../packages/agent/daemon/runtime/claude_sdk_adapter.go)

### Codex npm install misses the platform package

- Symptom:
  The Codex environment dialog says the CLI is installed, but the adapter or
  `codex app-server` probe is still missing. Logs may show
  `Missing optional dependency @openai/codex-darwin-arm64`, a long wait on an
  npm registry, or a later repair failure such as `ENOTEMPTY` while moving an
  existing `@openai/codex` directory. Another form is an immediate launcher
  failure such as `env: node: No such file or directory` after the JavaScript
  `codex` shim has been installed.
- Quick checks:
  Inspect the npm debug log under the install cache for
  `reify failed optional dependency`, then check whether the matching platform
  package directory contains both `package.json` and the vendor `codex`
  executable. Compare the selected registry with a temporary prefix/cache
  install before changing the user's real install.
- Root cause:
  `@openai/codex` installs a JavaScript launcher plus a per-platform optional
  package such as `@openai/codex-darwin-arm64`. npm can exit successfully even
  when an optional dependency fetch failed, which leaves the launcher installed
  but unable to start. A registry can also be reachable but too slow for the
  platform tarball, so retrying the same source burns the install timeout before
  mirrors are tried. The launcher itself uses `#!/usr/bin/env node`, so
  daemon-run Codex commands (`--version`, `login status`, and `app-server`) need
  a usable Node on `PATH`. Tutti should prefer the user's Node environment, but
  fall back to the managed Node runtime when the visible `codex` shim exists and
  no user Node is resolvable.
- Fix:
  Keep Codex installs on the Tutti-managed Node/npm runtime, install with
  optional dependencies included, and rank configured npm registries with a
  lightweight package metadata probe before attempting the install. Preserve
  `TUTTI_AGENT_NPM_REGISTRY` as an explicit single-registry pin with no mirror
  fallback. Provider command resolution should leave the user's Node first when
  it is available, and only append managed Node runtime env (`TUTTI_APP_NODE`,
  `TUTTI_APP_NPM`, managed `PATH`) when user Node is missing. Ensure the Codex
  app-server adapter consumes that provider command resolution; otherwise status
  probes can pass while session startup still fails with `env: node: No such
file or directory`. If the CLI path exists but `codex app-server` cannot
  launch, treat the failed probe as a repair trigger so the install action does
  not clear immediately without running an installer.
- Validation:
  Reproduce in a temporary prefix/cache using the Tutti-managed npm. Confirm
  `codex --version`, the platform package metadata and vendor binary, and a
  short `codex app-server` probe before touching the user's real install. Include
  a case where the visible `codex` shim uses `#!/usr/bin/env node` and the normal
  user `PATH` does not contain `node`.
- References:
  [npm_registry.go](../../services/tuttid/service/agentstatus/npm_registry.go)
  [installer_codex_cli.go](../../services/tuttid/service/agentstatus/installer_codex_cli.go)
  [codex_platform.go](../../services/tuttid/service/agentstatus/codex_platform.go)
  [provider_resolution.go](../../services/tuttid/service/agentstatus/provider_resolution.go)
  [codex_appserver_adapter.go](../../packages/agent/daemon/runtime/codex_appserver_adapter.go)

### Tutti Agent npm install misses the platform package

- Symptom:
  The Tutti Agent provider setup reaches the login screen or reports the CLI as
  installed, but `tutti-agent login` or `tutti-agent app-server` fails with
  `Missing optional dependency @tutti-os/tutti-agent-<platform>`.
- Quick checks:
  Check the selected registry for both `@tutti-os/tutti-agent` and the exact
  alias target version, such as
  `@tutti-os/tutti-agent@0.0.1-darwin-arm64`. Do not treat a successful
  aggregate package metadata fetch as proof that the platform tarball is
  available.
- Root cause:
  `@tutti-os/tutti-agent` follows the Codex npm layout: a JavaScript launcher
  plus per-platform optional dependencies expressed as npm aliases. npm can
  complete the aggregate install even when a mirror has not synced the platform
  optional dependency version.
- Fix:
  Keep the package layout aligned with Codex and use registries that carry the
  platform optional dependency versions. The daemon default chain intentionally
  excludes mirrors that only sync the aggregate package. Preserve
  `TUTTI_AGENT_NPM_REGISTRY` as an explicit single-registry pin with no fallback.
- Validation:
  Install into a temporary prefix/cache and verify the provider probe, not only
  npm's exit code. Confirm `tutti-agent app-server` can start far enough to pass
  the daemon readiness probe.
- References:
  [npm_registry.go](../../services/tuttid/service/agentstatus/npm_registry.go)
  [tutti_agent.go](../../services/tuttid/service/agentsidecar/tutti_agent.go)

### Dynamic CLI input rejects plausible flags

- Symptom:
  A dynamic `tutti-dev` command prints normal-looking help, but invocation fails
  with `invalid input "<flag>"` or an app-level invalid-argument error even
  though the flag name and shell syntax are correct.
- Quick checks:
  Inspect the command input struct tags under `services/tuttid/service/cli/providers`.
  Confirm `validate:"min=...,max=..."` bounds and any finite string values such
  as status, priority, or source are represented in the framework input schema.
- Root cause:
  Dynamic CLI help and agent command guides are generated from daemon capability
  schema, while actual invocation is bound and validated later by the daemon.
  If the schema omits enum/range metadata, agents may guess plausible but
  invalid values such as `--status open` or an out-of-range page size.
- Fix:
  Keep finite string sets in `enum:"..."` tags and numeric bounds in
  `validate:"min=...,max=..."`. The framework should reject invalid enum/range
  input with a reason before provider code sees the request.
- Validation:
  Add provider tests that assert both advertised schema metadata and invalid
  input errors for the affected command.
- References:
  [input.go](../../services/tuttid/service/cli/framework/input.go)
  [issues.go](../../services/tuttid/service/cli/providers/issuemanager/issues.go)

### Desktop dev GUI exits before opening

- Symptom:
  `make dev-gui` exits during startup before the desktop window is usable. The
  early form reports `pnpm <version> installation did not succeed`; the later
  form reaches `start electron app...` and then `make` exits while desktop logs
  say `secondary tutti instance detected`. Another early form exits while
  checking prerequisites because a stale `pnpm` shim reports that its bundled
  `../node/bin/node` no longer exists.
- Quick checks:
  Run `DEV_GUI_SKIP_START=1 make dev-gui` to isolate prerequisite setup from
  Electron startup. If full startup exits after `start electron app...`, inspect
  `~/.tutti-dev/logs/tutti-desktop.log` and check whether `/Applications/Tutti.app`
  or another Tutti instance is already running.
- Root cause:
  Shells launched by tools can put another `pnpm` earlier on `PATH` than
  corepack's shim, so `corepack prepare` succeeds but the script still validates
  the wrong `pnpm`. That earlier shim can also be a symlink into a relocated
  runtime cache, so invoking `pnpm --version` fails before the script has a
  chance to run Corepack. Electron's single-instance lock also follows Electron
  userData; if development and production share userData, a running production
  app makes the dev app quit as a secondary instance. Agent shells launched from
  the packaged app may inherit `TUTTI_ENV=production`, so `make dev-gui` must
  force the development environment instead of preserving that inherited value.
- Fix:
  Probe `pnpm --version` without letting a broken shim abort startup, discover
  Corepack from the active or locally installed Node runtime, prefer that
  Corepack shim directory before checking or running `pnpm`, and set development
  Electron userData to an environment-specific path before requesting the
  single-instance lock. Ensure the dev-gui script exports
  `TUTTI_ENV=development` before resolving pid files, installing the dev CLI, or
  launching Electron.
- Validation:
  Run `DEV_GUI_SKIP_START=1 make dev-gui`, then run full `make dev-gui` while
  the packaged app is open and confirm the renderer dev server and development
  `tuttid` start. Also run `pnpm --filter @tutti-os/desktop test`,
  `pnpm --filter @tutti-os/desktop typecheck`, and
  `pnpm check:electron-runtime-boundaries`.
- References:
  [dev-gui.sh](../../tools/scripts/dev-gui.sh)
  [bootstrap.ts](../../apps/desktop/src/main/bootstrap.ts)
  [defaults.ts](../../apps/desktop/src/main/defaults.ts)

### GitHub Actions pnpm setup fails with ERR_PNPM_BAD_PM_VERSION

- Symptom:
  GitHub Actions jobs fail in the `pnpm/action-setup` step with
  `ERR_PNPM_BAD_PM_VERSION` or "Multiple versions of pnpm specified" after
  `package.json` gains an integrity-pinned `packageManager` value such as
  `pnpm@10.11.0+sha512...`.
- Quick checks:
  Inspect every workflow that uses `pnpm/action-setup`. If the workflow passes
  `with.version` while the root `package.json` also declares `packageManager`,
  the action sees two pnpm targets.
- Root cause:
  `pnpm/action-setup` reads `packageManager` from `package.json` by default.
  Passing a separate `version` input duplicates the same version source, and an
  integrity-pinned `packageManager` string makes the mismatch explicit.
- Fix:
  Keep `package.json` as the single pnpm version source. Remove the
  `with.version` input from `pnpm/action-setup` steps instead of weakening the
  root `packageManager` integrity pin.
- Validation:
  Search workflows for `pnpm/action-setup` and confirm no step still passes a
  `version` input. Push a new commit to rerun the PR checks.

### macOS updates fail from a mounted DMG

- Symptom:
  A packaged macOS build can check for and download an update, but clicking
  install appears to do nothing or logs an updater error such as
  `Cannot update while running on a read-only volume`. The desktop log shows
  the app executable under `/Volumes/.../Tutti.app`, and the daemon may stop
  briefly because the update install flow began before the updater rejected the
  read-only volume.
- Quick checks:
  Inspect `tutti-desktop.log` for `process.execPath`, updater errors, or
  managed daemon start lines that point under `/Volumes`. Confirm whether the
  user launched Tutti directly from a mounted `.dmg` instead of the copy in
  `/Applications`.
- Root cause:
  macOS mounts compressed DMG installers as read-only volumes. Electron's macOS
  updater cannot replace an app bundle that is running from that volume, so the
  failure is an install-location problem rather than a dead `tuttid` process.
- Fix:
  In packaged macOS builds, detect `/Volumes` startup before desktop services
  and managed `tuttid` are created. Prompt the user to move Tutti to
  `/Applications`, call Electron's application-folder move when accepted, and
  quit rather than continuing from the mounted image. Development builds must
  skip this guard so local Electron runs keep working.
- Validation:
  Cover the guard with tests for development mode, non-macOS platforms,
  `/Applications`, `/Volumes`, declined installation, successful automatic
  move, and failed automatic move. Run the desktop tests, desktop typecheck, and
  i18n check because the guard uses Electron dialog copy.
- References:
  [macosApplicationInstallGuard.ts](../../apps/desktop/src/main/macosApplicationInstallGuard.ts)
  [bootstrap.ts](../../apps/desktop/src/main/bootstrap.ts)
  [desktop-release.md](./desktop-release.md)

### App Center list requests repeatedly log runtime preload

- Symptom:
  `tuttid` logs repeated `workspace app runtime preload started` and
  `workspace app runtime preload completed` lines while App Center is merely
  open or refreshing, even when the user is not installing an app.
- Quick checks:
  Trace the call path from `ListWorkspaceApps` to
  `AppCenterService.List`. A list or catalog refresh request should not call
  `AppRunner.PreloadRuntimeForProfile` or the managed runtime resolver.
- Root cause:
  Treating App Center list/read requests as an opportunity to prepare runtimes
  gives a pure read operation hidden background side effects. Frequent renderer
  refreshes then turn a fast idempotent runtime check into noisy repeated logs.
- Fix:
  Keep passive runtime preloading in daemon startup or another explicit
  runtime-preparation workflow. Install, launch, retry, and enabled-app start
  paths may still resolve runtimes because they actually need executable app
  runtimes.
- Validation:
  Add or run service coverage that `AppCenterService.List` returns visible
  uninstalled apps without invoking the runtime resolver.
- References:
  [apps.go](../../services/tuttid/service/workspace/apps.go)
  [apps_test.go](../../services/tuttid/service/workspace/apps_test.go)

### Workspace App Runner health checks time out only during full validation

- Symptom:
  Focused `go test ./service/workspace` runs pass, but `pnpm check:full` reports
  several healthy App Runner fixtures as `failureReason="healthcheck"` after
  the full timeout.
- Quick checks:
  Inspect `runtime.log`, identify the exact resolved interpreter or runtime,
  and compare it with `sys.executable` (Python) or the actual managed Node
  binary. Also compare the failing app port with concurrent loopback listeners
  before increasing any timeout.
- Root cause:
  Full validation creates enough process load that a version-manager shim chain
  used by a test fixture can consume most of the health-check budget before the
  test server begins listening. Independently, asking the kernel for an
  ephemeral port and closing that listener before runtime resolution leaves a
  time-of-check/time-of-use window in which another process can claim the
  intended address.
- Fix:
  Test fixtures must resolve and delegate directly to the real interpreter
  reported by `sys.executable` rather than to a version-manager shim. Production
  startup must keep the loopback listener reserved while resolving the runtime
  and preparing files and environment, then release it immediately before
  starting the app process. Do not mask either issue by increasing the
  health-check timeout.
- Validation:
  Verify the fixture path resolves to a real executable, a competing listener
  cannot bind while the reservation is active, and it can bind after release.
  Run the healthy Python and managed-Node App Runner cases repeatedly, then
  rerun `pnpm check:full` under its normal concurrent load.
- References:
  [apps_runner.go](../../services/tuttid/service/workspace/apps_runner.go)
  [apps_runner_helpers.go](../../services/tuttid/service/workspace/apps_runner_helpers.go)
  [apps_runner_helpers_test.go](../../services/tuttid/service/workspace/apps_runner_helpers_test.go)

### Workspace app uninstall fails on cached manifest validation

- Symptom:
  App Center uninstall fails with a renderer `TuttidProtocolError` such as
  `scan workspace app package version: app manifest references.listEndpoint is required when references is provided`.
- Quick checks:
  Inspect `tuttid.db` `app_packages.manifest_json` for the target app. A legacy
  row may have `references` without `references.listEndpoint`, even when the
  currently published catalog manifest is valid.
- Root cause:
  The unused remote built-in uninstall cleanup path needs durable file metadata
  such as `package_dir`, but a full package-version read parses and validates
  `manifest_json`. If an old cached package was valid under an older manifest
  contract but invalid under the current one, cleanup can be blocked before it
  deletes the installation.
- Fix:
  Keep normal package reads strict, but use a manifest-free file-record query
  for the unused remote built-in uninstall cleanup path that only needs package
  directories. Do not treat historical manifest validation failures as a reason
  to prevent uninstall.
- Validation:
  Add SQLite coverage that file records can be listed for an invalid manifest
  while full package-version reads still fail, plus App Center service coverage
  for uninstalling an unused remote built-in app with an invalid cached package
  version.
- References:
  [sqlite_apps.go](../../services/tuttid/data/workspace/sqlite_apps.go)
  [app_packages.go](../../services/tuttid/service/workspace/app_packages.go)

### Workspace app update reopens the old dock window

- Symptom:
  After updating a running workspace app, clicking the app from the dock still
  shows the old UI or old port until Tutti itself is restarted.
- Quick checks:
  Inspect the App Center snapshot for `installed_pending_restart` while a
  matching `workspace-app-webview` node still exists. Dock debug logs showing
  `clickResolution.kind = "focus-node"` for that app mean the launch resolver
  is being bypassed.
- Root cause:
  Workbench dock single-instance entries focus a matching node before launching.
  If a workspace app is waiting for restart and the dock entry still uses the
  default click behavior, clicking the dock can restore the stale webview
  instead of entering `resolveWorkspaceAppCenterLaunchRequest` and
  `restartAndOpenApp`.
- Fix:
  Route `installed_pending_restart` workspace app dock clicks through the
  launch request path even when a stale webview node still matches the dock
  entry. Keep normal `running` apps on the default focus path so existing app
  state is preserved.
- Validation:
  Run the workspace app-center contribution tests and the workspace workbench
  surface dock click-resolution tests that cover pending-restart launch
  routing.
- References:
  [workspaceAppCenterContribution.tsx](../../apps/desktop/src/renderer/src/features/workspace-app-center/services/internal/workspaceAppCenterContribution.tsx)
  [workspaceAppCenterLaunchRequest.ts](../../apps/desktop/src/renderer/src/features/workspace-app-center/services/internal/workspaceAppCenterLaunchRequest.ts)
  [dockEntries.ts](../../packages/workbench/surface/src/host/dockEntries.ts)

### Load unpacked project roots with source manifests

- Symptom:
  App Center's Load unpacked action rejects an app repository even though
  `.tutti/dev-app/tutti.app.json` and `.tutti/dev-app/bootstrap.sh` are valid.
- Quick checks:
  Run `services/tuttid/service/workspace/app_factory_reference/scripts/check_local_dev_app.py <project-root>`.
  If the project root also contains a publishable source `tutti.app.json`, make
  sure the daemon and checker resolve `.tutti/dev-app` before the root manifest.
- Root cause:
  App repositories can keep a release source manifest at the project root while
  using `.tutti/dev-app` as the Chrome-style local debug wrapper. If local app
  loading treats the root manifest as authoritative first, it may validate the
  source manifest as a package and fail on package-local files such as
  `bootstrap.sh`, `icon.png`, or `tutti.cli.json`.
- Fix:
  Prefer `.tutti/dev-app/tutti.app.json` when a selected project root contains
  both a nested dev app and a root source manifest. Directly selected app
  package directories still load from their own `tutti.app.json`.
- Validation:
  Add or run service coverage for a project root with both manifests, then run
  the local debug checker on that project root.
- References:
  [app_local.go](../../services/tuttid/service/workspace/app_local.go)
  [check_local_dev_app.py](../../services/tuttid/service/workspace/app_factory_reference/scripts/check_local_dev_app.py)

### External PR review approvals do not refresh gate status

- Symptom:
  An external contributor's PR has an internal approval, but GitHub still shows
  a red `external-pr-review-gate / external-pr-review-gate` check, often next
  to a green `external-pr-review-gate` commit status.
- Quick checks:
  Inspect the failing run event with `gh run view <run-id> --json event`. If
  the event is `pull_request_review`, check the log for missing
  `TUTTI_RD_MEMBERS` or `Resource not accessible by integration` when creating
  a commit status.
- Root cause:
  `pull_request_review` workflows for external PRs can run with reduced token,
  variable, and secret access. They are not a reliable place to write the
  branch-protection status. A direct review-event gate can also create a second
  check run with the same job name as the trusted `pull_request_target` gate.
- Fix:
  Keep the status-writing gate on trusted `pull_request_target` or
  `workflow_run` execution. If approvals must refresh the gate automatically,
  use a low-privilege `pull_request_review` signal workflow and a trusted
  `workflow_run` refresh workflow that resolves the PR and calls the reusable
  gate.
- Validation:
  Confirm the old caller workflow no longer directly invokes the gate from
  `pull_request_review`. After an internal approval, expect a signal run and a
  refresh run; the refresh run should update the `external-pr-review-gate`
  commit status to match the latest approved, requested-changes, or dismissed
  review state.
- References:
  [.github/workflows/external-pr-review-gate.yml](../../.github/workflows/external-pr-review-gate.yml)
  [.github/workflows/external-pr-review-gate-review-signal.yml](../../.github/workflows/external-pr-review-gate-review-signal.yml)
  [.github/workflows/external-pr-review-gate-review-refresh.yml](../../.github/workflows/external-pr-review-gate-review-refresh.yml)

### Browser CLI cold start timeout looks like an unreachable daemon

- Symptom:
  An agent runs a command such as `tutti-dev browser list-pages` and gets
  `daemon is not reachable`, but desktop and daemon logs show `tuttid` is
  running and a Chrome or browser-use process may still appear.
- Quick checks:
  Confirm the listener file under the active `TUTTI_STATE_DIR` has a live
  address and token, then run `tutti-dev status --json`. If status succeeds
  but the browser command fails after roughly the CLI client timeout, inspect
  whether the first browser command is lazily starting `chrome-devtools-mcp` or
  another browser backend. For browser backend overrides, inspect
  `TUTTI_BROWSER_MCP_COMMAND`, `TUTTI_BROWSER_MCP_ARGS`, and the packaged
  desktop's internal `TUTTI_BROWSER_MCP_ENTRY_PATH` handoff. Packaged desktop
  handoffs should launch that vendored entry with the daemon's managed
  `node-static` runtime, not a bare `node` from the user's `PATH`.
- Root cause:
  Browser commands can do a cold start on first use. The daemon may launch the
  browser backend while the CLI HTTP request is still waiting for the daemon to
  finish the tool call. If the CLI client times out first and collapses every
  transport error into `daemon is not reachable`, the message describes the
  timeout incorrectly instead of the daemon's actual reachability.
- Fix:
  Keep the CLI daemon client timeout long enough for browser backend cold
  starts, and report request timeouts separately from connection failures.
  Avoid treating a visible browser window as proof that the browser tool call
  has completed.
- Validation:
  Add CLI client tests for the default timeout and timeout-specific error
  message. For a live smoke test, verify `tutti-dev status --json` succeeds and
  then run the browser command again after the first cold start settles.
- References:
  [client.go](../../apps/cli/internal/daemon/client.go)
  [session.go](../../services/tuttid/service/browser/session.go)
  [command.go](../../services/tuttid/service/browser/command.go)

### Agent sandbox cannot reach local daemon

- Symptom:
  An AgentGUI-backed Codex turn runs a dynamic Tutti CLI command such as
  `tutti-dev automation --help` and gets `daemon is not reachable`, while
  `~/.tutti-dev/run/tuttid.listener.json` exists and the desktop daemon is
  running.
- Quick checks:
  Inspect the turn context in the provider session JSONL. If
  `network_access=false`, a plain `exec_command` cannot reach localhost/IPC.
  For Codex sessions, also confirm the command was not rerun with
  `sandbox_permissions=require_escalated`. Other providers need their own
  local-daemon-capable shell/runtime path, not Codex-specific sandbox syntax.
- Root cause:
  Dynamic CLI scopes fetch command capabilities from the local daemon before
  printing scope help. In a sandboxed provider command environment, localhost
  access can be blocked even though the daemon is reachable from the host.
- Fix:
  In agent environments, keep the CLI's transport failure message explicit
  about the sandbox but provider-neutral. Put provider-specific recovery steps
  in the injected runtime policy: Codex can use
  `sandbox_permissions=require_escalated`, while ACP providers should be told to
  use an execution environment with localhost/IPC access and not to invent Codex
  flags.
- Validation:
  Add CLI daemon-client coverage that non-agent failures keep the plain
  `daemon is not reachable` message, while agent failures include the
  localhost/IPC execution-environment hint. Add provider policy coverage so only
  Codex receives `sandbox_permissions=require_escalated`.
- References:
  [client.go](../../apps/cli/internal/daemon/client.go)
  [run.go](../../apps/cli/internal/app/run.go)

### macOS Gatekeeper dialogs appear during Codex provider probing

- Symptom:
  Opening an app or surface that reads agent composer options, provider status,
  or capability catalog triggers repeated macOS warnings that `codex` may harm
  the computer.
- Quick checks:
  Resolve the active Codex binary from `tuttid` logs or by running with the
  same daemon environment. Then inspect the native binary behind the npm shim
  with `spctl --assess --type execute -vv <native-codex-path>`. If it reports
  `CSSMERR_TP_CERT_REVOKED`, remove or reinstall that specific Codex package.
- Root cause:
  Provider status and composer capability discovery intentionally start Codex
  commands such as `codex login status` and `codex app-server`. If the daemon
  resolves an older nvm global Codex package whose Developer ID certificate has
  been revoked, each otherwise harmless background probe can become a
  Gatekeeper dialog. This can happen even when `which codex` in the user's shell
  points at a newer working Codex if the daemon command resolver places scanned
  nvm fallback directories before the real PATH.
- Fix:
  Respect the daemon PATH before scanned nvm fallback directories, and sort nvm
  fallback directories by Node version so fallback resolution does not pick the
  oldest installed Node first. Do not automatically remove attributes or delete
  arbitrary user-managed Codex binaries from Tutti; user repair scripts should
  only move Codex packages that `spctl` explicitly reports as certificate
  revoked, and should keep a backup.
- Validation:
  Run `go test ./runtimecmd` and `go test ./runtime` from
  `packages/agent/daemon`, plus `go test ./service/agentstatus` from
  `services/tuttid`. Verify provider status logs resolve `codex` to the same
  npm shim the user expects from PATH, unless PATH lacks Codex and the resolver
  intentionally falls back to a scanned nvm install.
- References:
  [resolver.go](../../packages/agent/daemon/runtimecmd/resolver.go)

### Codex provider install fails with missing npm

- Symptom:
  Agent setup or the onboarding flow repeatedly reports Codex install failures,
  and `tuttid` logs show `installerKind=codex_cli_latest`, `exitCode=127`, and
  `stderr="zsh:1: command not found: npm"` for every npm registry attempt.
- Quick checks:
  Search `tuttid.log` for `agent provider install step failed` and
  `codex_cli_latest`. If each registry fails in milliseconds with exit code
  `127`, stop investigating registry reachability; the command never reached
  npm networking.
- Root cause:
  The Codex CLI installer is daemon-owned but shells out through the daemon
  environment. Packaged desktop launches may not expose a user-managed `npm` on
  `PATH`, even though Tutti already has a managed Node runtime for workspace app
  and external-agent npm work.
- Fix:
  Resolve user `npm` first for compatibility, then fall back to the Tutti
  managed Node runtime's `npm` before running
  `npm install -g --prefix <stable-user-prefix> @openai/codex --include=optional`.
  Keep the install prefix in a resolver-searched user directory such as
  `~/.local` so the installed `codex` remains discoverable after install.
- Validation:
  Add or run service coverage for a daemon environment with no user `npm` and a
  ready managed Node runtime. Then run `pnpm lint:go` and
  `cd services/tuttid && go test ./service/agentstatus`.
- References:
  [installer_codex_cli.go](../../services/tuttid/service/agentstatus/installer_codex_cli.go)
  [runtime.go](../../services/tuttid/service/managedruntime/runtime.go)

### Malformed user skill frontmatter breaks skill discovery

- Symptom:
  Agent logs include `failed to load skill ... missing YAML frontmatter
delimited by ---`, and the composer skill picker may show partial or
  confusing skill results.
- Quick checks:
  Search daemon logs for `skill_frontmatter_invalid`, then inspect the logged
  `skillPath`. User-owned `~/.codex/skills/*/SKILL.md` and
  `~/.agents/skills/*/SKILL.md` files must start with a `---` line and include
  a closing `---` line before the body.
- Root cause:
  Provider-native skill loaders expect delimited YAML frontmatter. If Tuttid
  exposes a malformed user skill into provider runtime state, or includes it in
  composer skill options, one bad local skill can pollute diagnostics around
  otherwise valid skills.
- Fix:
  Skip user Codex skill folders with malformed frontmatter before exposing them
  under the session `CODEX_HOME/skills`, and skip malformed provider skills
  during composer skill option discovery so valid sibling skills continue to be
  recognized. Emit a structured warning with
  `error_code=skill_frontmatter_invalid` whenever a malformed skill is skipped.
- Validation:
  Add tests with malformed personal `.codex` and `.agents` skills beside valid
  skills, then run `pnpm lint:go` and
  `cd services/tuttid && go test ./... && go build ./...`.
- References:
  [codex.go](../../services/tuttid/service/agentsidecar/codex.go)
  [skill_options.go](../../services/tuttid/service/agent/skill_options.go)

### Browser Node failed navigation renders a blank panel

- Symptom:
  Opening an unreachable URL or an HTTP error page in Browser Node shows an
  empty panel or `about:blank`/Chromium error state instead of the package error
  card.
- Quick checks:
  Inspect desktop logs for `Browser Node guest navigation failed` or
  `Browser Node guest navigation returned HTTP error`, then confirm the
  renderer runtime keeps `error` after later `state` events. In DevTools, do
  not stop at the `<webview src="about:blank">`; verify whether the React error
  card is present in the DOM and whether a later state event removed it.
- Root cause:
  Electron emits several events for the same failed navigation. If
  `did-fail-load` or an HTTP status error emits an error before a later
  `publishState`, a runtime reducer that clears errors from ordinary state
  updates can erase the error card and leave only the blank webview. Browser
  event subscriptions tied only to mounted node components can also miss events
  while the workbench node body is not mounted.
- Fix:
  Treat `did-fail-load` and HTTP `did-navigate` status codes as Browser Node
  navigation failures, publish any immediate state first, and emit the final
  error after it. Keep runtime errors through non-loading state updates and
  ignore Chromium internal error URLs such as `chrome-error://chromewebdata/`
  when preserving the user-facing URL. Keep a workspace-level browser service
  connected to the Browser Node feature so host events are not owned only by
  React component mount effects.
- Validation:
  Add package tests that HTTP `>=400` emits `navigation-failed`, that failed
  navigations leave the error as the final event, that `did-fail-load` and
  `loadURL` rejection are not double-counted, and that runtime errors survive
  Chromium error-page state. For desktop integration, add coverage that browser
  events update runtime state without mounting the Browser Node component.
- References:
  [guestManager.ts](../../packages/browser/workbench-node/src/electron-main/guestManager.ts)
  [runtimeStore.ts](../../packages/browser/workbench-node/src/core/runtimeStore.ts)
  [workspaceBrowserService.ts](../../apps/desktop/src/renderer/src/features/workspace-workbench/services/internal/workspaceBrowserService.ts)
  [BrowserNode.tsx](../../packages/browser/workbench-node/src/react/BrowserNode.tsx)

### IME composition breaks fuzzy search or controlled search inputs

- Symptom:
  Chinese, Japanese, or Korean input cannot be committed in a fuzzy search or
  mention picker. Pressing Enter to accept an IME candidate may select a
  highlighted result, submit a search, or clear/replace the partially composed
  text.
- Quick checks:
  Inspect any `keydown` handler that consumes `Enter` or `Tab` while a menu is
  open. Also inspect controlled `input[type="search"]` fields whose `value`
  comes from async search/controller state.
- Root cause:
  IME candidate confirmation is delivered through composition-aware keyboard
  events. If menu shortcuts do not check `isComposing` or the `keyCode/which`
  `229` fallback, the app treats candidate confirmation as a command. If a
  controlled search input pushes every composition update through async search
  state, stale parent values can overwrite the local composing buffer.
- Fix:
  In fuzzy/menu key handlers, return before command handling when
  `event.isComposing`, `event.nativeEvent.isComposing`, `keyCode === 229`, or
  `which === 229`. For controlled search inputs, keep a local value during
  `compositionstart`/`compositionend`, commit to the controller on
  `compositionend`, and ignore stale parent values until the parent catches up.
- Validation:
  Add a unit test for the IME guard or input sync state, then manually type a
  Chinese query and confirm Enter accepts the candidate instead of selecting a
  result or submitting the field.
- References:
  [richTextIme.ts](../../packages/ui/rich-text/src/editor/richTextIme.ts)
  [useComposedInputValue.ts](../../packages/ui/react-hooks/src/useComposedInputValue.ts)
  [WorkspaceFileReferencePickerTree.tsx](../../packages/workspace/file-reference/src/ui/internal/reference/WorkspaceFileReferencePickerTree.tsx:131)
  [IssueManagerSidebarSections.tsx](../../packages/workspace/issue-manager/src/ui/internal/shell/IssueManagerSidebarSections.tsx:190)

### IME composition leaks native input into xterm terminals

- Symptom:
  Chinese, Japanese, or Korean text appears in a workspace terminal, but using
  Space or Enter to commit the candidate sends extra or strange input into the
  PTY, leaving the shell prompt or terminal display in an unexpected state.
- Quick checks:
  Inspect custom `attachCustomKeyEventHandler` logic before suspecting the PTY
  or websocket encoding. In xterm 6, the custom key handler runs before
  `CompositionHelper.keydown`; returning `false` skips that xterm path but does
  not automatically prevent the browser's hidden textarea from receiving native
  input.
- Root cause:
  A guard that suppresses a post-composition commit key by only returning
  `false` can still allow the browser default action to mutate xterm's textarea.
  The later xterm `input` or delayed composition send can then forward polluted
  textarea content as terminal input.
- Fix:
  During active composition, do not call `preventDefault`; the browser and IME
  need native composition behavior. For post-composition commit-key suppression,
  call `preventDefault` and `stopPropagation` before returning `false`, and keep
  the short suppression window open for repeated native key events.
- Validation:
  Add unit coverage that active composition is not prevented, post-composition
  commit keys are prevented, and repeated native key events within the window
  stay suppressed. Manually verify Chinese IME candidate commit with Space and
  Enter in the workspace terminal.
- References:
  [terminalImeInputGuard.ts](../../packages/workspace/terminal/src/react/terminalImeInputGuard.ts)
  [terminalSurfaceRuntime.ts](../../packages/workspace/terminal/src/react/terminalSurfaceRuntime.ts)

### Post-composition suppression window swallows real terminal input

- Symptom:
  After committing Chinese IME text in a workspace terminal, the next quick
  keystroke is intermittently lost: Enter pressed right after the candidate
  commits does not execute the command (it must be pressed twice), fast typing
  drops the first letter of the next word, or a full-width punctuation mark
  typed immediately after a commit never reaches the PTY.
- Quick checks:
  Reproduce with fast input — commit a candidate with Space, then press Enter
  or type the next character within ~80ms. Losses that disappear when typing
  slowly point at the IME guard's post-composition window, not the PTY.
- Root cause:
  The guard suppressed every unmodified key for a fixed window after
  `compositionend` to swallow ghost commit-key events. Only keys that can
  commit a candidate (Enter, Escape, Space, digit selection keys) can replay
  after `compositionend`; blanket suppression also swallowed genuine next
  keystrokes, and blocking keyCode 229 keydowns kept xterm's
  `CompositionHelper._handleAnyTextareaChanges` from forwarding IME
  punctuation entered right after a commit.
- Fix:
  Inside the window, suppress only commit-capable keys (Enter, Escape, Space,
  digits); let all other keys through so xterm's own keyCode 229 handling
  still runs. Ghost events replay before the physical key is released, so
  close the window as soon as a keyup arrives outside composition — any later
  keydown is genuine user input, including genuine digits.
- Validation:
  Unit-cover letters and `Process` keys passing through the window, keyup
  closing the window so a repeated Enter or digit is processed, and commit
  keys (including digits) staying suppressed. Manually commit with Space then
  immediately press Enter, select a candidate with a digit key, and type
  full-width punctuation right after a commit.
- References:
  [terminalImeInputGuard.ts](../../packages/workspace/terminal/src/react/terminalImeInputGuard.ts)

### Agent GUI app mentions show unavailable workspace apps

- Symptom:
  Agent GUI or rich-text `@` app search shows App Center apps that are not
  installed or are disabled. A related slow path is the picker waiting on agent
  provider auth/status checks before showing app candidates.
- Quick checks:
  Confirm the renderer calls the daemon-owned
  `listWorkspaceAppMentionCandidates` client method instead of
  `listCliCapabilities(..., { includeHidden: true })`. In the daemon, confirm
  the mention endpoint calls App Center `List` for app visibility and calls
  CLI capabilities only with `SkipCapabilityFilters: true` for metadata.
- Root cause:
  CLI capability listing is a command-routing surface, not an app picker
  visibility contract. Using the filtered CLI path can trigger provider
  availability/auth checks; using the hidden CLI path avoids the slow checks but
  exposes uninstalled or disabled app capabilities unless App Center visibility
  is applied by the daemon.
- Fix:
  Keep Agent GUI app mention candidates behind
  `/v1/workspaces/{workspaceID}/agent-context/workspace-app-mentions`. The
  daemon should include real App Center apps only when installed and enabled,
  merge cheap CLI command/search metadata without provider filters, and expose
  CLI pseudo apps only when they do not correspond to a known App Center app.
- Validation:
  Add route-level daemon tests for installed, disabled, uninstalled, and CLI
  pseudo apps. Add renderer tests that the `workspace-app` provider consumes
  mention candidates and only reads the cached agent-provider status snapshot
  when hiding unavailable agent pseudo apps.
- References:
  [daemon_app_mentions.go](../../services/tuttid/api/daemon_app_mentions.go)
  [desktopRichTextAtService.ts](../../apps/desktop/src/renderer/src/features/rich-text-at/services/internal/desktopRichTextAtService.ts)
  [desktopAgentProviderStatusService.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/internal/desktopAgentProviderStatusService.ts)

### Agent GUI provider tab shows fused or stale conversations

- Symptom:
  Switching the Agent GUI aggregation rail between All, Cursor, Codex, or Claude
  leaves the middle list and right detail panel out of sync. A provider tab can
  still show other providers' sessions, or the right panel keeps the previous
  agent after the middle list already changed.
- Quick checks:
  Inspect `workspace_agent_sessions.agent_target_id` for legacy Cursor rows. Old
  Cursor imports may be missing `agent_target_id` while still carrying
  `provider=cursor`. Confirm the active `conversationFilter` in the controller
  and the per-query `agentGuiConversationListStore` projection for the selected
  `local:<provider>` target.
- Root cause:
  Conversation retention in `agentGuiConversationListStore` previously kept
  every targetless session under any agent-target tab. The rail also merged
  unfiltered store conversations into runtime sections, and filter switches did
  not always re-project the shared list or clear an active conversation outside
  the new filter.
- Fix:
  Match agent-target tabs with `matchesAgentGUIConversationSummaryFilter`, using
  `session.provider` as a fallback for legacy `local:<provider>` targets.
  Backfill Cursor `agent_target_id` in daemon storage, re-project the list store
  when `conversationFilter` changes, filter rail merges in `AgentGUINodeView`,
  and open the selected target home composer when the active conversation no
  longer matches the tab.
- Validation:
  Run
  `pnpm --dir packages/agent/gui exec vitest run --environment jsdom agent-gui/agentGuiNode/model/agentGuiConversationFilter.spec.ts contexts/workspace/presentation/renderer/agentGuiConversationList/agentGuiConversationListStore.spec.ts agent-gui/agentGuiNode/controller/useAgentGUINodeController.spec.tsx -t "opens the selected target home composer when the active conversation is outside the new rail filter"`,
  then `cd services/tuttid && go test ./data/workspace/...`.
- References:
  [agentGuiConversationFilter.ts](../../packages/agent/gui/agent-gui/agentGuiNode/model/agentGuiConversationFilter.ts)
  [agentGuiConversationListStore.ts](../../packages/agent/gui/contexts/workspace/presentation/renderer/agentGuiConversationList/agentGuiConversationListStore.ts)
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)
  [AgentGUINodeView.tsx](../../packages/agent/gui/agent-gui/agentGuiNode/AgentGUINodeView.tsx)
  [agent_store.go](../../services/tuttid/data/workspace/agent_store.go)

### Agent GUI no-project sessions appear under a user project

- Symptom:
  A conversation started with the "No project" selection appears in the Agent
  GUI rail under a parent user-project group such as the user's home directory.
  Imported Codex or Claude Code conversations with `cwd` equal to `$HOME` can
  show the same symptom even though the user never selected a project.
- Quick checks:
  Inspect the session `cwd` from the activity snapshot. Generated no-project
  sessions should resolve as no-project before `cwd` is matched against parent
  user-project paths. For imported sessions, inspect `runtimeContext` for the
  daemon-owned `externalImportNoProject` marker. Check both the in-memory
  `rememberNoProjectPath` path and the restart fallback that recognizes
  `Documents/tutti/session-<uuid>`. Codex external history can also record its
  own scratch cwd under `Documents/Codex/<yyyy-mm-dd>/<conversation>`.
- Root cause:
  Conversation project grouping is a view-model join of `cwd x userProjects`.
  If a generated no-project cwd is not recognized before prefix/parent project
  matching, the longest-parent project match can assign the session to a broad
  project such as `$HOME`. Keep generated-path recognition in the host
  `isNoProjectPath` callback because it has the user home-directory context;
  a package-level suffix check would misclassify real projects that contain a
  `Documents/tutti/session-<uuid>` subdirectory. External import has a similar
  trap because provider transcripts may record `$HOME` or a provider-owned
  scratch working directory as the cwd when no project was selected; that intent
  must be persisted as session metadata rather than inferred later from
  user-project prefix matching.
- Fix:
  Persist Agent GUI rail grouping in daemon-owned
  `workspace_agent_sessions.rail_section_*` fields from the shared
  `services/tuttid/data/workspace` classifier. Migration and session-state
  upsert should both use that classifier, matching exact user projects first,
  then preserving no-project/provider scratch cwd shapes as conversations, then
  applying longest parent-project matches. Do not rederive historical rail
  assignment from the current user-project list during read pagination; keep
  existing rail fields stable when a session's final cwd has not changed.
- Validation:
  Run
  `pnpm --filter @tutti-os/agent-gui test -- agent-gui/agentGuiNode/model/agentGuiConversationModel.spec.ts`,
  `cd services/tuttid && go test ./service/agent ./api -run 'ExternalImport|ParseCodex|ParseClaude'`,
  `node --import ./test/register-asset-stub.mjs --test --experimental-strip-types ./src/renderer/src/features/workspace-user-project/services/internal/desktopWorkspaceUserProjectService.test.ts`
  from `apps/desktop`, then run `pnpm check:changed`.
- References:
  [external_import_parse.go](../../services/tuttid/service/agent/external_import_parse.go)
  [external_import_projects.go](../../services/tuttid/service/agent/external_import_projects.go)
  [agentGuiConversationModel.ts](../../packages/agent/gui/agent-gui/agentGuiNode/model/agentGuiConversationModel.ts)
  [desktopWorkspaceUserProjectService.ts](../../apps/desktop/src/renderer/src/features/workspace-user-project/services/internal/desktopWorkspaceUserProjectService.ts)
  [agentGuiConversationProjectResolver.ts](../../packages/agent/gui/agent-gui/agentGuiNode/model/agentGuiConversationProjectResolver.ts)
  [agentGuiConversationListStore.ts](../../packages/agent/gui/contexts/workspace/presentation/renderer/agentGuiConversationList/agentGuiConversationListStore.ts)

### Enterprise Remote Agent fails with `assignment_token_expired`

The LLM assignment token is intentionally short-lived (at most 60 seconds) and
must never be placed in a long-running Coding CLI environment. The runner starts
each Agent process with a process-scoped broker credential instead. Its broker
exchanges a fresh assignment token for every Responses/Messages request and
retries one expired-token response once. Restarting `runnerd` is only a temporary
recovery for deployments made before the broker image was installed.

### Enterprise Remote Agent create shows `[object Object]`

- Symptom:
  Submitting the first prompt from the Remote no-project composer returns to
  the home composer and shows `[object Object]`; no new daemon session appears.
- Quick checks:
  Confirm that the selected project is the no-project option and that the
  daemon session table has no matching create. Check whether Remote renderer
  activation called `createUserDocumentsProjectDirectory`; do not log prompt
  content or serialize opaque credential-bearing errors.
- Root cause:
  The Local no-project path creates a managed directory through the desktop
  host file API. Remote preload intentionally denies that API because the
  assignment workspace lives behind the Gateway. Calling the Local path aborts
  activation before daemon submission, and a denied structured error can lose
  its prototype across the isolated renderer boundary; `String(error)` then
  becomes `[object Object]`.
- Fix:
  Resolve Remote no-project activation directly to the assignment workspace
  root with `runtimeContext.noProject`, without invoking Local host files.
  Normalize structured error string fields and otherwise show the localized
  unknown-error fallback.
- Validation:
  Run the Remote no-project activity-service regression and the AgentGUI
  structured-error presentation regression, then create a real Remote Codex
  session with the no-project option.
- References:
  [workspaceAgentActivityService.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/internal/workspaceAgentActivityService.ts)
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)

### Root tools cannot resolve a workspace-owned dependency after a clean install

- Symptom:
  A repository-root test or helper fails with `ERR_MODULE_NOT_FOUND` for a
  dependency that is present in a child workspace package, while running the
  owning package's command succeeds.
- Quick checks:
  Compare the helper's file location with the package that declares the missing
  dependency. Reproduce after a clean `pnpm install`; an old hoisted symlink can
  hide the ownership error.
- Root cause:
  pnpm resolves bare imports from the importing module's package scope. A tool
  under `tools/scripts` belongs to the root package and must not rely on a
  dependency declared only by `apps/desktop` or another child workspace.
- Fix:
  Keep the dependency in its owning package. If the root tool deliberately
  launches that package's runtime, resolve it lazily with `createRequire`
  rooted at the owning package's `package.json`; do not add an unrelated root
  dependency or depend on hoisting.
- Validation:
  Run the focused root tool test and `pnpm test:tools` after restoring a strict
  workspace install.
- References:
  [run-desktop-enterprise-remote-client-smoke.mjs](../../tools/scripts/run-desktop-enterprise-remote-client-smoke.mjs)

### Async side-effect tests exhaust polling before filesystem work runs

- Symptom:
  A test that starts an asynchronous workflow intermittently reports that an
  expected callback never ran under `pnpm check:changed`, while the same test
  usually passes alone. The failure can consume many polling attempts in only a
  few milliseconds.
- Quick checks:
  Look for fixed-count loops around `setImmediate`, `queueMicrotask`, or zero
  delay timers while the workflow also awaits filesystem, network, or process
  I/O.
- Root cause:
  A count of scheduler turns is not an elapsed-time bound and does not prove an
  I/O callback had an opportunity to run. Under concurrent validation, a test
  can exhaust its check-phase polling loop before the owning side effect reaches
  the I/O phase.
- Fix:
  Have the mocked boundary resolve an explicit promise when the observable side
  effect occurs, and wait on that promise with one bounded wall-clock timeout.
  Do not hide a product race by merely increasing a spin count.
- Validation:
  Repeat the focused test at least 20 times, then run the full package test and
  `pnpm check:changed` under normal concurrency.
- References:
  [electronAuthentication.test.ts](../../apps/desktop/src/main/enterprise/electronAuthentication.test.ts)

### Electron main/preload crashes on a workspace package `.ts` export

- Symptom:
  Desktop development starts the renderer, then Electron throws
  `TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"` for a
  path under `packages/.../src`.
- Quick checks:
  Inspect the package named in the stack trace and any bundled workspace package
  that imports it.
  Run `pnpm check:electron-runtime-boundaries` to confirm whether the package is
  being externalized in Electron main/preload instead of bundled.
- Root cause:
  Local workspace packages intentionally export source files for monorepo
  development. Electron main/preload can only execute those packages when
  `electron-vite` bundles them. If a bundled workspace package imports another
  workspace package that is not also listed in the `externalizeDepsPlugin`
  `exclude` list, Node may try to load the transitive package's raw `.ts`
  export at runtime.
- Fix:
  Add the source-exporting workspace package, including transitive workspace
  dependencies reached by bundled main/preload code, to
  `apps/desktop/electron.vite.config.ts` `externalizeDepsPlugin({ exclude })`.
  Prefer narrow non-UI package subpaths for Electron runtime imports so the
  bundle does not pull React-facing barrels into main/preload.
- Validation:
  Run `pnpm check:electron-runtime-boundaries` and
  `pnpm --filter @tutti-os/desktop build`.
- References:
  [apps/desktop/electron.vite.config.ts](../../apps/desktop/electron.vite.config.ts)
  [tools/scripts/check-electron-runtime-boundaries.mjs](../../tools/scripts/check-electron-runtime-boundaries.mjs)

### Agent session restore breaks when durable snapshot ownership is split

- Symptom:
  Workspace agent sessions still appear recoverable after a renderer refresh,
  but after a `tuttid` restart the session list is empty, the detail pane
  falls back to an unavailable state, or a newly reported session overwrites
  older history for the same workspace.
- Quick checks:
  Confirm `services/tuttid/data/workspace` has a durable snapshot row for the
  workspace and that `services/tuttid/wiring.go` hydrates the in-memory agent
  activity store from it before new runtime reports are applied.
  If restore reads use a different source than write-time projection, verify
  both `List/Get` and message-history queries are reading the same durable
  snapshot shape.
  If the durable row has `provider_session_id` but ACP returns
  `Resource not found`, confirm the restore path re-runs the agent sidecar
  preparer and passes the prepared runtime environment, such as the per-session
  `CODEX_HOME`, into runtime resume.
- Root cause:
  Agent runtime reports are projected into an in-memory activity store, but
  restore paths survive daemon restarts only if the projected snapshot is also
  written to daemon-owned local state and reloaded before the next activity
  report. If only the renderer cache or only the daemon process memory holds
  the projection, session metadata and message history diverge after restart.
- Fix:
  Make `tuttid` own a durable agent snapshot in `data/workspace`, persist it
  from the activity-store update listener, and hydrate the in-memory activity
  store from that snapshot on first room tracking. Service-level
  session/message restore should read from the same durable snapshot source,
  and runtime mutations should on-demand resume a persisted session before
  accepting new input. Provider-session resume must use the same prepared
  sidecar runtime root and env as the original session, because provider ids
  are often scoped to provider-local state under that root.
- Validation:
  Add store round-trip coverage for the snapshot row, service tests that fall
  back to persisted sessions and resume them into runtime, then run
  `pnpm lint:go` plus `cd services/tuttid && go test ./... && go build ./...`.
- References:
  [service.go](../../services/tuttid/service/agent/service.go)
  [wiring.go](../../services/tuttid/wiring.go)

### Agent activity live updates fail after event schema changes

- Symptom:
  AgentGUI stays busy after a turn has finished, while durable
  `workspace_agent_sessions` state is already idle and daemon logs show
  `publish workspace agent activity update failed` with a
  `decode ... data: json: unknown field` error.
- Quick checks:
  Compare the new field in
  `packages/events/protocol/definitions/agent/activity.updated.event.json`,
  generated event protocol outputs, and the hand-written strict validators in
  `services/tuttid/service/eventstream/catalog.go`.
- Root cause:
  The shared business event schema and generated Go/TypeScript protocol files
  can be current while the daemon event-stream catalog still rejects the same
  payload through `DisallowUnknownFields` on a hand-written validation struct.
  The activity projection may persist the correct session state, but the live
  `agent.activity.updated` publish is rejected before the renderer runtime sees
  the settling patch.
- Fix:
  Keep `catalog.go` validation DTOs in sync with new event fields, especially
  for `agent.activity.updated` top-level, `session_update`, and `state_patch`
  payloads. Add a positive validator test for the new field, not only generated
  protocol checks.
- Validation:
  Run `go test ./services/tuttid/service/eventstream` and
  `pnpm check:event-protocol-generated` when event protocol sources changed.
- References:
  [catalog.go](../../services/tuttid/service/eventstream/catalog.go)
  [activity.updated.event.json](../../packages/events/protocol/definitions/agent/activity.updated.event.json)

### Agent approval controls submit stale permission requests after restart

- Symptom:
  After refreshing or restarting the app around a pending agent approval, the
  conversation may show the turn as ready or complete while an approval/cancel
  control still submits an old request id. Logs can include
  `permission request "...id..." is no longer live` or
  `agent session cancel skipped because no active turn exists`.
- Quick checks:
  Compare the durable agent session status with the runtime session status.
  If the persisted session is `working` or `waiting` but the resumed runtime is
  already idle/ready, verify the service reconciles the stale persisted turn
  before forwarding approve/cancel to the runtime. In the renderer, inspect the
  notification region as well as the in-conversation approval card; a stale
  toast can outlive the message-center waiting item.
- Root cause:
  Runtime permission requests are process-local. After a restart, durable
  activity can still contain an open turn whose provider-side request is no
  longer live. The backend must mark that restored turn idle/failed instead of
  forwarding stale approval or cancel actions. Renderer notifications also need
  to dismiss when the waiting item disappears from the activity snapshot.
- Fix:
  Reconcile stale persisted agent turns on session get/resume and before
  approve/cancel/interactive submit. Mark open tool-call messages in the latest
  turn failed, then report the session idle. Track active renderer approval
  toast ids and dismiss them when their waiting keys are no longer present.
- Validation:
  Add service tests for stale approve and cancel paths, then run
  `pnpm lint:go`, `cd services/tuttid && go test ./... && go build ./...`.
  For desktop UI, run `make dev-web`, trigger a command approval, approve from
  the conversation card, and confirm the waiting count and notification region
  both clear.
- References:
  [service.go](../../services/tuttid/service/agent/service.go)
  [activity_projection.go](../../services/tuttid/service/agent/activity_projection.go)
  [WorkspaceChrome.tsx](../../apps/desktop/src/renderer/src/features/workspace-workbench/ui/WorkspaceChrome.tsx)

### Claude SDK ExitPlanMode fails as interrupted after plan is ready

- Symptom:
  Claude Code SDK writes a plan, then `ExitPlanMode` appears failed with
  `request interrupted by application restart`. The composer or dock can briefly
  show a spinner, then clear without user approval.
- Quick checks:
  Compare runtime and durable session state. A live SDK interactive turn can
  report `Status=created` while `TurnLifecycle.ActiveTurnID` is non-empty and
  `TurnLifecycle.Phase=waiting_approval`. That is live, not stale. A bare
  runtime `Status=waiting` without `pendingInteractive`, a live background
  agent, or a non-empty active turn lifecycle is stale and should not block
  reconciliation.
- Root cause:
  Stale resume reconciliation is only for restored persisted turns whose
  provider callback no longer exists. If service read/ensure paths look only at
  runtime `Status`, they can misclassify a live SDK synthetic interactive turn
  as idle and mark the pending `ExitPlanMode` tool failed.
- Fix:
  Gate stale reconciliation with full runtime turn state: status, active turn
  id, and phase. Treat `submitted`, `working`, `running`, `streaming`,
  `waiting`, `waiting_approval`, `waiting_input`, and `awaiting_approval` with a
  non-empty active turn id as live. Also treat a runtime pending interactive
  prompt with a non-empty request id as live: a call message can reach durable
  storage before the corresponding turn-lifecycle patch, and stale
  reconciliation must not fail that just-created prompt during the race window.
  Do not treat runtime `Status=waiting` alone as live. When a pending
  interactive request fails or is canceled, emit the failed call and an
  interrupted turn completion so the controller and durable session leave
  `waiting_approval`.
  Only reconcile when no live runtime turn or pending interactive prompt is
  present, or when resuming from durable state after process loss.
- Validation:
  Add agent service tests for `Status=created` plus
  `TurnLifecycle.Phase=waiting_approval` and a synthetic active turn id. `Get`
  and `ensureRuntimeSessionResult` must not call stale reconciliation. Also add
  coverage for `Status=waiting` with no pending interactive/live turn, which
  must reconcile stale durable state.

### Codex ACP warns about user-level config as project-local config

- Symptom:
  Codex ACP startup logs include
  `Ignored unsupported project-local config keys` for user-level Codex config
  keys such as `model_provider`, `model_providers`, or `notify`.
- Quick checks:
  Inspect the session cwd and its parents for an accidental project root, such
  as a `.git` directory under `$HOME`, plus a sibling `.codex/config.toml`.
  Inspect the generated `codex-home/config.toml`; it should be a session-scoped
  file, not a symlink to the user's global Codex config.
- Root cause:
  Codex walks upward from the session cwd to identify the project root. If it
  reaches a parent directory that also contains `.codex/config.toml`, Codex can
  read the user's global config as project-local config, where user-level keys
  are unsupported.
- Fix:
  Codex sidecar preparation must treat `CODEX_HOME` as the run-scoped
  user-level Codex home for application-wide injection, not as a project root.
  Copy the user's `config.toml` into the run-scoped `codex-home`, then merge
  `project_root_markers = []` there so ACP sessions do not read accidental
  parent `.codex/config.toml` files as project-local config. Do not symlink the
  config, because the run may need session-specific config that must not mutate
  the global Codex config. Do not create marker files or directories in the
  user's cwd.
- Validation:
  Add or update `agentsidecar` tests that verify no cwd marker is created, the
  generated Codex config preserves user-level provider settings while disabling
  project root markers, and the user's global config is not modified. Run
  `pnpm lint:go` plus
  `cd services/tuttid && go test ./... && go build ./...`.
- References:
  [codex.go](../../services/tuttid/service/agentsidecar/codex.go)
  [preparer_test.go](../../services/tuttid/service/agentsidecar/preparer_test.go)

### Cursor sessions create project `.cursor/skills` or `AGENTS.md` changes

- Symptom:
  Starting a Cursor Agent session through Tutti leaves new Tutti-managed skill
  directories under the repository, such as `.cursor/skills/tutti-cli` or
  `.cursor/skills/tutti-cli-tutti-6`, or appends a `BEGIN TUTTI-RUNTIME`
  managed block to the tracked project `AGENTS.md`. The directories may
  accumulate across runs and the managed block can appear as a tracked working
  tree change.
- Quick checks:
  Inspect the session sidecar manifest for `provider-skill` entries pointing
  inside the workspace cwd. For current sessions, `TUTTI_CURSOR_PLUGIN_DIR`
  should point under the session runtime root, for example
  `~/.tutti-dev/agent/runs/<session>/cursor-plugin/tutti-cli`, and the Cursor
  ACP command should include `--plugin-dir <that-dir>` before `acp`. The
  project `AGENTS.md` should not receive a `TUTTI-RUNTIME` managed block for
  Cursor sessions.
- Root cause:
  Cursor supports local plugins via `cursor-agent --plugin-dir`, but the
  previous sidecar path reused project-local native skill installation and wrote
  Tutti injected skills to `cwd/.cursor/skills`. Repeated runs then allocated
  suffixed names instead of overwriting the session-owned materialization. The
  same Cursor preparation path also wrote provider instructions into
  `cwd/AGENTS.md`, which dirtied tracked repositories.
- Fix:
  Materialize Tutti Cursor skills as a session-scoped Cursor plugin with
  `.cursor-plugin/plugin.json` and `skills/*/SKILL.md`, expose it through
  `TUTTI_CURSOR_PLUGIN_DIR`, and start Cursor ACP as
  `cursor-agent --plugin-dir <plugin-dir> acp`. Keep user/project
  `.cursor/skills` discoverable for composer options, but never write Tutti
  injected skills or Tutti runtime instructions into the workspace cwd for
  Cursor sessions.
- Validation:
  Add `agentsidecar` coverage that Cursor prepare creates the runtime plugin
  while leaving project `.cursor/skills` and `AGENTS.md` untouched, runtime
  coverage that Cursor ACP includes `--plugin-dir`, and agent service coverage
  that Cursor composer skill discovery includes plugin skills. Then run
  `cd services/tuttid && go test ./service/agentsidecar ./service/agent` and
  `go test ./packages/agent/daemon/runtime`.
- References:
  [cursor.go](../../services/tuttid/service/agentsidecar/cursor.go)
  [acp_provider_cursor.go](../../packages/agent/daemon/runtime/acp_provider_cursor.go)
  [skill_options.go](../../services/tuttid/service/agent/skill_options.go)

### Codex provider shows login required when global service tier is legacy

- Symptom:
  The workspace dock popup shows Codex as needing login even though
  `~/.codex/auth.json` contains OAuth tokens.
- Quick checks:
  Run `codex login status`. If it prints
  `Error loading configuration: ... unknown variant ... expected fast or flex`,
  inspect the top-level `service_tier` in `~/.codex/config.toml`.
- Root cause:
  Newer Codex CLIs only accept `service_tier = "fast"` or `"flex"` in global
  config. Older values such as `"default"` or `"priority"` make the status
  command fail before it can report auth state, so tuttid classifies auth as
  unknown and the renderer shows login/refresh.
- Fix:
  Provider status and login commands should pass a temporary Codex config
  override such as `-c 'service_tier="fast"'` instead of mutating the user's
  global config. Session-scoped Codex homes should continue sanitizing copied
  config through `codexConfigWithSupportedServiceTier`.
- Validation:
  Add or update `agentstatus` tests for the Codex status/login command shape,
  then run `cd services/tuttid && go test ./service/agentstatus`.

### Codex provider shows login required when only an API key is configured

- Symptom:
  The environment wizard / dock marks Codex as needing login ("未登录") even
  though `OPENAI_API_KEY` is set or `~/.codex/config.toml` declares `api_key`,
  and Codex sessions can already run successfully.
- Quick checks:
  Run `codex login status` (often prints `Not logged in`). Confirm an API
  credential exists via `echo $OPENAI_API_KEY` or
  `grep -E 'api_key' ~/.codex/config.toml`.
- Root cause:
  `codex login status` only reflects a ChatGPT OAuth session. API-key billing
  is invisible to that command, so tuttid used to treat the provider as
  `auth_required` and block the wizard even though the runtime can authenticate
  with the key.
- Fix:
  Provider status should call `providerHasAPICredential` for Codex the same way
  it does for Claude Code. When an API key is present (env or config.toml),
  report auth as authenticated with method `apiKey` / label
  `API Usage Billing` instead of requiring login. A bare custom base URL
  without a credential must not trigger this override.
- Validation:
  Add or update `agentstatus` tests for Codex API-key-without-login readiness,
  then run `cd services/tuttid && go test ./service/agentstatus`.

### Codex session fails with not connected when model_catalog_json is relative

- Symptom:
  Codex is installed and `codex login status` reports logged in, but Tutti
  chat fails with `agent session is not connected`. Daemon logs show
  `thread/start` failing with
  `failed to load configuration: No such file or directory (os error 2)`.
  Tools such as CC Switch often set
  `model_catalog_json = "cc-switch-model-catalog.json"` in `~/.codex/config.toml`.
  If that catalog file is missing entirely, the same config error can also make
  provider status show login required (`auth_unknown`) even though OAuth tokens
  exist.
- Quick checks:
  `grep model_catalog_json ~/.codex/config.toml` and confirm the referenced
  file exists under `~/.codex/`. Inspect the run-scoped
  `~/.tutti-dev/agent/runs/<session>/codex-home/` (or `~/.tutti/...` in prod):
  `config.toml` is copied, but a relative catalog must also be present there.
- Root cause:
  Tutti prepares a run-scoped `CODEX_HOME` and copies only `config.toml` (plus
  auth/plugin/skill exposure). Relative `model_catalog_json` paths resolve
  against that sandbox home, so the catalog is missing unless Tutti mirrors it.
- Fix:
  After copying `config.toml`, resolve top-level `model_catalog_json`. For
  relative paths under `~/.codex`, symlink (or copy) the catalog into the
  run-scoped `CODEX_HOME` at the same relative path. Absolute catalog paths
  need no mirror. Do not mutate the user's global config.
- Validation:
  Add or update `agentsidecar` tests that set a relative catalog beside
  `config.toml` and assert the sandbox exposes it. Run
  `cd services/tuttid && go test ./service/agentsidecar`.
- References:
  [codex.go](../../services/tuttid/service/agentsidecar/codex.go)
  [preparer_test.go](../../services/tuttid/service/agentsidecar/preparer_test.go)

### Codex app-server subagent output appears as the parent reply

- Symptom:
  A parent Codex AgentGUI turn that spawned subagents ends with a subagent-only
  answer such as `{"n":7}`, or a failed Agent/subagent tool detail shows the
  prompt again under Output even though the tool never returned a result.
- Quick checks:
  Compare `workspace_agent_sessions.provider_session_id` with app-server
  notification `threadId` values in `tuttid.log`/run traces. Inspect
  `workspace_agent_messages.payload` for the suspect tool call: if it has
  `input.prompt`/`input.task` but no `output` or `error`, the GUI must not
  synthesize an Output section from the summary or prompt.
- Root cause:
  Codex app-server streams parent and child-thread notifications over the same
  connection. Transcript, tool, and `turn/completed` notifications must be
  scoped to the active provider thread before they update the parent turn. On
  the renderer side, task-like tools use the summary/title for compact labels,
  but missing result payloads are not tool output.
- Fix:
  Drop notifications that carry a non-empty `threadId` different from the
  session `provider_session_id`, with debug logging that records expected
  thread, event thread, turn, item id/type/status, and method. Keep notifications
  without `threadId` compatible. For Agent/task cards, render Output only from
  actual `output`/`error` payload text, not from the prompt or summary.
- Validation:
  Add a Codex app-server test that injects foreign-thread `agentMessage` and
  `turn/completed` notifications during a parent turn, plus AgentGUI projection
  tests for failed Agent calls with prompt-only payloads. Run the focused Go and
  GUI specs for those paths.

### Claude SDK subagent events overwrite or complete the parent turn

- Symptom:
  A Claude Code SDK parent turn that launched `Task` subagents loses the parent
  answer, finishes early when a child returns `result`, or shows child tool calls
  as unrelated top-level activity instead of under the parent task.
- Quick checks:
  Inspect raw sidecar SDK messages for `parent_tool_use_id`. If that value is
  non-empty, the event belongs to a nested subagent and must not update parent
  assistant text, thinking text, usage, resume cursor, or terminal result state.
  The projected tool metadata should preserve `parentToolUseId` so AgentGUI can
  fold nested calls under the parent tool.
- Root cause:
  Claude Code SDK streams parent and subagent messages through the same query
  loop. Without filtering on `parent_tool_use_id`, nested assistant/result
  messages look like normal parent-turn messages. A parent turn may also settle
  while `runtimeContext.backgroundAgents.count` is still positive; service-layer
  stale resume reconciliation must treat that as live runtime state, otherwise
  it can mark late child tools or approvals as failed with the
  application-restart interruption message while the sidecar reader is still
  draining background events. After the child finishes, the parent may continue
  in a synthetic SDK turn; if that turn emits messages/tools without a
  `turn_started` lifecycle event, AgentGUI can show completed thinking/tool
  rows while the parent is still working and the composer spinner stays idle.
  If a previously failed tool message later completes, durable payload merge
  must clear stale `error` payload data so the UI does not display both the old
  failure and final success.
- Fix:
  Treat non-empty `parent_tool_use_id` as a nested scope marker. Keep child tool
  lifecycle events, but attach `metadata.parentToolUseId`; ignore nested
  assistant text/thinking/usage/result for parent-turn state. For `Task` parents,
  also keep child terminal payloads in task `metadata.steps` when available.
  When the Agent tool reports an async launch, parse `agentId` and `output_file`
  into structured metadata and mark the delegated task status as running. The Go
  SDK adapter must own a persistent single-reader dispatcher for each live
  sidecar session: `Exec` waits on a per-turn waiter, but the reader keeps
  draining after terminal turn events and publishes late background/subagent
  events through the session event sink. Do not make `task_notification` settle
  the parent turn; treat it as task progress/completion metadata only. If a late
  `task_notification` has no task or agent id but there is exactly one running
  delegated task, resolve it to that task so the background agent count can
  clear. Also emit delegated-task completion from the SDK `TaskCompleted` hook;
  some SDK runs finish the child JSONL without a usable `task_notification`, and
  the hook must still clear the runtime background-agent count. When the SDK
  emits `TaskCreated` with only `task_id`, do not bind it to a running
  delegated task by count. Use `parentToolUseId` as the canonical key and treat
  `agentId`/`taskId` as aliases resolved back to an existing Agent tool call;
  otherwise concurrent subagents can cross-bind ids and keep
  `backgroundAgents.count` stale. The same rule applies to `task_started`,
  `task_progress`, `task_notification`, and `TaskCompleted`: Claude Code often
  puts the agent id into `task_id`, so resolve each alias against both the
  task-id and agent-id maps, and never bind an alias that fails to resolve to
  "the only running" task while any registered delegated task already has a
  known alias. During concurrent launches, a child `task_started` can race
  ahead of its own Agent launch result; binding that unknown alias to the
  single already-registered task attributes one agent's completion to another,
  drops the second agent's runtime entry, and clears the composer wait count
  early. The daemon-side `backgroundAgents` map must also treat a sidecar
  update that carries an explicit `parentToolUseId` as canonical: it may merge
  through `agentId`/`taskId` aliases only into an entry whose recorded parent
  tool call is empty or identical, and it must not overwrite an entry's
  recorded `agentId`/`taskId` with a different value. Child assistant messages
  tagged with `parent_tool_use_id` stream through the parent query while the
  child is still running (often seconds after launch), so they are never a
  completion signal; settle a delegated task only from the child `result`
  message, the `task_notification` system message, or the `TaskCompleted`
  hook. Otherwise the first child message marks the task completed, the next
  `task_progress` flips it back to running, and the running background-agent
  count oscillates (for example 2 -> 3 -> 2) without any new launch. A
  `task_progress` that arrives after the task has settled must not resurrect
  it; only an explicit `task_started` may restart a task. When the SDK
  resumes parent work after a background agent, the sidecar must emit
  `turn_started` for the synthetic continuation and the Go adapter must map it
  to `EventTurnStarted`; keep the background-agent wait banner separate from
  this turn lifecycle. Top-level assistant text and thinking must be keyed by
  SDK message/content-block segments rather than by turn id. Treat the live
  `content_block.index` as a stream locator only, not as durable message
  identity. Consolidated assistant messages are fallback/tail compensation only,
  because their content array indexes can differ from live `stream_event` block
  indexes when thinking or tools are present. Projection code that merges
  repeated tool-message updates should remove stale `error` data when the
  canonical status becomes completed.
- Validation:
  Add sidecar normalizer coverage for `parentToolUseId`/task steps and adapter
  coverage that terminal-after events still reach DB/UI through the session
  event sink. SDK task lifecycle events should also update
  `runtimeContext.backgroundAgents` from running to completed so composer wait
  copy clears when the background agent finishes. Add service coverage that
  runtime `backgroundAgents.count > 0` suppresses stale resume reconciliation
  even when there is no active parent turn. Add sidecar/adapter coverage for
  synthetic continuation `turn_started`, plus projection coverage that a
  completed tool update drops an earlier failed `error` payload. For alias
  binding, keep sidecar coverage that an unknown `task_id` racing ahead of its
  own launch does not bind to another running task, and Go adapter coverage
  that an alias conflict with a different recorded parent tool call keeps two
  background-agent entries separate. For completion semantics, keep sidecar
  coverage that a mid-run child assistant message does not complete the
  delegated task (only the child `result` does) and that a trailing
  `task_progress` after settlement does not resurrect the task.

### Claude SDK subagent approval stuck in Message Center

- Symptom:
  A concurrent Claude Code SDK parent turn launches several `Task` subagents, the
  parent turn settles to idle, and Message Center still shows a
  `waiting_approval` tool call for a nested subagent Bash command. Clicking
  approve/reject fails with `interactive request ... is no longer live`, Agent
  GUI may never show the approval card, and `runtimeContext.backgroundAgents`
  can stay positive even though some subagents already returned text in the raw
  JSONL.
- Quick checks:
  Compare runtime `pendingInteractive` with durable `waiting_approval` rows.
  Inspect tuttid logs for `message_update ... is missing turnId` on
  `approval_resolved`. In sidecar logs, check whether the approval resolved
  after the parent turn cleared `activeTurnId`. In the raw Claude session JSONL,
  look for nested assistant messages with `parent_tool_use_id` and
  `stop_reason=end_turn` but no child `result` event.
- Root cause:
  Subagent tool approvals can outlive the parent turn lifecycle. The sidecar may
  emit `approval_resolved` after the active turn id is cleared, so the Go
  adapter persists the completion without `turnId`. Service stale reconciliation
  previously treated live background agents as proof that every open approval
  was still live, leaving ghost durable approvals. Text-only subagent completions
  that finish with a nested `end_turn` assistant message never emitted
  `task_completed`, so background-agent counts stayed stale and submit paths
  kept blocking. For nested launches (a subagent launching its own async
  agents), the grandchild `Task` tool_use blocks only appear inside
  child-stream assistant messages that the sidecar previously dropped, so the
  grandchild task state was never registered: its approvals resolved no turn
  id (the daemon rejects turnless `message_update`s, silently dropping the
  approval card and deadlocking the grandchild), and a child `end_turn`
  assistant could settle the child task while grandchildren were still
  running.
- Fix:
  Store the originating turn id on pending interactive requests in the sidecar and
  Go adapter, and reuse it when emitting `approval_resolved` if the event omits
  `turnId`. Reconcile ghost open approvals whenever runtime has no live
  `pendingInteractive`, even if background agents are still running. When
  `SubmitInteractive` returns a stale no-longer-live error, reconcile the
  persisted approval instead of surfacing the raw failure. Treat nested assistant
  messages with non-empty `parent_tool_use_id` and `stop_reason=end_turn` as
  delegated-task completion when no child `result` arrives, but only once no
  delegated child task launched by that subagent is still running. In the
  Claude SDK sidecar, also parse fold-in `queued_command` attachments and
  user-string `<task-notification>` payloads (not only
  `system/task_notification`), binding completion by
  `tool-use-id`/`tool_use_id` so concurrent async agents settle independently.
  For nested launches: register tool_use blocks from child-stream assistant
  messages, treat the `Async agent launched successfully` result text as the
  authoritative subagent-launch signal even when the tool name is unknown,
  inherit the delegated-task turn id along the parent tool-use chain, and do
  not settle a nested `end_turn` assistant while it still has a child tool_use
  whose tool_result has not been processed. Use the sidecar's pending
  `toolByID` entry for that pre-result window, then rely on the delegated task
  created from the launch result while the grandchild is running. Let
  interactive requests fall back to any delegated task's turn id (settled ones
  included) and open a synthetic turn as last resort rather than emit a turnless
  event.
- Validation:
  Add adapter coverage that stored pending turn ids survive missing
  `approval_resolved.turnId`. Add service coverage for ghost approval reconcile
  with live background agents and stale submit reconciliation. Add sidecar
  coverage that nested `end_turn` assistant text completes the delegated task,
  fold-in `queued_command` notifications complete running agents, and dequeued
  user-string task notifications complete by parent tool use id. For nested
  launches, keep sidecar coverage that a grandchild launch registers with the
  inherited turn id (with and without an observed tool_use block), that a
  nested approval after the parent task completed still carries a turn id, and
  that a child `end_turn` assistant defers completion both while a grandchild
  tool_result is still pending and while the resulting grandchild task is
  running.

### Claude SDK parent waits forever for background agents that already finished

- Symptom:
  A Claude Code SDK parent session launches several async subagents, replies to
  some results ("received result N, waiting for the rest..."), then goes idle
  and never acknowledges the remaining results or produces the final summary.
  `runtimeContext.backgroundAgents` shows every task completed, so the composer
  wait copy has already cleared while the transcript still says it is waiting.
- Quick checks:
  Open the raw Claude session JSONL under
  `~/.claude/projects/<project>/<provider-session-id>.jsonl` and correlate
  three record kinds. `queue-operation enqueue` entries carry each
  `<task-notification>`; a matching later `dequeue` means the notification ran
  as its own follow-up (synthetic) turn, while `remove` plus a
  `queued_command` attachment with `commandMode: "task-notification"` means it
  was folded into the still-active turn instead. Also check for `api_error`
  records (provider 429/limits) that stretch the active turn and widen the
  fold-in window.
- Root cause:
  This is upstream Claude Code queue behavior, not a tutti event loss. Task
  notifications that arrive while a turn is still streaming are removed from
  the pending prompt queue and injected into the active turn as
  `queued_command` attachments. The attachment contains the full notification
  including `<status>`, `<summary>`, and `<result>`, is appended to the model
  `messages`, and stays in the conversation history for later turns, but
  Claude Code will never schedule a dedicated follow-up turn for it. The
  information is therefore in the model context the whole time; weaker or
  custom models can ignore the attachments, keep an incorrect "still waiting"
  count across every later turn, and stall the workflow. Notifications that
  arrive after the turn settles are dequeued normally and produce synthetic
  turns.
- Fix:
  There is no daemon/sidecar data fix because tutti-side projections already
  record the completed tasks; the gap is only in the model's own accounting.
  Reproduce with a stronger model before treating this as a tutti regression.
  If product-level mitigation is required, design it as an explicit nudge
  prompt that restates the sidecar-known completed task list in text, because
  the model already failed to read the same facts from context attachments.
  Keep the composer wait copy semantics driven by
  `runtimeContext.backgroundAgents`; do not try to infer "results not yet
  acknowledged" from transcript text.
- Validation:
  Compare the raw JSONL queue operations against the persisted
  `workspace_agent_messages` rows for the session: every removed notification
  should still have its Agent tool row marked completed from the
  `task_notification` system message, which confirms the daemon saw the
  completion even though the parent model never acknowledged it.

### Claude SDK Grep or Glob unavailable despite Claude Code preset

- Symptom:
  Claude emits `Grep` or `Glob`, but the SDK returns `No such tool available`
  and suggests using shell `grep` or `find`.
- Root cause:
  Some Claude Code SDK native builds expose search through `Bash` by default.
  The `claude_code` tool preset may not register dedicated `Grep`/`Glob` tools
  unless the host also lists them in `allowedTools` or `tools`.
- Fix:
  Keep the `claude_code` preset as the base tool set, and explicitly include
  `Grep` and `Glob` in Claude SDK `allowedTools`. Avoid replacing `tools` with a
  short string list unless the host intentionally wants to narrow every built-in
  tool available to Claude.
- Validation:
  Assert the sidecar start payload carries `allowedTools: ["Grep", "Glob"]`,
  and typecheck against the local `@anthropic-ai/claude-agent-sdk` definitions.

### Concurrent agent CLI installs corrupt shared npm global state

- Symptom:
  Two agent-provider installs started close together can leave global npm bins
  or package directories half-written. Follow-up probes may report
  `cli_not_found`, `acp_adapter_not_found`, or a binary that exists but fails
  immediately after install.
- Quick checks:
  Confirm whether more than one `tuttid` agent-provider install action or
  desktop install button fired at roughly the same time for commands shaped
  like `npm install -g ...`.
  Inspect the daemon run-state lock path under
  `TUTTI_STATE_DIR/run/locks/npm-global-install.lock` while an install is in
  progress to verify later installs are waiting instead of running in parallel.
- Root cause:
  npm global installs mutate shared package and bin locations. Without a
  daemon-owned cross-process lock, concurrent `npm install -g` commands can
  race while writing the same global state and leave a corrupted runtime.
- Fix:
  Serialize agent-provider `npm install -g` commands behind the daemon install
  lock and keep the lock path under daemon-owned state. Start the install
  timeout only after the lock is acquired so queued installs do not consume
  their npm execution budget while waiting. Do not auto-delete the lock on a
  timer. Instead, recover the lock during daemon startup only when the recorded
  owner pid is no longer running. If recovery is still needed manually, clear
  `npm-global-install.lock` only after verifying no install is still running.
- Validation:
  Run `pnpm lint:go` plus `cd services/tuttid && go test ./... && go build ./...`.
  Then trigger two install actions in quick succession and confirm the second
  waits for the first instead of starting another global npm mutation.

### Agent provider install looks idle while a non-Codex installer is running

- Symptom:
  Provider setup appears stuck or idle even though `tuttid.log` has an
  `agent provider install step started` entry and no matching completed/failed
  line yet. This is most visible for Claude Code CLI or ACP adapter installs.
- Quick checks:
  Compare the install start timestamp with the log export timestamp before
  calling it hung. Also check for a later completed install log line and the
  provider binary path in the rechecked runtime log. If `tuttid.log` shows
  `active_action.output_appended` but desktop diagnostics keep reporting
  `logLines=0`, check whether the status request copied `activeAction` before
  installer output arrived, or whether the renderer stopped refreshing while
  the install action was still pending.
- Root cause:
  The provider installer is daemon-owned and can legitimately run for minutes,
  but renderer progress must come from the generic provider `activeAction`
  status field. Do not special-case long-running install progress to Codex.
- Fix:
  Set, stream stdout into, expose, and clear `ActiveAction` for every provider
  install action. Keep provider-specific installer details inside
  `services/tuttid/service/agentstatus` and project only the transport-safe
  active action shape through the API seam. Refresh the provider's active action
  snapshot at the end of `List`, and short-poll provider status while a daemon
  install action is pending so live installer output can reach the wizard.
- Validation:
  Run `cd services/tuttid && go test ./service/agentstatus ./api` and
  `pnpm check:api-generated`. Trigger a Claude Code install and confirm status
  responses include `activeAction` while the CLI or adapter step is in flight.

### Legacy Claude ACP adapter appears stale after external registry migration

- Symptom:
  With `TUTTI_CLAUDE_CODE_RUNTIME=acp`, Claude Agent provider status is not
  ready, or live ACP options do not match the package version advertised by the
  ACP External Agent Registry. Another form is Claude Code context usage briefly
  showing `0%` during a running session or around compaction, then returning to
  the prior nonzero value on the next usage update. A third form is new Claude
  Code sessions failing during startup with
  `Invalid value for config option fast: standard`.
- Quick checks:
  First confirm the runtime is legacy ACP. The default Claude Code runtime is
  SDK; SDK provider availability checks the `claude` CLI plus the Claude SDK
  sidecar entry and must not require `claude-acp`.
  Inspect `<state-dir>/agent-providers/external-agent-registry/cache/registry.json`
  and the package manifest under
  `<state-dir>/agent-providers/external-agent-registry/packages/claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/package.json`.
  `which claude-agent-acp` only describes a user/global shim and is no longer
  the Tutti-owned Claude adapter source. For usage flicker, inspect that
  package's `dist/acp-agent.js` for `sessionUpdate: "usage_update"` near
  `compact_boundary`; it must not publish `used: 0` when the SDK
  `getContextUsage()` probe fails. For speed failures, inspect the live
  `fast` config option values advertised by the managed package; supported
  native Claude ACP packages that fall back to select options use `off` and
  `on`.
- Root cause:
  Tutti resolves Claude ACP from the external agent registry and installs the
  npm adapter into a daemon-owned prefix with managed npm. A stale or missing
  prefix package, stale registry cache, or unavailable managed Node runtime can
  make the adapter unavailable even when a global `claude-agent-acp` exists.
  Usage flicker can also come from the managed bridge bundle itself publishing
  an invalid zero context usage after a failed compact-boundary usage probe;
  AgentGUI only displays the normalized runtime context it receives. Speed
  failures come from treating Tutti's internal `standard` / `fast` speed tier
  values as ACP wire values; supported Claude ACP packages advertise native
  `fast` config values as `off` / `on`.
- Fix:
  Run the provider install action so tuttid refreshes the registry, resolves the
  managed Node runtime, and installs the npm package into the per-agent prefix.
  Do not compensate by changing static model catalogs for behavior that should
  come from the live ACP package. Keep the Tutti claude-agent-acp patch script
  authoritative for bridge behavior and apply it to the managed package; do not
  mask invalid usage in AgentGUI. Keep Tutti's internal speed tiers stable, but
  translate Claude ACP `fast` config values at the adapter boundary according
  to the live advertised options, and normalize the live value back before
  projecting runtime settings.
- Validation:
  Run `go test ./services/tuttid/service/agentstatus`, then confirm a stale
  global adapter is ignored and the install action uses managed npm with
  `--prefix <state-dir>/agent-providers/external-agent-registry/packages/claude-acp`.
  For usage flicker, run
  `node services/tuttid/service/agentstatus/assets/patch-claude-agent-acp.mjs --dist <managed-acp-dist>`
  twice and confirm the second run reports no changes, then inspect the bundle
  and confirm `lastAssistantTotalUsage = usedTokens ?? 0` is absent. For speed
  compatibility, run the Claude ACP adapter tests that cover native `off` /
  `on` advertised values and confirm legacy `standard` / `fast` advertised
  values are ignored.
- References:
  [service.go](../../services/tuttid/service/agentstatus/service.go)
  [store.go](../../services/tuttid/service/externalagentregistry/store.go)
  [patch-claude-agent-acp.mjs](../../services/tuttid/service/agentstatus/assets/patch-claude-agent-acp.mjs)

### Cursor ACP context ring stays empty or usage looks wrong

- Symptom:
  A Cursor AgentGUI session shows an empty context ring, `0%`, or stale context
  usage while the session is actively running. Check & Settings may show the
  Cursor subscription tier from `cursor-agent about`, but account quota still
  reads as unsupported.
- Quick checks:
  Grep tuttid logs for `event=agent_session.acp.usage_update` while reproducing
  the session. Inspect `provider`, `parsed_ok`, `context_known`, `raw_used`,
  `raw_size`, `used_tokens`, `total_tokens`, and `quota_count` on each event.
  If no events appear, Cursor is not pushing ACP `usage_update` for that
  session. If events appear with `parsed_ok=false` or missing `raw_used` /
  `raw_size`, inspect the raw ACP payload shape before changing AgentGUI.
- Root cause:
  Tutti's standard ACP adapter already normalizes `usage_update` into runtime
  context, but Cursor may omit the event or publish a different payload than
  Codex/Claude bridges. Subscription tier display comes from auth probing, not
  from `usage_update`.
- Fix:
  Use the diagnostic log fields to decide whether to fix adapter parsing or wait
  for Cursor to publish usage updates. Do not mask missing usage in AgentGUI
  when the provider never sent `usage_update`.
- Validation:
  Run `go test ./packages/agent/daemon/runtime -run UsageUpdate` and start a
  Cursor session while tailing tuttid logs for
  `agent_session.acp.usage_update`.
- References:
  [standard_acp_adapter.go](../../packages/agent/daemon/runtime/standard_acp_adapter.go)
  [acp_live_state.go](../../packages/agent/daemon/runtime/acp_live_state.go)
  [service_helpers.go](../../services/tuttid/service/agentstatus/service_helpers.go)

### Claude SDK model aliases resolve to configured Anthropic defaults

- Symptom:
  A Claude Code SDK session shows a Tutti composer model alias such as `sonnet`
  or `haiku`, but the model response or error mentions a different concrete
  model such as `mimo-v2.5-pro`.
- Quick checks:
  Inspect the effective Claude Code settings env from
  `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`, especially
  `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`,
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, and
  `ANTHROPIC_BASE_URL`. Also inspect the session `runtime_context_json` for
  `providerConfig.baseUrl` and `model` before assuming the UI selected the
  concrete provider model directly.
- Root cause:
  The SDK sidecar passes Tutti's Claude Code aliases to
  `@anthropic-ai/claude-agent-sdk`, while the SDK/Claude Code runtime still
  resolves those aliases through the user's Claude settings env. A proxy such as
  MiMo may map `sonnet` to a configured concrete model, and provider access
  errors then mention that concrete model instead of the Tutti alias.
- Fix:
  Keep the sidecar inheriting the user's Claude settings so credentials and base
  URL keep working. Fix provider access by changing the user's Claude settings or
  managed provider model config, not by hard-coding Tutti's static alias list.
  When an old SDK session predates image-input support, normalize its
  `runtimeContext.capabilities` before projecting it to AgentGUI so stale
  persisted state does not disable prompt-image paste.
- Validation:
  Confirm the session runtime context shows `adapter: claude-agent-sdk`, the
  expected `providerConfig.baseUrl`, and an `imageInput` capability. Then run the
  Claude SDK adapter tests plus the agent service tests covering runtime-context
  normalization.
- References:
  [claude_sdk_adapter.go](../../packages/agent/daemon/runtime/claude_sdk_adapter.go)
  [service_helpers.go](../../services/tuttid/service/agent/service_helpers.go)
  [composer_live_model_discovery.go](../../services/tuttid/service/agent/composer_live_model_discovery.go)

### Published package runtime asset 404 because the consumer bundler never saw the file

- Symptom:
  An external consumer installs a public `@tutti-os/*` package, uses the
  package, and gets a browser or renderer 404 for an icon or image such as
  `dist/assets/...`. The same feature often works inside this monorepo because
  workspace source resolution or local build layout hides the packaging
  problem.
- Quick checks:
  If the failing package entrypoint renders a package-local image or icon,
  inspect whether the main runtime entrypoint still imports that asset directly
  instead of leaving it to an explicit asset subpath such as
  `./assets/workspace-dock-website.png`.
  Run `pnpm release:pack:check` and confirm the packed tarball includes the
  exported asset file under `dist/assets/...`.
  Inspect the built `dist` entrypoint and confirm the main runtime code no
  longer hard-depends on the asset unless the consumer imported it explicitly.
- Root cause:
  The public runtime entrypoint owned a default asset dependency instead of
  exposing that asset as an explicit public subpath. The packed npm artifact
  either did not ship the matching file layout or forced every consumer to pay
  the asset cost even when the feature was unused.
- Fix:
  Move the image or icon out of the main runtime entrypoint and export it
  through an explicit package asset subpath such as
  `./assets/workspace-dock-website.png`.
  Let the business consumer import that asset only when it needs the default
  visual, and keep the package build rule that copies the asset into the packed
  `dist/assets` directory.
  Apply the same rule to every public runtime subpath in the package, not just
  the first failing icon.
- Validation:
  Build the affected package, inspect the built runtime entrypoint for the
  absence of the old asset dependency, and rerun `pnpm release:pack:check`.
  If the package is consumed by desktop renderer code in this repo, also run
  the relevant desktop build to confirm the consumer bundler copies or emits
  the asset only when the business import is present.
- References:
  [docs/conventions/npm-package-release.md](./npm-package-release.md)
  [packages/browser/workbench-node/package.json](../../packages/browser/workbench-node/package.json:7)
  [packages/browser/workbench-node/src/workbench/index.ts](../../packages/browser/workbench-node/src/workbench/index.ts:111)
  [packages/workspace/issue-manager/package.json](../../packages/workspace/issue-manager/package.json:7)
  [packages/workspace/issue-manager/src/workbench/index.ts](../../packages/workspace/issue-manager/src/workbench/index.ts:217)

### External-store snapshots churn because derived reads lose reference stability

- Symptom:
  `useSyncExternalStore` consumers re-render continuously, lose memoization
  wins, or behave as if external state changed even when the underlying store
  snapshot did not.
- Quick checks:
  If the issue starts in a React component or shared React hook, look for a
  direct `useSyncExternalStore` call or an ad hoc subscription wrapper and
  route it through `@tutti-os/ui-react-hooks`.
  If the issue starts in a non-React adapter that exposes `getSnapshot()`,
  check whether it rebuilds objects or arrays on every read instead of reusing
  a derived snapshot while the source snapshot is unchanged.
- Root cause:
  A subscription boundary reads from a source that returns a fresh derived
  object or array on each `getSnapshot()` call. This can happen either in a
  React subscription wrapper or in the adapter that owns the derived snapshot.
  The type signature allows this, but the runtime contract requires
  referential stability while the source snapshot is unchanged.
- Fix:
  In React consumers and shared frontend packages, prefer
  `@tutti-os/ui-react-hooks` and use `useExternalStoreSnapshot` or
  `useExternalStoreSelector` instead of handwritten `useSyncExternalStore`
  wrappers.
  In adapter-level or non-React derived stores, reuse the derived snapshot
  until the source snapshot reference changes. In
  `@tutti-os/workbench-surface`, prefer
  `packages/workbench/surface/src/store/createDerivedSnapshotGetter.ts` for
  that boundary instead of rebuilding a fresh object inline.
- Validation:
  Add or update a regression test that asserts repeated `getSnapshot()` calls
  return the same reference before a real state change. Then run the affected
  package tests, `pnpm typecheck`, and the relevant renderer build checks when
  the subscriber is consumed by desktop UI.
- References:
  [packages/ui/react-hooks/src/useExternalStoreSnapshot.ts](../../packages/ui/react-hooks/src/useExternalStoreSnapshot.ts)
  [packages/ui/react-hooks/src/useExternalStoreSelector.ts](../../packages/ui/react-hooks/src/useExternalStoreSelector.ts)
  [packages/workbench/surface/src/store/createDerivedSnapshotGetter.ts](../../packages/workbench/surface/src/store/createDerivedSnapshotGetter.ts)
  [packages/workbench/surface/src/host/missionControlAdapter.ts](../../packages/workbench/surface/src/host/missionControlAdapter.ts)
  [packages/workbench/surface/src/host/missionControlAdapter.test.ts](../../packages/workbench/surface/src/host/missionControlAdapter.test.ts)

### Workbench host rebuilds when dock business status changes

- Symptom:
  Clicking a dock action such as local agent login opens a browser or starts a
  backend command, but the expected terminal or agent node disappears, is not
  created, or loses context. The UI can look like the action ran in the
  background while the Workbench session was rebuilt underneath it.
- Quick checks:
  Search the workspace shell for `useSyncExternalStore` subscriptions,
  revision values, or React state that feed `createHostInput(...)`.
  If provider status, quota, sync, installation, or authentication state is in
  that dependency list, inspect whether status changes are recreating
  `WorkbenchHost` props, node definitions, or contribution objects.
  Also check whether `dockEntries` include live business fields that change on
  every status refresh.
- Root cause:
  High-churn business status was modeled as host input state instead of dock
  presentation state. Each status revision rebuilt the Workbench host input and
  could tear down or replace the active host/session while an action still
  needed the old host handle.
- Fix:
  Keep `dockEntries` and Workbench host input stable for static workspace
  wiring. Route live dock presentation through
  `WorkbenchHostDockEntryStateSource` or an equivalent service-backed getter
  plus subscription. The dynamic source may expose disabled/loading state,
  badges, hover actions, attention tokens, and temporary visibility, but it
  should not own node definitions or launch wiring. Dock action callbacks
  should receive the current `WorkbenchHostHandle` from the dock interaction
  instead of reading a host from stale outer React state.
- Validation:
  Add a regression test for the dynamic state source that proves one source
  object reads updated service snapshots without recreating host input.
  Then run desktop typecheck and relevant tests. For runtime verification,
  start the desktop or web renderer, trigger a login/install dock action, and
  confirm the terminal or agent node remains stable while dock status updates.
- References:
  [docs/architecture/workbench-dock-model.md](../architecture/workbench-dock-model.md)
  [packages/workbench/surface/src/host/types.ts](../../packages/workbench/surface/src/host/types.ts)
  [packages/workbench/surface/src/host/WorkbenchHostDock.tsx](../../packages/workbench/surface/src/host/WorkbenchHostDock.tsx)
  [workspaceAgentProviderDockStateSource.ts](../../apps/desktop/src/renderer/src/features/workspace-workbench/services/internal/workspaceAgentProviderDockStateSource.ts)
  [useWorkspaceWorkbenchShellRuntime.tsx](../../apps/desktop/src/renderer/src/features/workspace-workbench/ui/useWorkspaceWorkbenchShellRuntime.tsx)

### Effect cleanup leaves mounted refs false in React development

- Symptom:
  A React component works far enough to start async work, but later promise
  continuations silently skip state updates behind an `isMountedRef.current`
  guard. In development, the UI can remain permanently stuck in a loading
  state even though the backend request succeeded.
- Quick checks:
  Search the component for an effect cleanup that sets an `isMountedRef` or
  similar lifecycle ref to `false`. If the effect body returns the cleanup
  directly, verify the setup path also sets the ref back to `true`.
- Root cause:
  React development and StrictMode can run an effect cleanup followed by setup
  while the component continues to be used for validation. If setup does not
  restore the mounted ref, later async callbacks treat the live component as
  unmounted and drop state updates.
- Fix:
  Use an effect body that sets the mounted ref to `true` before returning the
  cleanup that sets it to `false`.
- Validation:
  Run the affected React package tests and cold-start the consuming desktop UI,
  because hot reload can preserve the stale ref value from before the fix.
- References:
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)

### Remote agent cancel does not stop the local turn

- Symptom:
  A cancel request returns successfully and the provider adapter logs a remote
  cancel notification, but the session remains `running` and continues to emit
  model output.
- Quick checks:
  Inspect the runtime controller path for the active turn's local
  `context.CancelFunc`. A provider-level cancel or ACP notification is not
  enough if the local `Exec` goroutine is still waiting on the original turn
  context.
- Root cause:
  Some providers treat cancel as a notification and may return no immediate
  terminal events. If the controller does not also cancel the local active turn
  context, `runExecTurn` cannot converge through its context-canceled path.
- Fix:
  Once an active turn is found, cancel its local context as part of the
  controller cancel flow, then call the provider adapter cancel hook so both
  local and remote paths are interrupted.
- Validation:
  Add a controller test with an adapter that returns no cancel events and only
  exits when its `Exec` context is canceled. A direct API smoke should return
  HTTP 200 and final session status `canceled`.
- References:
  [controller.go](../../packages/agent/daemon/runtime/controller.go)
  [controller_test.go](../../packages/agent/daemon/runtime/controller_test.go)

### Desktop restart leaves an orphan tuttid

- Symptom:
  The desktop logs `Timed out waiting for tuttid listener info: daemon runtime
information is not available yet`, but `ps` or `lsof` still shows an older
  `tuttid` process holding the development database or a loopback listener.
- Quick checks:
  Inspect `~/.tutti-dev/run/tuttid.pid`, run `lsof` on
  `~/.tutti-dev/tuttid.db`, and check whether the daemon process
  has parent PID `1`. That combination means the Electron parent no longer owns
  the process even though the daemon survived.
- Root cause:
  In development, launching through `go run` can create a wrapper process and a
  compiled daemon child. Killing only the direct child can leave the compiled
  daemon alive. If the desktop also removes the listener info file before the
  next launch, the orphan can keep local state busy while the new managed daemon
  never publishes runtime info within the startup timeout.
- Fix:
  Prefer a prebuilt `apps/desktop/build/tuttid/tuttid` binary in development
  when present, kill managed daemon process groups during desktop shutdown,
  write and clear `tuttid.pid`, and inject `TUTTI_DESKTOP_PARENT_PID` so
  `tuttid` can self-shutdown when its desktop parent disappears.
- Validation:
  Repeatedly quit and restart the desktop, then confirm there is at most one
  `tuttid` process and that `~/.tutti-dev/run/tuttid.pid`
  matches it. Also run the desktop daemon-manager tests and
  `cd services/tuttid && go test .`.
- References:
  [tuttidManager.ts](../../apps/desktop/src/main/daemon/tuttidManager.ts)
  [main.go](../../services/tuttid/main.go)

### Workbench node body warns about updating WorkbenchNodeLayer during render

- Symptom:
  Opening a workbench node shows React's warning that
  `WorkbenchNodeLayer` is updated while rendering a different node body
  component. The node may stay on a loading surface even though the backing
  request succeeds.
- Quick checks:
  Inspect controller construction paths called from React render or `useMemo`.
  If the constructor calls `setActiveFile`, subscribes with an immediate
  callback, publishes node runtime state, or calls any host setter, it can
  synchronously update the workbench layer during render. Also inspect effect
  cleanups that call `controller.dispose()`: React StrictMode can run an
  immediate cleanup/setup cycle in development, so disposing the same retained
  controller during that validation pass can make later async responses look
  stale forever.
- Root cause:
  Workbench node bodies can create controllers while rendering. Any synchronous
  controller side effect that calls `context.setNodeRuntimeState`,
  `context.setSnapshotNodeState`, or a React state setter escapes into the
  parent layer before React has finished rendering the body.
- Fix:
  Keep controller construction side-effect free. Start active-file work,
  subscribe snapshots, and perform the initial snapshot sync from `useEffect`.
  If a subscriber must receive the current snapshot immediately, subscribe and
  then invoke the listener from the effect body. Dispose retained controllers
  with a StrictMode-safe delayed cleanup that can be canceled if the same
  controller is set up again immediately.
- Validation:
  Verify construction does not call host state publishers, then run the
  affected desktop tests and open the node in development with DevTools visible.
- References:
  [workspaceFilePreviewNodeController.ts](../../apps/desktop/src/renderer/src/features/workspace-workbench/services/internal/workspaceFilePreviewNodeController.ts)
  [WorkspaceFilePreviewNodeBody.tsx](../../apps/desktop/src/renderer/src/features/workspace-workbench/ui/WorkspaceFilePreviewNodeBody.tsx)
  [deferredWorkspaceWorkbenchShellRuntimeDispose.ts](../../apps/desktop/src/renderer/src/features/workspace-workbench/services/deferredWorkspaceWorkbenchShellRuntimeDispose.ts)
  [useWorkspaceWorkbenchShellRuntime.tsx](../../apps/desktop/src/renderer/src/features/workspace-workbench/ui/useWorkspaceWorkbenchShellRuntime.tsx)

### App update diagnostics flood with identical download progress states

- Symptom:
  Renderer diagnostics show hundreds of
  `app_update.state_applied` events per minute during update downloads, often
  with identical payloads. `AppUpdateStatus` may re-render without visible UI
  changes.
- Quick checks:
  Compare consecutive diagnostic payloads for `status`, `downloadPercent`, and
  `downloadedBytes`. Inspect whether main-process `applyState` and renderer
  `applyUpdateState` both commit every IPC event.
- Root cause:
  `electron-updater` can emit high-frequency download progress callbacks. Without
  a shared `AppUpdateState` equality guard at the commit boundary, identical
  states still emit IPC, write the valtio store, and log diagnostics.
- Fix:
  Compare incoming state with the current snapshot via
  `isSameAppUpdateState()` before committing in both main `applyState` and
  renderer `applyUpdateState`. Keep diagnostics on successful commits only.
- Validation:
  Run desktop app-update tests and confirm repeated identical progress events
  produce a single state change.
- References:
  [appUpdateState.ts](../../apps/desktop/src/shared/contracts/appUpdateState.ts)
  [appUpdateService.ts](../../apps/desktop/src/main/update/appUpdateService.ts)
  [appUpdateService.ts](../../apps/desktop/src/renderer/src/features/app-update/services/internal/appUpdateService.ts)

### macOS in-app update closes Tutti but does not install the new version

- Symptom:
  After downloading a desktop update on macOS, clicking **Install** closes or
  relaunches Tutti, but reopening the app still shows the old version. ShipIt
  logs may contain `SQRLInstallerErrorDomain Code=-9` or
  `App Still Running Error`.
- Quick checks:
  Confirm the packaged build is signed (unsigned or ad-hoc builds disable in-app
  updates). Inspect `~/Library/Caches/sh.tutti.desktop.ShipIt/ShipIt_stderr.log`
  for `Aborting update attempt because there are 1 running instances of the
target app`. Compare `/Applications/Tutti.app/Contents/Info.plist` with the
  cached update under `~/Library/Caches/@tutti-osdesktop-updater/pending`.
- Root cause:
  Squirrel.Mac refuses to replace `/Applications/Tutti.app` while any target
  app instance is still running. Stopping `tuttid` before `quitAndInstall()` is
  not sufficient because the Electron main process and helper windows still need
  to complete the app quit path.
- Fix:
  Keep daemon shutdown in the desktop lifecycle instead of the update service.
  `installUpdate()` should mark the install pending and call
  `quitAndInstall()`. The `before-quit` gate should still run for pending update
  installs: prevent the first quit, stop managed `tuttid`, destroy all windows,
  then call `app.quit()` again so the app process exits and ShipIt can replace
  the bundle.
- Validation:
  Run `src/main/desktopAppLifecycle.test.ts` and
  `src/main/update/appUpdateService.test.ts`, including updater error and
  synchronous `quitAndInstall()` failure cases. Then install a downloaded update
  in a packaged macOS build; the app should relaunch on the new version and
  ShipIt should not log `App Still Running Error`.
- References:
  [appUpdateService.ts](../../apps/desktop/src/main/update/appUpdateService.ts)
  [desktopAppLifecycle.ts](../../apps/desktop/src/main/desktopAppLifecycle.ts)
  [desktopAppServices.ts](../../apps/desktop/src/main/desktopAppServices.ts)

### Desktop Performance trace export runs out of memory

- Symptom:
  Chrome DevTools Performance export or trace parsing fails with
  `Maximum call stack size exceeded` or V8 `CALL_AND_RETRY_LAST` OOM while the
  desktop app is running through `make dev-gui`.
- Quick checks:
  Keep the trace short and disable renderer diagnostics that inflate tracks:
  `VITE_TUTTI_WHY_DID_YOU_RENDER=0 make dev-gui`. For CDP-based trace capture,
  launch with
  `TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT=9223 TUTTI_ELECTRON_JS_FLAGS=--max-old-space-size=8192`.
  Confirm the port with `curl http://127.0.0.1:9223/json/version`.
- Root cause:
  DevTools can run out of stack or old-space memory while processing large trace
  payloads. Passing extra CLI args through `electron-vite` is not reliable enough
  for these diagnostics, so the desktop main process owns the Electron command
  line switches.
- Fix:
  Prefer CDP `Tracing.start` with `transferMode: "ReturnAsStream"` for large
  captures instead of DevTools UI export. The repository helper uses that path:
  `pnpm trace:desktop -- --duration 15`. Record only the smallest repro window.
- Validation:
  Restart the desktop app, confirm the remote debugging endpoint responds, record
  a short trace, and verify the trace JSON is written without opening the
  Performance export path.

### Renderer component repeatedly re-renders without visible changes

- Symptom:
  The desktop renderer feels stuck, text flickers, or React reports
  `Maximum update depth exceeded`, but the current stack only points at the
  component that called `setState`.
- Quick checks:
  First inspect state-sync diagnostics. Enable the renderer-wide React Profiler
  only when its render-storm diagnostics are needed by launching with
  `VITE_TUTTI_REACT_PROFILER=1`; leave it off for Chrome Performance captures
  on large workspaces because React dev component tracks can make trace
  initialization stall. For prop identity churn, why-did-you-render is enabled
  by default when launching with `make dev-gui`. Disable that default with
  `VITE_TUTTI_WHY_DID_YOU_RENDER=0 make dev-gui`, or set
  `localStorage.tuttiWhyDidYouRender = "0"` in DevTools and reload the renderer.
  For other development entrypoints, enable it by setting
  `localStorage.tuttiWhyDidYouRender = "1"` and reloading the renderer.
- Root cause:
  React StrictMode can intentionally replay setup/cleanup in development, but a
  continuously increasing render count usually means a parent is passing a new
  object/function every render or an effect writes state from a dependency that
  changes on every render.
- Fix:
  Stabilize the value at the ownership boundary, or remove derived presentation
  values from bidirectional state. For external/workbench state, only sync
  canonical identifiers and derive display text from the owning service.
- Validation:
  With why-did-you-render enabled, reproduce once and confirm the noisy
  component lists the expected prop or hook difference. Then disable the tool
  and run the affected renderer tests plus desktop typecheck.
- References:
  [main.tsx](../../apps/desktop/src/renderer/src/main.tsx)
  [whyDidYouRender.ts](../../apps/desktop/src/renderer/src/lib/whyDidYouRender.ts)

### AgentGUI freezes when session history is large

- Symptom:
  The workspace renderer freezes, tears visually in screen recordings, or feels
  stuck while opening AgentGUI or submitting an agent prompt in a workspace with
  a long agent history.
- Quick checks:
  Inspect developer logs for `agent.gui.runtime.snapshot_changed` diagnostics.
  If `sessionCount` is in the hundreds or thousands, check whether the desktop
  adapter is calling `listWorkspaceAgentSessions` without a `limit`.
- Root cause:
  Unbounded session-list loads push every historical agent session into
  `AgentActivityRuntime`, and each live event can make AgentGuiNode rebuild
  conversation projections for history the visible rail does not need.
- Fix:
  Keep broad runtime session-list requests bounded at the desktop adapter or
  daemon API boundary. Use targeted message/session fetches for the selected
  detail rather than widening the runtime snapshot.
- Validation:
  Reproduce with a large session table and confirm runtime diagnostics report a
  bounded `sessionCount`. Run the desktop adapter tests and `pnpm check:changed`
  for mixed AgentGUI/desktop changes.
- References:
  [desktopAgentActivityAdapter.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/desktopAgentActivityAdapter.ts)
  [createDesktopAgentActivityRuntime.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/createDesktopAgentActivityRuntime.ts)
  [agent-gui-node.md](../architecture/agent-gui-node.md)

### Agent diagnostics flood while a turn is streaming

- Symptom:
  Exported developer logs are dominated by agent diagnostics and the app feels
  sluggish while a streaming turn is active or while switching AgentGUI sessions.
- Quick checks:
  Count repeated `agent submit trace`, `agent.activity.reconcile.trace`, and
  `agent.gui.node.render_state_changed` lines before blaming one visible click.
  Runtime event emissions should appear as
  `runtime.events_emitted.summary`/`runtime.async_events_emitted.summary`;
  successful inline reconciles should appear as `inline.applied.summary`.
  If the old per-event names dominate a new log, the running app is stale.
- Root cause:
  Per-token runtime events and renderer inline reconcile commits can produce
  thousands of diagnostic writes. Those writes compete with rendering and also
  inflate trace/log exports enough to obscure the actual session-switch work.
- Fix:
  Keep success-path diagnostics aggregated by turn or short time window. Reserve
  per-event logging for failures or rare state transitions.
- Validation:
  Reproduce a streaming turn and confirm the high-volume success paths collapse
  to summary entries while `inline.not_applied` and submit failures still retain
  event-level detail.
- References:
  [controller.go](../../packages/agent/daemon/runtime/controller.go)
  [workspaceAgentActivityService.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/internal/workspaceAgentActivityService.ts)
  [useAgentGUINodeController.ts](../../packages/agent/gui/agent-gui/agentGuiNode/controller/useAgentGUINodeController.ts)

### Remote export controls miss an HTML preview iframe

- Symptom:
  Remote mode blocks clipboard, upload, drop, and print in the workspace
  document, but an HTML file, AgentGUI reference, or incorrectly embedded
  localhost preview child frame can still copy text, open a file chooser, run
  script, or call print. A regression may also leave right-click context menus,
  Enter/Space file-input activation, host device grants, or display capture open.
- Quick checks:
  Find every `WorkspaceFilePreviewSurface` producer and inspect whether HTML is
  rendered through `iframe srcDoc`. Parent-document event capture is not proof
  that the iframe is covered; focus the child document and repeat copy, file
  input, drop, and print tests there.
  Also create `about:blank` and `srcdoc` frames dynamically: Chromium may create
  their initial document without an observable `onBeforeRequest` callback.
  Right-click both Remote surfaces, focus a file input and press Enter/Space, and
  exercise display/device permission requests. Inspect both permission handler
  families: ordinary permission denial alone is not proof that Electron's
  device/display handlers or the native macOS display picker are closed.
- Root cause:
  An iframe owns a separate document and JavaScript realm. Clipboard/drop/click
  events do not bubble to the parent, and the child has its own picker,
  clipboard, `execCommand`, and `window.print` APIs. Main may also retain
  Ctrl+C for terminal SIGINT, leaving OS copy available inside that child.
- Fix:
  Apply a host-level policy at the shared preview surface. Enterprise Remote
  renders HTML source as escaped inert text and never mounts the active iframe;
  Local keeps the existing interactive preview. Place the provider above the
  whole workspace/Agent renderer so portals and every file/reference producer
  inherit the same decision. The Remote localhost panel must send only
  assignment/port/relative-path intent. Main resolves and retains the ticket
  URL, then opens it in the dedicated sandboxed no-bridge preview WebContents
  with its own ephemeral partition and request/navigation policy; never embed
  the assignment page in the workspace renderer.
  As a final Remote window boundary, reject `subFrame`/`object` requests and
  destroy the window on `frame-created` or subframe navigation. Do not enable
  preload Node integration in subframes: that would create a broader bridge
  surface rather than removing the untrusted realm.
  Keep the isolated preloads' context-menu and file-input key activation
  capture in both workspace and preview entries. Main must install the shared
  Remote session permission denial for permission check/request, device grants,
  and display media with `useSystemPicker: false`, suppress the WebContents
  context menu, and disable spellcheck. Keep Control+C available for terminal
  SIGINT while blocking unambiguous native clipboard alternatives such as
  Control+Insert and Shift+Insert. Keep Shift+Delete available to terminal
  applications; the isolated preload still denies DOM `cut` events.
- Validation:
  Render malicious HTML containing form, file input, script, and print calls
  under both policies. Assert Local still emits the sandboxed iframe and Remote
  emits no iframe/form/input/script markup while preserving escaped file text.
  Also pin the desktop runtime mapping so only Local enables active file HTML.
  For localhost preview, run the built-preload and enterprise client smokes and
  assert the separate preview WebContents has no Tutti bridge, cannot use local
  picker/clipboard/print/context menu/display capture, stays below the preview
  prefix, and is destroyed and cleared on authorization loss. Run
  `remoteSessionPermissions.test.ts` to pin all four Electron permission
  handlers and the disabled native display picker.
- References:
  [workspaceFilePreviewSurface.tsx](../../packages/workspace/file-preview/src/react/workspaceFilePreviewSurface.tsx)
  [workspaceFilePreviewPolicy.tsx](../../packages/workspace/file-preview/src/react/workspaceFilePreviewPolicy.tsx)
  [WorkspaceWindow.tsx](../../apps/desktop/src/renderer/src/app/windows/workspace/WorkspaceWindow.tsx)
  [workspaceRemotePreviewContribution.ts](../../apps/desktop/src/renderer/src/features/workspace-workbench/services/internal/workspaceRemotePreviewContribution.ts)
  [remotePreviewWindow.ts](../../apps/desktop/src/main/windows/remotePreviewWindow.ts)
  [remotePreviewWindowSecurity.ts](../../apps/desktop/src/main/windows/remotePreviewWindowSecurity.ts)
  [remoteSessionPermissions.ts](../../apps/desktop/src/main/windows/remoteSessionPermissions.ts)

### Enterprise package retains crash dumps or fails the crash-data policy check

- Symptom:
  `verify-enterprise-package-layout.mjs` reports that the built main is missing
  the crash-data retention policy, a private product module can call
  `crashReporter.start()`, or `tutti-enterprise-crash-*` directories remain
  after a normal Enterprise client exit.
- Quick checks:
  Confirm `productMain.ts` installs `installEnterpriseCrashDataPolicy` before
  the dynamic private product-module import. Inspect the built Enterprise main
  for the fixed disabled message, temporary-directory prefix, and `crashDumps`
  path marker. Do not treat `uploadToServer: false` as a fix: Electron still
  collects local dumps in that mode.
- Root cause:
  Crash reporter initialization is irreversible for the process and monitors
  later renderer processes. Installing policy after private top-level code or
  merely disabling upload can therefore retain assignment memory in a local
  minidump.
- Fix:
  Keep crash reporter denial in the fixed public product main, before any
  private composition code loads. Do not start or replace Electron/process
  crash reporter from the injected module. Other parameter methods do not
  capture anything while startup remains impossible, so do not freeze the whole
  Electron module object. Keep the app-owned PID-bound temporary crash directory
  and startup/quit cleanup intact; it is mode-`0700` on POSIX and inherits the
  per-user temp DACL on Windows. Startup cleanup must preserve any directory
  whose recorded owner process is live and must not remove symbolic links.
- Validation:
  Run `crashDataPolicy.test.ts`, the real-Electron Enterprise client smoke, and
  `build:enterprise:unpack`. The smoke must report
  `crashReporterDisabled: true`; the package verifier must report
  `crashReporterStartDisabled: true`. Native forced-crash/minidump inspection
  and the effective Windows temp-directory DACL remain separate signed-platform
  acceptance exercises.
- References:
  [crashDataPolicy.ts](../../apps/desktop/src/main/enterprise/crashDataPolicy.ts)
  [productMain.ts](../../apps/desktop/src/main/enterprise/productMain.ts)
  [verify-enterprise-package-layout.mjs](../../apps/desktop/scripts/verify-enterprise-package-layout.mjs)

### Enterprise package contains a service credential channel

- Symptom:
  `verify-enterprise-package-layout.mjs` rejects an Enterprise main, preload,
  or renderer JavaScript asset for a New API/provider, GitLab, JuiceFS, Vault,
  local-daemon, daemon-capability credential marker, or private-key PEM header.
- Quick checks:
  Inspect the named built asset and its source module for the reported marker
  name without printing any value. Confirm whether private composition code is
  reading a service credential directly or whether a Local credential path was
  accidentally pulled into the Enterprise graph.
- Root cause:
  Long-lived service credentials and the internal daemon capability belong
  behind the company boundary. A product module that reads those channels, or a
  Local dependency imported by the Remote entry, can put that authority in the
  client process even when the renderer never displays it.
- Fix:
  Remove the credential channel from desktop code. Route assignment operations
  through the authenticated Gateway and keep New API, GitLab, JuiceFS, Vault,
  and internal daemon authority in their private proxy/broker/service owners.
  Do not rename or compute the marker to evade the gate. If a longer unrelated
  identifier or a comment was flagged, add a focused parser regression instead
  of weakening the fixed marker set.
- Validation:
  Run the package-layout tests and rebuild the exact Enterprise package. Require
  `forbiddenServiceCredentialMarkersAbsent: true` and
  `rendererInlineScriptsAbsent: true` in the ASAR result. This gate verifies
  known static channel references only; the protected release must still scan
  arbitrary secret values and dependencies, and deployed acceptance must
  inspect process, environment, filesystem, logs, SQLite, and crash dumps.
- References:
  [enterprise-runtime-credential-markers.mjs](../../apps/desktop/scripts/enterprise-runtime-credential-markers.mjs)
  [verify-enterprise-package-layout.mjs](../../apps/desktop/scripts/verify-enterprise-package-layout.mjs)
  [desktop-release.md](./desktop-release.md)

### Browser Node focus pings miss iframe-hosted editors

- Symptom:
  Clicking or typing inside a workspace app selects text or edits content, but
  the owning Browser Node does not become the active node. This commonly shows
  up in rich document editors that render the editable surface inside a
  same-origin `iframe` or `srcdoc` frame.
- Quick checks:
  Inspect whether the app portals or mounts its editor into an iframe document.
  If the top-level workspace app preload listens on `window.document` only, the
  host will not receive pointer, focus, or keyboard pings from that child frame.
- Root cause:
  DOM events do not bubble from iframe documents to the parent document. Electron
  webview preloads also do not run in subframes unless the host enables
  `nodeIntegrationInSubFrames`, so iframe-hosted editors can interact normally
  while the Browser Node focus bridge stays silent.
- Fix:
  Enable subframe preload execution only for host-controlled Browser Node or
  workspace app guest preloads. Keep privileged workspace app bridges, such as
  `tuttiExternal`, and behavior-changing guest logic, such as `_blank` link
  interception, main-frame-only via `process.isMainFrame`. Install only passive
  interaction forwarding in subframes.
- Validation:
  Run Browser Node and desktop preload tests, desktop typecheck, and the desktop
  build. For workspace app preloads, inspect the built preload output so the
  guest files remain self-contained.
- References:
  [webviewSecurity.ts](../../packages/browser/workbench-node/src/electron-main/webviewSecurity.ts)
  [workspaceApp.ts](../../apps/desktop/src/preload/entries/workspaceApp.ts)
  [workspaceAppInteractionForwarding.ts](../../apps/desktop/src/preload/entries/workspaceAppInteractionForwarding.ts)

### Agent generated files under system temp do not open

- Symptom:
  Agent GUI shows a generated or changed file under a path such as
  `/var/folders/.../T/codex-presentations/...`, but clicking the file from
  Agent GUI or Message Center does not reveal it in FileManager.
- Quick checks:
  Confirm the desktop workspace files launch coordinator accepts the path, then
  confirm `tuttid` resolves the workspace file root for the requested absolute
  path instead of forcing the user home root. For Message Center clicks, confirm
  `open-local-asset-preview` link actions route into the same workspace files
  launch path as `open-file-manager`.
- Root cause:
  Some agent tools write durable-looking outputs to system temporary
  directories. FileManager can reveal a precise local path, but both the
  renderer launch filter and daemon workspace root resolution must allow that
  external absolute path. Message Center shares Agent GUI link actions, so a
  preview-only action that returns `false` can block the file panel even when
  the lower-level FileManager support is correct.
- Fix:
  Treat explicitly launched local absolute paths like direct hidden-file reveal:
  do not add them as projects or default locations, but allow FileManager to
  load the parent directory and apply normal local-file operations. Route
  `open-local-asset-preview` through `launchWorkspaceFiles` until a dedicated
  preview surface exists.
- Validation:
  Run the desktop Agent GUI link action test, the workspace files launch
  coordinator test, and `pnpm check:changed` for mixed desktop/Agent GUI
  changes.
- References:
  [desktopAgentGUILinkActions.ts](../../apps/desktop/src/renderer/src/features/workspace-agent/services/desktopAgentGUILinkActions.ts)

### Imported sessions trigger fresh-completion indicators

- Symptom:
  After importing Codex or Claude Code history, Agent GUI conversation rows show
  unread-completion lamps, or Message Center's priority view briefly shows many
  items under the recently-completed group, even though those sessions are
  historical imports rather than newly finished local runs.
- Quick checks:
  Inspect the session `runtimeContext`. Imported sessions should carry
  `imported: true`. Conversation summaries and Message Center items derived from
  them should preserve that marker before unread-completion or priority grouping
  is derived.
- Root cause:
  Agent GUI unread-completion lamps and Message Center's recently-completed
  group are notification-style surfaces. Imported history is persisted as
  completed agent activity, so if projection models treat imported sessions the
  same as live runtime completions, a bulk import can look like a burst of fresh
  completed work.
- Fix:
  Keep imported sessions visible in Agent GUI, Message Center, and completed
  filters, but exclude `runtimeContext.imported` items from unread-completion
  lamps and recently-completed groups.
- Validation:
  For Agent GUI rail read-state changes, run
  `pnpm --dir packages/agent/gui exec vitest run --environment jsdom contexts/workspace/presentation/renderer/agentGuiConversationList/agentGuiConversationListStore.spec.ts`.
  For Message Center grouping changes, run
  `pnpm --dir packages/agent/gui exec vitest run --environment jsdom agent-message-center/workspaceAgentMessageCenterModel.spec.ts agent-message-center/workspaceAgentMessageCenterViewModel.spec.ts`.
- References:
  [agentGuiConversationListStore.ts](../../packages/agent/gui/contexts/workspace/presentation/renderer/agentGuiConversationList/agentGuiConversationListStore.ts)
  [workspaceAgentMessageCenterModel.ts](../../packages/agent/gui/agent-message-center/workspaceAgentMessageCenterModel.ts)
  [workspaceAgentMessageCenterViewModel.ts](../../packages/agent/gui/agent-message-center/workspaceAgentMessageCenterViewModel.ts)

### FileManager home-relative paths break only the list pane

- Symptom:
  Launching FileManager for a path such as `~/docs/spec.md` leaves the left
  file list, selection, or reveal state wrong while a separate file preview can
  still open the file.
- Quick checks:
  Trace whether the path reaches `requestWorkspaceFilesLaunch` as `~/...` or
  was already rewritten by AgentGUI link resolution. Then compare the
  FileManager list request with the preview-node read path.
- Root cause:
  FileManager list/reveal goes through workspace logical path normalization and
  `tuttid` directory listing. Those layers treat `~/...` as a relative segment,
  not as the user home. Preview nodes can bypass that chain by reading an
  already absolute local file path directly.
- Fix:
  Expand `~` and `~/...` at the desktop launch boundary using the platform
  home directory, and keep AgentGUI link actions from resolving home-relative
  paths against the project root before desktop launch.
- Validation:
  Run the workspace files launch coordinator test and the AgentGUI workspace
  link action test, then `pnpm check:changed` for mixed desktop and AgentGUI
  changes.

### Claude SDK rejects live bypassPermissions mode

- Symptom:
  A Claude Code SDK session starts in `default`, `auto`, or plan mode, then live
  switching to `bypassPermissions` fails with
  `Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions`.
  Or the session state already shows `permissionModeId=bypassPermissions`, but
  ordinary tools such as Bash still surface AgentGUI approval prompts.
- Quick checks:
  Inspect the SDK query options emitted by `packages/agent/claude-sdk-sidecar`.
  `allowDangerouslySkipPermissions` must be enabled when the query is created,
  not only when the initial permission mode is already `bypassPermissions`.
  In root/sandboxed runtimes, confirm the sidecar process receives
  `IS_SANDBOX=1`. If the query launched correctly, inspect the sidecar
  `canUseTool` callback path; bypass mode should short-circuit ordinary tools
  after preserving special handling for `AskUserQuestion` and `ExitPlanMode`.
- Root cause:
  Claude SDK treats bypass permission support as a session launch capability.
  `query.setPermissionMode("bypassPermissions")` cannot enable that capability
  after the query has already started. Tutti's sidecar also owns the
  `canUseTool` callback; if that callback always requests AgentGUI approval,
  it can reintroduce prompts even after the SDK permission mode is bypass.
- Fix:
  Gate bypass availability with the same rule as Claude Agent ACP: non-root
  processes can bypass, and root processes can bypass only when `IS_SANDBOX` is
  set. Launch the SDK query with `allowDangerouslySkipPermissions` whenever
  that gate passes, regardless of the current permission mode. In `canUseTool`,
  handle `AskUserQuestion` and `ExitPlanMode` first, then directly allow
  ordinary tools when the effective permission mode is `bypassPermissions`.
- Validation:
  Add sidecar coverage for a `default` session whose query still receives
  `allowDangerouslySkipPermissions: true`, plus daemon runtime coverage that
  Claude SDK sidecar process env includes `IS_SANDBOX=1`. Add callback coverage
  proving bypass mode allows an ordinary Bash request without
  `approval_requested`, while `AskUserQuestion` still surfaces user input.

### Claude Code logs out after sending a message (invalid_grant, credentials wiped)

- Symptom:
  Inside the desktop app, sending a message around the OAuth token expiry window
  leaves Claude Code in a "Not logged in · Please run /login" state. The keychain
  entry (`Claude Code-credentials`) has empty `accessToken`/`refreshToken` and
  `expiresAt: 0`, while the plaintext `~/.claude/.credentials.json` may still hold
  a valid token. The Claude CLI alone does not reproduce it.
- Quick checks:
  Capture `/v1/oauth/token` traffic (mitmproxy). A failure may show `Client
disconnected` immediately before later refresh attempts return `400
invalid_grant`. Daemon logs may also show an extra `claude-code` process start
  with `cwd=/`, `hasModel=false`, and a different `agent_session_id` from the
  real conversation session; that shape is the hidden live-model discovery
  session.
- Root cause:
  Composer-options loading spawned a hidden, `visible:false` Claude live-model
  discovery session that shares the on-disk credential store with the real
  conversation session and deleted it as soon as the model list was read. When
  it performs an OAuth refresh near expiry, the server can rotate the refresh
  token even if the local client disconnects before receiving or persisting the
  response. The real session later refreshes with the now-consumed refresh
  token, gets `400 invalid_grant`, and Claude Code wipes the stored credentials.
  Because `fallbackStorage` prefers the (now empty) keychain entry over the
  still-valid plaintext file, the user is locked out.
- Fix:
  Cold composer options must always have a static Claude fallback (`default`,
  `opus`, `sonnet`, `haiku`, plus any configured custom model) so the UI never
  depends on live discovery. A cold-start live discovery may run at most once per
  provider/workspace/cwd cache key, but it must be hidden, serialized with other
  Claude startups, and deleted only after a delayed grace period rather than
  immediately after the model list appears. Successful discovery updates the
  daemon live-model cache; later composer-options calls prefer cached models or
  model options reported by a real running Claude session over the static
  fallback. Claude Create model validation should only use cached live-model
  options; it must not start discovery. If the daemon exits before the delayed
  cleanup timer fires, later persisted-session reads must delete the stale
  hidden discovery session instead of restoring it as a real conversation.
- Validation:
  Add daemon service tests for Create cache-only validation, SendInput waiting
  on the Claude startup slot before runtime exec, static Claude cold-start model
  options, reusing model options from a running Claude session, cold-start
  discovery running once, delayed hidden discovery cleanup, and stale persisted
  hidden discovery cleanup after restart. Run targeted agent service Go tests
  plus the daemon Go lint/test/build lanes.
- References:
  [composer_live_model_discovery.go](../../services/tuttid/service/agent/composer_live_model_discovery.go)
  [model_validation.go](../../services/tuttid/service/agent/model_validation.go)

### Claude Code sessions fail with `effectiveSource: "none"` when CC-Switch or similar proxy tools are used

- Symptom:
  Tutti desktop sessions for the `claude-code` provider never connect. The UI
  reports `agent session is not connected` even though the same Claude CLI
  works fine when run from a terminal session that loaded CC-Switch (or a
  similar `~/.claude/settings.json` proxy).
- Quick checks:
  In `tuttid.log` search for `CLAUDE_CODE_AUTH_REFRESH_DEBUG`. If
  `credentials.effectiveSource` is `"none"` and both `keychain.found` and
  `plaintext.found` are `false`, but `~/.claude/settings.json` contains an
  `env` block with `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL`, the
  sidecar never propagated the file's `env` to the Claude SDK.
- Root cause:
  CC-Switch writes proxy credentials into `~/.claude/settings.json`'s
  `env` field. The native Claude CLI picks them up because the user shell
  exports them into `process.env`, but the Tutti
  `claude-sdk-sidecar` is launched directly without going through a shell,
  so those variables are missing. The sidecar previously only merged
  `process.env` with the ACP payload `env` and never read the file.
- Fix:
  Read the Claude settings files in the sidecar and merge their `env`
  blocks into the Claude SDK query options, between `process.env` (lower
  priority) and the ACP payload `env` (higher priority). The merge covers
  `${CLAUDE_CONFIG_DIR}/settings.json` (defaulting to `~/.claude`) plus
  project-level `.claude/settings.json` / `.claude/settings.local.json`
  walking from the filesystem root to the session `cwd`, matching the
  native CLI's layering. See `claudeSettingsEnv` and `ensureQuery` in
  [claude-sdk-sidecar main.ts](../../packages/agent/claude-sdk-sidecar/src/main.ts).
  The agentstatus probe reads the same `$CLAUDE_CONFIG_DIR`-aware location
  (`claudeSettingsDeclares` in
  [provider_custom_config.go](../../services/tuttid/service/agentstatus/provider_custom_config.go))
  so the environment wizard and the runtime agree on whether credentials
  exist.
- Validation:
  Run `pnpm --filter @tutti-os/claude-sdk-sidecar test` and
  `cd services/tuttid && go test ./service/agentstatus/`. Unit tests cover
  reading, non-string value skipping, missing file, malformed JSON, missing
  `env` field, user/project/local layering, and `CLAUDE_CONFIG_DIR`
  resolution.
- Note:
  `credentials.effectiveSource` only tracks OAuth material (keychain or
  `.credentials.json`). For API-key/proxy users it stays `"none"` even
  after the fix; a connected session is the success signal, not that field.

### Fixed-assignment provider looks ready but fails on first process start

- Symptom:
  Enterprise/fixed-assignment provider status reports `ready`, installed, and
  authenticated, but the first Agent turn fails because the runner, command,
  or assignment credential is unavailable.
- Quick checks:
  Confirm fixed wiring received a `RunnerProviderProbe`, and inspect whether
  the status snapshot reason came from that probe rather than provider-manifest
  membership. Then verify the Agent process transport was constructed with the
  same trusted assignment ID carried by the fixed workspace resolver.
- Root cause:
  A provider manifest is authorization and launch policy, not runtime health.
  Treating a configured command/model entry as evidence of installation or
  authentication lets stale credentials, a missing image executable, or an
  unavailable runner appear healthy. Likewise, copying a caller-supplied
  workspace/room value directly into runner scope makes the transport choose
  authorization context too late.
- Fix:
  Keep the fixed provider catalog policy-only. Obtain readiness exclusively
  from the required assignment-runner probe and project missing, failed, or
  inconsistent results as unknown/unavailable. Construct the Agent runner
  transport with one trusted assignment ID and reject empty or mismatched
  `RoomID` values before calling the backend.
- Validation:
  Cover absent, failing, and inconsistent probes; prove each blocks Agent
  availability. Cover empty and foreign process scopes and assert the runner
  starter receives zero calls. Run targeted race tests plus the Agent daemon
  and `services/tuttid` Go test/build/vet lanes.

### Runner failure exposes a VM path or credential fragment

- Symptom:
  A failed fixed-assignment Agent, terminal, or Git request returns a raw mTLS,
  runner, filesystem, environment, command, stdout, or stderr string in an HTTP
  developer message, Agent `LastError`, terminal metadata, or Git patch result.
- Quick checks:
  Inject a canary path and token into each runner client's start/control error
  and into Git/PTY result fields. Inspect the returned error text,
  `apierrors.Classify(...).DeveloperMessage`, persisted Agent state, terminal
  start/exit projection, and Git API result. Also verify `errors.Is` and
  `errors.As` still find the injected typed cause inside the trusted process.
- Root cause:
  Transport causes and diagnostic result fields are not client contracts.
  Returning them directly lets the generic API classifier copy `err.Error()`
  into `DeveloperMessage`, lets Agent startup persist it, and lets Git or PTY
  result mapping echo arbitrary runner strings.
- Fix:
  Wrap runner calls with `executionbackend.WrapRunnerError` and a closed
  operation enum. Preserve the cause only through unwrapping; never concatenate
  it into the wrapper text. Keep provider stdout as the Agent protocol but
  suppress runner stderr/lifecycle diagnostics. Validate Git refs, logical
  roots, and repository-relative result paths, and omit remote Git command
  output. Derive terminal title/profile from validated request context and
  project only exit code plus known signals. Do not apply this wrapper to Local
  backends.
- Validation:
  Run the execution-backend, runner-process, runner-Git, runner-terminal, and
  API-error canary tests under `go test -race`, followed by Agent daemon and
  `services/tuttid` test/vet/build lanes. The canary must be absent from every
  public string while typed cause checks continue to pass.
- References:
  [errors.go](../../packages/execution/backend/errors.go)
  [runner_process_transport.go](../../packages/agent/daemon/runtime/runner_process_transport.go)
  [git_execution_backend_runner.go](../../services/tuttid/service/agent/git_execution_backend_runner.go)
  [terminal_execution_runner.go](../../services/tuttid/service/workspace/terminal_execution_runner.go)

### Runner starts an Agent process but the daemon never attaches or sends input

- Symptom:
  Runner logs show that the Agent container was created, but `tuttid` records a
  `process_start` failure, receives an empty process ID, or the process WebSocket
  closes with policy status `1008` as soon as the daemon sends `initialize`.
- Quick checks:
  Inspect only bounded runner diagnostics: the process-start response key set,
  process-ID byte count, stream stage, frame type, and WebSocket close status.
  Never log the process ID, token, command, input, stdout, or stderr. Compare the
  HTTP response and WebSocket input against the `ExecutionBackend` contract,
  not the PTY protocol.
- Root cause:
  A runner helper can accidentally return `{ created, record }` to a handler
  that already wraps its result, serializing the public process ACK as a nested
  object instead of the process record. A second common error is reusing the
  terminal input decoder: terminal input uses `data`, while Agent process input
  uses canonical base64 in `bytesBase64`.
- Fix:
  Return the exact process record from the start helper and serialize that
  record once. Keep separate bounded decoders for process and terminal frames;
  validate canonical base64 before forwarding bytes. Preserve fail-closed
  behavior for missing identities and malformed frames.
- Validation:
  Assert every start ACK field and the process-ID shape in the runner simulation
  test, then run the public live client smoke. The Agent check succeeds on a
  completed assistant message for the requested turn; a reusable conversation
  session may return to a ready/created state instead of becoming permanently
  `completed`.
- References:
  [runnerd server](../../tools/docker-simulations/runnerd/server.mjs)
  [execution runner client](../../services/tuttid/service/executionrunner/client.go)
  [remote-client live smoke](../../tools/docker-simulations/scripts/remote-client-live-smoke.mjs)

### Fixed assignment can read trusted-zone files through a Local CLI command

- Symptom:
  A remote/fixed-assignment caller can invoke an `agent-context.*` CLI command
  with an absolute image path or workspace symlink and cause `tuttid` to read
  and encode a file from its own mount namespace. Session/resource output may
  also reveal daemon physical attachment paths.
- Quick checks:
  List CLI capabilities with hidden/integration capabilities included and look
  for any `agent-context.` ID. Then inspect the provider handlers for direct
  `os.ReadFile`, `LocalAttachmentPath`, or `localPath` output that bypasses the
  fixed workspace resolver and runner boundary.
- Root cause:
  Capability filtering controls discovery, not invocation. Registering a Local
  provider in fixed composition leaves every command handler reachable by ID,
  and Local attachment helpers intentionally operate on daemon-host paths.
  Logical workspace validation elsewhere does not protect this separate call
  path.
- Fix:
  Do not register the Local `agent-context` provider in fixed composition.
  Remote AgentGUI uses the assignment-scoped HTTP services instead. If remote
  CLI support is added later, implement fixed-safe commands that accept only
  logical assignment paths, read through runner/file-service APIs, and never
  return a physical path.
- Validation:
  Build the real fixed composition, enable hidden capability listing, and prove
  no `agent-context.` command is present. Invoke representative start/send and
  session-output IDs through the daemon handler with absolute, symlink, and
  foreign-assignment inputs and require command-not-found without touching the
  target.
- References:
  [wiring.go](../../services/tuttid/wiring.go)
  [wiring_execution_test.go](../../services/tuttid/wiring_execution_test.go)

### Fixed assignment exposes Agent history from a foreign workspace

- Symptom:
  After restoring or reusing a daemon volume, a caller can supply another
  workspace ID to an Agent session, message, generated-file, section, pin,
  delete, clear, or attachment endpoint and observe or mutate rows that are not
  owned by the active assignment.
- Quick checks:
  Confirm fixed wiring installed a `FixedAssignmentSessionAccessPolicy` with
  the same trusted assignment ID as the workspace resolver. Seed a foreign
  session in the backing store, call each public Agent data API with that
  workspace ID, and instrument the store: the expected result is canonical
  session-not-found with zero reader or mutator calls. Also confirm fixed
  wiring leaves `PromptAttachmentStore` empty.
- Root cause:
  File/cwd confinement and the single-workspace catalog do not automatically
  scope Agent SQLite queries. Agent APIs historically passed their caller's
  workspace ID directly to session and message repositories, so stale foreign
  rows remained selectable even though no second workspace appeared in the
  catalog. Local attachment reads were a separate daemon-host path.
- Fix:
  Install the fixed assignment Agent access policy in the composition root and
  validate workspace ownership before every persisted session/message/file
  read or mutation. Return not-found for a mismatch so the backing store cannot
  become an existence oracle. Do not compose the Local attachment store in
  fixed mode, and reject attachment content and physical-path reads before
  session lookup until a remote asset contract exists. Keep the policy unset
  in Local mode.
- Validation:
  Run `go test -race ./service/agent -run TestFixedAssignmentSessionAccessPolicy`
  and the fixed composition test.
  Tests must prove foreign rows remain unchanged, store call counts stay zero,
  an existing same-assignment attachment still fails by policy, and Local
  attachment tests continue to pass.
- References:
  [session_access_policy.go](../../services/tuttid/service/agent/session_access_policy.go)
  [service_attachments.go](../../services/tuttid/service/agent/service_attachments.go)
  [wiring.go](../../services/tuttid/wiring.go)

### Fixed file validation passes but the operation reaches a different root or entry

- Symptom:
  Fixed-assignment path checks pass, yet a file read/write reaches a tree that
  is not the configured assignment root, or recursive copy/delete follows a
  same-root symlink exchanged into the final name after a type check.
- Quick checks:
  Inspect adapter construction for two independent opens of the configured
  physical path: one used by `openat2`/mount validation and another used by
  `os.Root` or the real operation. Compare their opened file identities, not
  just their path strings. For copy/delete, search for `Lstat(name)` followed
  by `OpenFile(name)` or `OpenRoot(name)`; Go's rooted resolver safely contains
  a relative symlink but intentionally follows it, which is not the stricter
  recursive-mutation contract.
- Root cause:
  Two individually confined descriptors are not one boundary. The configured
  path can name different directories between opens, allowing validation to
  inspect the assignment while the operation remains pinned to another tree.
  Separately, checking a directory entry and reopening its mutable name lets a
  concurrent `RENAME_EXCHANGE` substitute a same-root symlink target.
- Fix:
  Open one `os.Root` and derive the Linux validation dirfd by opening `.` through
  that exact root. Keep both descriptors for the adapter lifetime; never reopen
  the configured path for a second role. For recursive copy/delete, open the
  final component from an already-pinned parent FD with `O_NOFOLLOW` and Linux
  `RESOLVE_NO_SYMLINKS`, then recurse using the returned directory FD. Do not
  clean failed creates or copies by a name another process can replace. Fixed
  composition must reject Local or marker-only replacement adapters and close
  the root descriptors during wiring shutdown.
- Validation:
  Assert `os.SameFile` for the operation and validation root descriptors, then
  rename/replace the configured root path and prove reads remain on the original
  tree. Race a real directory against a same-root relative symlink with Linux
  `RENAME_EXCHANGE`; copy/delete must never materialize or remove the victim.
  Also run privileged bind-mount and `/proc` fixtures and require
  `ErrPathEscapesRoot`.
- References:
  [fixed_assignment_files.go](../../services/tuttid/data/workspace/fixed_assignment_files.go)
  [wiring_composition.go](../../services/tuttid/wiring_composition.go)

### Fixed-assignment daemon refuses startup after an Agent runner interruption

- Symptom:
  A fixed-assignment `tuttid` restart fails with the stable unresolved Agent
  runner-process reconciliation error before Agent runtime or HTTP API exposure.
  Restarting repeatedly produces the same fail-closed result.
- Quick checks:
  From privileged operator tooling, inspect aggregate counts and states in
  `workspace_agent_runner_processes` for the assignment. A `reserved` row means
  runner start may have happened without a committed process identity; an
  `active` row means an exact process identity was committed but no explicit
  exit frame was durably observed. Do not copy launch/process IDs into ordinary
  logs, tickets, or client-visible diagnostics.
- Root cause:
  Fixed Agent startup journals `reserved` before calling the runner, changes it
  to `active` before exposing the connection, checkpoints each authoritative
  sequence before delivery, and deletes the row only before delivering an
  explicit exit frame. A daemon crash, lost activation acknowledgement,
  persistence failure, stream error, or EOF can therefore leave an intentionally
  ambiguous row. EOF is not proof that the remote process exited.
- Fix:
  Keep the assignment quarantined unless the configured private runner client
  implements atomic generation settlement. Startup uses the same package-owned
  client as normal Start/Attach, asks it to fence and reap the exact reserved or
  active launch generation, requires a matching `Sealed=true` response, deletes
  the complete old row with an exact SQLite CAS, and finally rechecks ownership
  plus an empty table. The runner must serialize settle with delayed/retried
  starts under a monotonic owner fence and retain a generation tombstone through
  the stale-owner retry window. An ordinary lookup miss, terminate
  acknowledgement, EOF, attach error, or expired-looking lease is insufficient.
  Any missing capability, timeout, mismatch, CAS conflict, new row, or storage
  failure keeps quarantine. After successful settlement, normal provider resume
  starts a fresh generation; the daemon never attaches the old protocol stream.
  If the private runner cannot supply those semantics, follow the assignment
  reset/reprovision runbook. Never delete the SQLite row blindly.
  The final empty-table read is defense in depth, not a lifetime database lock.
  Confirm the RWO volume has one daemon owner and that the supervisor has
  stopped the previous daemon; runner owner fencing must independently reject
  stale Start/Attach/control calls.
- Validation:
  Run `go test -race ./runtime -run 'RunnerProcess(Registry|Settlement)'` from
  `packages/agent/daemon`, then
  `go test -race ./data/workspace -run SQLiteAgentRunnerProcess` and
  `go test -race . -run 'AgentRunnerReconciliation|FixedAssignmentDaemon(Reconciles|Quarantines|Requires)'` from
  `services/tuttid`. Tests must prove store-before-runner,
  checkpoint/exit-before-delivery, stable sanitized failures, no Attach during
  settlement, exact CAS under activation/checkpoint/ABA races, a final empty
  re-read, and quarantine before runtime/API construction on every ambiguity.
- References:
  [runner_process_registry.go](../../packages/agent/daemon/runtime/runner_process_registry.go)
  [runner_process_settlement.go](../../packages/agent/daemon/runtime/runner_process_settlement.go)
  [sqlite_agent_runner_processes.go](../../services/tuttid/data/workspace/sqlite_agent_runner_processes.go)
  [wiring_agent_runner_reconciliation.go](../../services/tuttid/wiring_agent_runner_reconciliation.go)
  [wiring.go](../../services/tuttid/wiring.go)

### Daemon shutdown leaves a provider or terminal runner process alive

- Symptom:
  `tuttid` finishes its ordinary shutdown path, but a provider process or PTY
  whose startup overlapped shutdown remains alive in the Local host or
  assignment runner. The leaked process may be absent from the shutdown scan
  even though its start call returned successfully.
- Quick checks:
  Gate the process/PTY backend just before startup returns, begin shutdown, and
  inspect whether shutdown returns before the gate is released. Also attempt a
  second start after shutdown begins; it must fail immediately instead of
  entering the backend.
- Root cause:
  Snapshot-and-close is not a startup barrier. If shutdown copies the session
  map while a backend start is still in flight, that start can register its
  process after the copied set has already been reaped. Closing a report channel
  independently can similarly race a late enqueue and panic or lose a queued
  report.
- Fix:
  Publish a one-way closing state before waiting for startup ownership handoff.
  Reject new starts, wait for starts already across the gate, then scan and reap
  the complete registered set. For Agent reports, seal the queue under the same
  mutex used by enqueue, close it once, and wait for the worker to drain and
  flush its coalescer up to the shutdown deadline.
- Validation:
  Run the deterministic blocked-start tests, then the targeted race lanes:
  `go test -race ./runtime -run 'TestControllerShutdown'` from
  `packages/agent/daemon` and
  `go test -race ./service/workspace -run 'TestTerminalServiceCloseWaitsForLateCreate'`
  from `services/tuttid`.
- References:
  [controller_shutdown.go](../../packages/agent/daemon/runtime/controller_shutdown.go)
  [terminal.go](../../services/tuttid/service/workspace/terminal.go)

### Runner control timeout leaves a blocked goroutine and stream alive

- Symptom:
  A process or PTY input/control path returns after its timeout, but goroutine
  dumps keep showing a blocked `Send`, `CloseInput`, `Signal`, `Terminate`, or
  `Kill` transport call. Repeating the failure grows goroutine count and
  retains the runner stream or credentials.
- Quick checks:
  Inspect whether the caller starts the control method in a goroutine and only
  times out a separate `select`. Then inject a control implementation that
  blocks until its context is canceled and verify both the method and caller
  return.
- Root cause:
  A timeout around waiting for a goroutine does not cancel the operation inside
  that goroutine. Without a context in the control contract, the call can block
  forever even though the outer path appears bounded.
- Fix:
  Put `context.Context` on every transport in-flight input/control method and
  require implementations to honor cancellation. Derive a bounded context at
  the ownership layer and call the method synchronously; do not leave an
  uninterruptible cleanup goroutine behind. Require attachment `Close` to
  promptly unblock `Recv` and return because it has no context parameter.
- Validation:
  Use a fake control that waits on `ctx.Done()`, assert the deadline reaches the
  fake, and run the focused process/PTY cleanup tests under `-race -count=20`.
- References:
  [process.go](../../packages/execution/backend/process.go)
  [runner_process_connection_receive.go](../../packages/agent/daemon/runtime/runner_process_connection_receive.go)

### Terminal memory grows after processes have exited

- Symptom:
  Repeatedly opening and finishing terminals causes the daemon heap and terminal
  session map to grow without bound. Old output snapshots remain reachable long
  after the UI has stopped referring to those sessions.
- Quick checks:
  Compare active, starting, and retained-ended manager counts. Confirm capacity
  is reserved before `StartPTY`, natural exit and explicit termination both
  enter the ended queue, and the queue length never exceeds the configured
  retention window. A capacity rejection must not increment backend start
  calls.
- Root cause:
  Bounding each session's scrollback does not bound the service. Keeping every
  ended session in the manager multiplies the per-session output/replay cap by
  an unbounded session count. Counting only registered active sessions also lets
  concurrent backend starts exceed process capacity while they are still in
  flight.
- Fix:
  Reserve active capacity under the manager mutex before invoking the backend.
  Fail closed when active plus starting reservations reach the limit; never
  evict a running session to make room. On the first terminal state, append the
  session to a completion-order retention queue. When the queue exceeds its
  limit, release the PTY and lifetime context, close retained subscribers, clear
  output/replay buffers, and only then remove the manager reference.
- Validation:
  Test in-flight active-limit rejection, deterministic ended-session eviction,
  retained attach/snapshot, and repeated create/terminate map bounds. Run
  `go test -race ./service/workspace -run 'TestTerminalService(ActiveLimit|EvictsEnded|RetainedMap|ConcurrentTerminate)'`
  from `services/tuttid`.
- References:
  [terminal_session_retention.go](../../services/tuttid/service/workspace/terminal_session_retention.go)
  [terminal_runtime_session.go](../../services/tuttid/service/workspace/terminal_runtime_session.go)

### Idle Local terminal intermittently asks to confirm a foreground process

- Symptom:
  A command has just exited and the shell prompt is visible, but terminal close
  briefly reports `foreground-process`, sometimes without a leader command.
- Quick checks:
  Compare `TIOCGPGRP` with the shell process group, probe the reported group
  with signal `0`, and repeat the lookup for a few milliseconds before treating
  an unresolved group as live work.
- Root cause:
  The kernel PTY foreground-group value can briefly retain the process group of
  a command that exited before the interactive shell reclaims the terminal.
  A single `TIOCGPGRP` read turns that transition into a flaky confirmation.
- Fix:
  Treat `ESRCH` as idle. When the group differs from the shell but its leader is
  temporarily unresolved, retry the bounded inspection while honoring the
  request context; remain conservative only after the retry window.
- Validation:
  Run
  `go test -race ./service/workspace -run '^TestTerminalServiceCloseGuardRequiresConfirmationForForegroundProcess$' -count=100`
  from `services/tuttid`.
- References:
  [terminal_foreground_unix.go](../../services/tuttid/service/workspace/terminal_foreground_unix.go)

### A canceled terminal create shuts down every durable terminal

- Symptom:
  One HTTP client disconnects just after runner PTY startup and all terminal
  APIs begin returning service-unavailable; existing assignment PTYs are
  terminated even though SQLite itself is healthy.
- Quick checks:
  Block `CreateTerminalRuntime` after `StartPTY` returns, cancel only the request
  context, and inspect which context reaches the store. Also check whether a
  rejected runner start calls `Close` without first sending termination.
- Root cause:
  Once startup ownership crosses its handoff, the request context no longer
  owns cleanup. Reusing it for the durable commit misclassifies cancellation as
  a storage fault. Separately, canceling the attachment lifetime before sending
  termination can remove the only runner control path and orphan a PTY with no
  SQLite row.
- Fix:
  Claim negotiated-PTY cleanup ownership, send bounded termination, then cancel
  and close the attachment. Complete the SQLite create with a bounded internal
  context derived through `context.WithoutCancel`; actual durable failures still
  fail the complete terminal subsystem closed. Private runner start remains
  idempotent by assignment/runtime-session and garbage-collects crash-window
  orphans.
- Validation:
  Run the durable caller-cancellation test and the runner rejected-start cleanup
  test under `-race -count=20`.
- References:
  [terminal_execution_start.go](../../services/tuttid/service/workspace/terminal_execution_start.go)
  [terminal_execution_runner.go](../../services/tuttid/service/workspace/terminal_execution_runner.go)
  [terminal_durable.go](../../services/tuttid/service/workspace/terminal_durable.go)

### Enterprise login fails before the authorization browser opens on Linux

- Symptom:
  Remote authentication reports that platform secure credential storage is
  unavailable even though Electron `safeStorage.isEncryptionAvailable()` is
  true.
- Quick checks:
  After Electron `app` is ready, inspect
  `safeStorage.getSelectedStorageBackend()` without printing credentials. A
  result of `basic_text`, `unknown`, or a missing API is intentionally refused.
- Root cause:
  Electron can report encryption availability while using Linux `basic_text`,
  whose hardcoded plaintext-password fallback does not meet the enterprise
  refresh-credential boundary. `unknown` also means the backend is not ready or
  cannot be trusted yet.
- Fix:
  Provide a working Secret Service/libsecret or KWallet environment and confirm
  Electron selects `gnome_libsecret`, `kwallet`, `kwallet5`, or `kwallet6`.
  Do not bypass the check with `--password-store=basic`; Linux remains a
  synthetic-data VDI PoC rather than the production client boundary.
- Validation:
  Run the enterprise Electron authentication tests and the opt-in real
  safe-storage smoke on the target image. Never include a real refresh token in
  diagnostic output.
- References:
  [electronAuthentication.ts](../../apps/desktop/src/main/enterprise/electronAuthentication.ts)
  [secureCredentialStore.ts](../../apps/desktop/src/main/enterprise/secureCredentialStore.ts)

### macOS safeStorage smoke hangs on the generic Electron Keychain item

- Symptom:
  The opt-in Electron `safeStorage` smoke never reaches `app.whenReady()` or its
  JavaScript timeout, and a process sample is blocked in
  `SecKeychainFindGenericPassword` during application launch.
- Quick checks:
  Confirm the smoke is running the unpackaged Electron binary and inspect only
  the Keychain service name, never credential values. A generic
  `Electron Safe Storage` item may be shared with unrelated development apps.
- Root cause:
  Unpackaged Electron apps default to the same application name. macOS can
  block on an existing generic Keychain item's ACL or authorization prompt
  before JavaScript timers can run.
- Fix:
  Give the smoke a fixed, dedicated test application name with `app.setName`
  before readiness. Do not disable Keychain, switch to plaintext storage, or
  reuse the production product identity as a test workaround.
- Validation:
  Run
  `pnpm --filter @tutti-os/desktop test:enterprise-safe-storage-smoke` and
  require an encrypted round trip plus the existing disk canary and file-mode
  assertions.
- References:
  [enterpriseSafeStorageSmoke.mjs](../../apps/desktop/test/enterpriseSafeStorageSmoke.mjs)

### Packaged or Remote desktop exits before Electron becomes ready

- Symptom:
  Startup exits with a fixed unsafe command-line or environment error before
  authentication, the daemon, or a workspace window starts. This can happen
  even when the same diagnostic flag works in an unpackaged Local development
  run.
- Quick checks:
  Inspect only command-line switch and environment variable names, never their
  values. Look for Chromium debugging/proxy/certificate/extension/profile
  switches, Node inspector or TLS overrides, Electron logging/run-as-Node
  variables, updater test controls, or duplicate `tutti-runtime-mode`,
  `tutti-remote-capabilities`, or `tutti-remote-watermark` arguments.
- Root cause:
  A packaged or Remote client must not let launcher-controlled flags reopen a
  debugging endpoint, change network trust/routing, activate Node behavior, or
  override verified product policy. Bootstrap therefore applies the closed
  command-line/environment policy before Electron readiness.
- Fix:
  Remove the unsafe launcher input. Do not weaken the packaged/Remote policy to
  regain a diagnostic workflow; use an unpackaged Local development build in a
  non-sensitive environment instead. Product-owned Remote values must have one
  canonical source and appear exactly once.
- Validation:
  Run the command-line policy tests. The Linux packaged smoke must reject both
  `--remote-debugging-port=0` and a forged watermark argument before its normal
  Local health probe. Signed macOS and Windows installers require their own
  platform exercises.
- References:
  [desktopElectronCommandLinePolicy.ts](../../apps/desktop/src/main/desktopElectronCommandLinePolicy.ts)
  [smoke-linux-desktop-package.mjs](../../tools/scripts/smoke-linux-desktop-package.mjs)

### The functional Enterprise client runs but has no visible macOS window

- Symptom:
  The launcher reports `workspace-window.created`, `ready-to-show`, and
  `did-finish-load`, and the Electron process remains alive, but macOS exposes
  no on-screen `Tutti Enterprise Sandbox` window.
- Quick checks:
  Distinguish a hidden BrowserWindow from a blank renderer. Check the macOS
  window list for the Electron PID and title; once a window exists, capture it
  only when the functional product has explicitly disabled content protection.
  Do not infer visibility from process existence or renderer load events alone.
- Root cause:
  The unpackaged functional launcher starts Electron directly with an initially
  hidden BrowserWindow. On this path the normal readiness flow may complete
  without the window remaining visible and focused in the active macOS session.
- Fix:
  Keep the shared production window flow unchanged. The functional product
  observer explicitly shows and focuses the window at `ready-to-show`, with one
  bounded delayed recovery when it is still not visible. Do not use
  always-on-top, weaken Remote navigation policy, or enable DevTools merely to
  surface the window.
- Validation:
  Require the title and non-zero bounds in the on-screen macOS window list, then
  verify a screenshot contains the Remote renderer rather than only the window
  background and watermark.
- References:
  [functional product module](../../tools/docker-simulations/remote-client/enterpriseProductModule.ts)
  [local Enterprise launcher](../../tools/docker-simulations/remote-client/run-local-client.mjs)

### Linux AppImage contains a non-Linux daemon or CLI

- Symptom:
  A Local AppImage is present, but extraction or startup reports that bundled
  `tuttid`/`tutti` is not ELF, or Linux cannot execute one of those files.
- Quick checks:
  Run `file` on the AppImage and both extracted Go executables. Confirm the
  package was built on a native Linux host rather than by invoking
  `build:linux` from macOS.
- Root cause:
  Electron-builder can construct a Linux outer package from another host,
  while the Local preparation step builds its embedded Go daemon and CLI with
  the host toolchain defaults. The result can therefore look like a Linux
  artifact but contain Darwin service binaries.
- Fix:
  Build Local Linux packages only on native Linux. Keep the early packaging
  guard fail closed; do not bypass it or relabel host-format binaries. Use the
  native Linux package-smoke workflow or a controlled Linux build host.
- Validation:
  Run `pnpm --filter @tutti-os/desktop build:linux` on Linux, followed by
  `xvfb-run --auto-servernum pnpm smoke:desktop-linux-package`. Require the
  smoke to verify ELF for the AppImage, daemon, and CLI before startup.
- References:
  [build-desktop-package.sh](../../tools/scripts/build-desktop-package.sh)
  [desktop-release.md](./desktop-release.md#linux-package-smoke)

### Enterprise Docker smoke sees 404 from a healthy Gateway container

- Symptom:
  `docker compose up --wait` reports `tutti-sim-gateway` healthy, but the host
  smoke gets a plain-text 404 from `http://localhost:8080/health`; assignment,
  WebSocket, LLM-token, and MR checks then fail together.
- Quick checks:
  Compare `docker logs tutti-sim-gateway`, `docker port
tutti-sim-gateway`, `lsof -nP -iTCP:8080 -sTCP:LISTEN`, and `curl
--noproxy '*' http://127.0.0.1:8080/health`. Also check whether shell HTTP
  proxy variables omit loopback from `NO_PROXY`, without logging proxy
  credentials.
- Root cause:
  A host service may already own 8080 even when a VM-backed Docker engine
  reports that it published the same port. Shell proxy routing can make the
  mismatch harder to recognize. The returned 404 belongs to the wrong local
  service, not the healthy Gateway container.
- Fix:
  Do not stop an unrelated user process. Set the same bounded
  `TUTTI_SIM_GATEWAY_PORT` override for Compose and `scripts/smoke.mjs`; keep
  every published mapping loopback-only. The smoke's curl probes must bypass
  proxies explicitly.
- Validation:
  Start with an unused override such as 18080, require the advertised
  assignment and WebSocket URLs to use it, run the full smoke, inspect that
  `docker port tutti-sim-gateway 8080/tcp` is exactly
  `127.0.0.1:<override>`, then remove containers and volumes.
- References:
  [docker-compose.yml](../../tools/docker-simulations/docker-compose.yml)
  [smoke.mjs](../../tools/docker-simulations/scripts/smoke.mjs)

### Remote desktop never opens after the mandatory update check

- Symptom:
  Authentication succeeds, but Remote bootstrap reports update readiness
  failure and opens no assignment window. A later updater success does not
  revive that process.
- Quick checks:
  Confirm the channel is `stable`, policy is `auto`, the initial check settles
  within 30 seconds, status is settled rather than `idle`/`checking`, and
  `checkedAt` is fresh. During an existing session, check whether `checking`
  exceeded two minutes or the last successful check exceeded four hours.
- Root cause:
  Minimum-version enforcement cannot rely on a configured updater that never
  completed a current check. Remote composition therefore requires a bounded,
  fresh initial result and installs a monotonic runtime guard; stale or
  regressed state invalidates the authorization lease synchronously.
- Fix:
  Repair the signed stable update source, platform updater support, time source,
  or update driver. Restart and reauthenticate after readiness is restored;
  never restore an invalidated lease from a later status event.
- Validation:
  Run update-readiness tests for hung, rejected, stale, `idle`, and long-running
  `checking` states, plus the desktop service tests that prove backend and
  window startup never occurs after failure.
- References:
  [updateReadiness.ts](../../apps/desktop/src/main/enterprise/updateReadiness.ts)
  [desktopAppServices.ts](../../apps/desktop/src/main/desktopAppServices.ts)

### Enterprise Remote app remains in the Dock but has no window

- Symptom:
  After the Enterprise Remote window is backgrounded or minimized, clicking its
  macOS Dock icon leaves the Electron process active but no workspace window is
  visible.
- Quick checks:
  Inspect the process only through window-count/accessibility state; do not
  dump renderer storage or credentials. A zero-window process with a healthy
  main PID indicates that activation did not restore or recreate the primary
  window. Check the fixed Gateway health endpoint separately.
- Root cause:
  The assignment's HttpOnly session cookie is shorter-lived than the desktop
  refresh credential. A renderer request after the cookie expires can trigger
  the fail-closed Remote authorization cleanup and destroy windows while the
  Electron process remains in the Dock. A simple window-count check also
  misses minimized/hidden windows. The session partition's `webRequest`
  policy applies to main-process `session.fetch()` too; if the narrowly-scoped
  `POST /desktop-session` renewal route is omitted, every renewal is cancelled
  by the renderer egress filter and the same failure appears about 30 seconds
  after startup.
- Fix:
  Remote main renews the assignment session without clearing the renderer
  partition; the request filter explicitly permits only the assignment-scoped
  `POST /desktop-session` exchange needed by that main-owned renewal. It also
  performs one renewal before macOS activation restores or recreates the
  primary window. Restart and reauthenticate only when the authorization lease
  was genuinely invalidated by the Gateway.
- Validation:
  Run the Remote backend renewal test and lifecycle activation tests. Verify
  that renewal does not call renderer storage/cache clear, and that a Dock
  activation restores an existing window instead of opening duplicate startup
  windows.
- References:
  [desktopBackendRuntime.ts](../../apps/desktop/src/main/desktopBackendRuntime.ts)
  [desktopAppLifecycle.ts](../../apps/desktop/src/main/desktopAppLifecycle.ts)
  [remoteWorkspaceHttpPolicy.ts](../../apps/desktop/src/main/windows/remoteWorkspaceHttpPolicy.ts)

### Enterprise OIDC refresh times out and requires a desktop restart

- Symptom:
  Remote authorization is invalidated with the fixed
  `OIDC credential refresh timed out.` error, and later restore or login
  attempts in the same process report that a restart is required. Sign Out and
  Quit may log the fixed
  `OIDC authorization cleanup failed.` message.
- Quick checks:
  Check whether the token endpoint, Keychain/DPAPI adapter, or injected
  credential persistence exceeded its configured deadline. Record only the
  operation phase and fixed error class; never print token values, provider
  response bodies, ciphertext, or underlying storage errors.
- Root cause:
  Aborting a promise does not prove that its underlying token or storage work
  stopped. The enterprise session therefore revokes the known token family and
  deletes local state through an independent bounded path. A pending save can
  still poison the serialized credential queue, so every refresh timeout
  installs a process-lifetime restart latch; a save that remains pending past
  its compensation window is a cleanup failure. Logout cleanup failure installs
  the same latch, while a detached late source snapshot may revoke only within
  the logout epoch that created it.
- Fix:
  Repair the non-responsive IdP or secure-store dependency, then use Sign Out
  and Quit and restart the desktop. Do not bypass the restart latch or convert a
  cleanup failure into success. Private control-plane offboarding and server
  token-family revocation remain authoritative if client cleanup cannot finish.
- Validation:
  Run the focused OIDC tests for never-settling refresh, load, save, source
  snapshot ordering, repeated logout, late rotated-token cleanup, and the
  bounded Sign Out and Quit path. Confirm all boundary errors omit injected
  canary details and that no reauthentication begins in the timed-out process.
- References:
  [oidc.ts](../../apps/desktop/src/main/enterprise/oidc.ts)
  [oidcRefreshCleanup.ts](../../apps/desktop/src/main/enterprise/oidcRefreshCleanup.ts)
  [oidcLogoutCleanup.ts](../../apps/desktop/src/main/enterprise/oidcLogoutCleanup.ts)
  [signOut.ts](../../apps/desktop/src/main/enterprise/signOut.ts)

### Enterprise upgrade requires login again after refresh-state V2 rollout

- Symptom:
  The first Remote launch after upgrading does not restore the previous OIDC
  session and opens the authorization browser, even though encrypted credential
  state exists on disk.
- Quick checks:
  Without printing or decrypting token material, confirm the old file was
  addressed through the raw product credential key or lacks the
  `TUTTI-OIDC-REFRESH-CREDENTIAL-V2` magic. Check whether issuer, client ID,
  token endpoint, revocation endpoint, or the product credential namespace
  changed.
- Root cause:
  V1 was bound only to a subject stored beside the token. It could be copied or
  restored under another provider configuration, so V2 deliberately refuses to
  refresh or revoke V1, future, malformed, or context-mismatched state. V2 uses
  a domain-separated context hash and context-derived storage key.
- Fix:
  Delete unbound local state without sending it to the currently configured IdP
  and complete interactive PKCE login. Require the revocation endpoint and
  enforce the rollout's minimum client version. The IdP/control plane must
  revoke old token families and enforce rotation/reuse detection; do not build a
  client-side migration that guesses continuity from the ciphertext itself.
- Validation:
  Copy V2 ciphertext across issuer and credential namespaces and restore V1,
  future, and malformed envelopes. All cases must make zero refresh/revocation
  calls, delete the local state, and require login. Verify a valid V2 logout
  still attempts server revocation even when local deletion reports an error.
- References:
  [oidcCredentialBinding.ts](../../apps/desktop/src/main/enterprise/oidcCredentialBinding.ts)
  [oidcCredentialState.ts](../../apps/desktop/src/main/enterprise/oidcCredentialState.ts)
  [oidc.ts](../../apps/desktop/src/main/enterprise/oidc.ts)

### Remote WebSocket URL resolves but the renderer handshake is blocked

- Symptom:
  Main successfully obtains a Gateway WSS URL, but the renderer's event or
  terminal socket is cancelled by the Remote request filter. Reusing the same
  URL also fails even though its origin is allowlisted.
- Quick checks:
  Confirm the URL was returned by the current runtime's ticket client, consumed
  within 30 seconds, and opened exactly once. Check for a private client that
  returns the same URL for multiple issuance calls or code that opens a second
  socket from a cached URL. Remote composition must not carry a development
  `rendererUrl`; there is deliberately no renderer-origin WS/WSS exception.
- Root cause:
  Origin allowlisting alone lets compromised renderer code probe arbitrary
  same-origin WSS paths. Main therefore registers each validated ticket URL in a
  bounded monotonic-time registry, and the session request filter atomically
  consumes that exact URL once. Invalidation clears the registry.
- Fix:
  Resolve a fresh ticket for every connect/reconnect and pass the runtime-owned
  abort signal to the real private fetch. Never cache, replay, or synthesize a
  same-origin WSS path. Gateway TTL, route/assignment binding, one-shot server
  consumption, and socket closure remain mandatory.
- Validation:
  Assert first consumption succeeds, second consumption and arbitrary
  same-origin paths fail, duplicate issuance fails within the handoff window,
  expiry and invalidation clear pending entries, and reconnect requests a new
  ticket. Also inject a hosted-renderer origin and prove a forged socket still
  reaches the exact-ticket consumer and fails. Run the Enterprise Remote client
  smoke to complete a real loopback TLS/WSS handshake with an HttpOnly session
  cookie and prove replay of that exact URL is denied. The schema-v4 smoke also
  closes the production renderer event-stream client's first subscribed socket
  and requires its automatic reconnect to obtain a distinct one-shot ticket and
  restore the subscription. It separately obtains a terminal ticket through
  preload/IPC/main, exchanges `input`, `resize`, and sequenced `output` frames,
  and proves terminal URL replay denial. This is not production Gateway,
  event/terminal-adapter semantics, runner, or repeated-failure backoff-timing
  evidence.
- References:
  [desktopRemoteWebSocketTicket.ts](../../apps/desktop/src/main/desktopRemoteWebSocketTicket.ts)
  [workspaceWindowSecurity.ts](../../apps/desktop/src/main/windows/workspaceWindowSecurity.ts)

### A valid Remote REST or preview request is cancelled before reaching the Gateway

- Symptom:
  A renderer request under the configured Gateway origin fails at the Electron
  request filter, even though a direct browser test of the private endpoint
  succeeds.
- Quick checks:
  Inspect the final URL, HTTP method, Chromium `resourceType`, assignment path,
  and advertised capability. Check for nested percent encoding, a trailing or
  dot segment, a sibling workspace ID, an upload/App/account/CLI/provider-action
  route, terminal `/ws`, Git patch mutation, or a preview loaded as `xhr`,
  `media`, or a frame. Also verify `previewBaseUrl` does not equal or contain the
  API route space.
- Root cause:
  Remote main deliberately does not accept every request below `apiBaseUrl`.
  Renderer code can call native `fetch` without the typed REST helper, so a
  prefix-only session filter would let that path bypass assignment/capability
  policy and the helper's nested-encoding checks. Preview URLs carry an HttpOnly
  session and must remain passive raster image loads rather than a general HTTP
  relay.
- Fix:
  Use only the typed Tutti client and the main preview resolver. Add a real
  OpenAPI route to the closed main policy when a supported Remote feature needs
  it; do not widen the API base or preview prefix. Preview must use
  `GET`/`HEAD` with Chromium resource type `image`. Keep API and preview route
  spaces disjoint. The Gateway must independently authorize the method, route,
  assignment, query, and body.
- Validation:
  Exercise the method/route matrix in `workspaceWindowSecurity.test.ts`,
  including sibling/admin paths, nested `%25` encoding, capability omission,
  upload and terminal `/ws` denial, preview resource types, and legitimate query
  data. Confirm production `onBeforeRequest` forwards URL, method, and resource
  type into the structured policy. The Enterprise Remote client smoke must also
  send allowed and denied probes through real loopback HTTPS and observe server
  `Set-Cookie` on the next allowed request.
- References:
  [remoteWorkspaceHttpPolicy.ts](../../apps/desktop/src/main/windows/remoteWorkspaceHttpPolicy.ts)
  [workspaceWindowSecurity.ts](../../apps/desktop/src/main/windows/workspaceWindowSecurity.ts)

### Remote preview failure exposes a bearer or private upstream response

- Symptom:
  A localhost-preview error shown in the renderer contains an Authorization
  value, private Gateway response body, internal URL, or HTTP-client detail.
- Quick checks:
  Inspect the injected main-process preview resolver, not renderer UI first.
  Search its rejected error text for the current access-token canary and verify
  whether it actually binds the supplied `AbortSignal` to the private fetch.
- Root cause:
  The resolver receives the short-lived Gateway access token in main. Letting
  its raw rejection cross the runtime IPC seam turns an HTTP-library diagnostic
  into a credential projection, even though bootstrap config itself is clean.
- Fix:
  Catch only at the main-owned resolver boundary, re-check the authorization
  epoch so invalidation wins, and otherwise throw the fixed
  `Remote preview request failed.` error. Never log, wrap, interpolate, or copy
  the private rejection. Pass the runtime-owned abort signal through to the
  real private request.
- Validation:
  Reject with token and response-body canaries and assert neither survives IPC
  serialization. Then invalidate authorization before a deferred rejection;
  the signal must be aborted and only `DesktopRemoteAuthorizationError` may
  surface.
- References:
  [desktopBackendRuntime.ts](../../apps/desktop/src/main/desktopBackendRuntime.ts)
  [desktopBackendRuntime.test.ts](../../apps/desktop/src/main/desktopBackendRuntime.test.ts)

### Enterprise desktop packaging reports that the output lock is owned

- Symptom:
  An Enterprise package command exits before compilation with
  `Another Enterprise desktop package build owns the workspace output lock.`
- Quick checks:
  Look for another `build-desktop-package.sh` process using the same checkout.
  Inspect `.tmp/desktop-enterprise-package.lock/owner-pid`; do not delete the
  directory while that process or any child packager is still active.
- Root cause:
  Every Enterprise variant shares `out-enterprise`. The package wrapper uses an
  atomic directory lock across clean, compile, package, and verification so a
  concurrent unsigned build cannot replace a signed build's inputs. An abrupt
  machine shutdown or uncatchable process kill can leave the directory behind.
- Fix:
  Let the active build finish. If the recorded process is definitively gone and
  no Enterprise builder child remains, remove only the stale
  `.tmp/desktop-enterprise-package.lock` directory and rerun the supported
  package command. Do not bypass the wrapper or point multiple direct Vite
  builds at the same checkout.
- Validation:
  Start one Enterprise package command and confirm a second command fails
  before clearing `out-enterprise`. After the first exits normally, confirm the
  lock is removed and a later command can acquire it.
- References:
  [build-desktop-package.sh](../../tools/scripts/build-desktop-package.sh)
  [desktop-release.md](desktop-release.md)

### A valid CRLF SSE stream fails as malformed JSON or produces empty events

- Symptom:
  A Responses or Messages stream works with LF fixtures but the contract probe
  rejects a CRLF stream as invalid JSON, or treats every ordinary line as a
  complete event.
- Quick checks:
  Feed the parser a fragmented `\r\n` pair and a multiline `data:` event. Check
  whether the blank-line expression can backtrack and reinterpret the `\r` and
  `\n` of one CRLF pair as two separate line endings.
- Root cause:
  An expression such as `(\r\n|\r|\n){2}` can first try CRLF, then backtrack to
  standalone CR plus standalone LF to satisfy the repetition. One physical
  line ending is then mistaken for the empty line that terminates an SSE event.
- Fix:
  Treat CRLF atomically. Standalone CR must assert that it is not followed by
  LF, and standalone LF must assert that it is not preceded by CR. Keep partial
  delimiters buffered across byte chunks and bound total, line, and event size.
- Validation:
  Run `node --test tools/scripts/new-api-contract.test.mjs`. The focused test
  fragments a CRLF pair across chunks, parses multiline JSON data, and checks
  event-name/type matching and size failures.
- References:
  [new-api-contract-sse.mjs](../../tools/scripts/new-api-contract-sse.mjs)
  [new-api-contract.test.mjs](../../tools/scripts/new-api-contract.test.mjs)

### A modified base64url signature still verifies

- Symptom:
  A token test changes the final base64url character, but the verifier accepts
  the token and the decoded signature bytes still match.
- Quick checks:
  Decode the original and modified signature segments and compare both the
  bytes and their canonical re-encoding. Check whether the changed character
  altered only unused padding bits.
- Root cause:
  Permissive base64url decoders may accept multiple textual encodings for the
  same byte sequence. A byte-only MAC comparison therefore authenticates the
  bytes but fails to enforce a unique token serialization, so a visibly
  modified token can remain valid.
- Fix:
  Bound and validate the encoded segment, decode it, require
  `decoded.toString("base64url")` to equal the original segment, then compare the
  fixed-length MAC with `timingSafeEqual`. Apply the same canonical round trip
  to the signed payload before parsing claims.
- Validation:
  Mutate the final signature character to a different valid base64url
  character and require rejection, even when the permissive decoder would
  produce identical bytes. Also retain malformed length, signature mismatch,
  expiry, audience, and assignment-scope cases.
- References:
  [llm-proxy/server.mjs](../../tools/docker-simulations/llm-proxy/server.mjs)
  [enterprise-docker-simulations.test.mjs](../../tools/scripts/enterprise-docker-simulations.test.mjs)

### Alpine Git broker passes host tests but Smart HTTP returns 502

- Symptom:
  The Git broker's host-side clone/push test passes, but the built Alpine image
  returns `git_smart_backend_failed` or HTTP 502 for `info/refs`.
- Quick checks:
  Run `git --exec-path` and check for `git-http-backend` inside the actual
  broker image. Do not infer its presence from `git`, `git-http-fetch`, or a
  host macOS/Linux Git installation.
- Root cause:
  Alpine splits the server-side `git-http-backend` executable into the
  `git-daemon` package. Installing only `git` still provides clone/push client
  commands, so zero-Docker host tests can pass while the image lacks its CGI
  backend.
- Fix:
  Install both `git` and `git-daemon` in the broker image. Keep a real Compose
  smoke that performs authenticated clone and push through the published
  broker port; syntax and host-process tests alone cannot prove image package
  contents.
- Validation:
  Build the broker image, assert `git-http-backend` exists below
  `git --exec-path`, then run `node scripts/smoke.mjs` against the complete
  Docker simulation stack. The Smart HTTP lane must also deny protected-main
  and non-fast-forward pushes and bind the accepted commit to the Gateway MR
  response.
- References:
  [gitlab-broker/Dockerfile](../../tools/docker-simulations/gitlab-broker/Dockerfile)
  [smoke.mjs](../../tools/docker-simulations/scripts/smoke.mjs)
  [enterprise-docker-simulations.test.mjs](../../tools/scripts/enterprise-docker-simulations.test.mjs)

### JuiceFS init exits successfully but the gateway never starts

- Symptom:
  Compose reports the one-shot JuiceFS init as exited successfully, then the
  gateway fails with `exec: "gateway": executable file not found`; init logs
  may also show `--bucket: not found` or a missing `format` argument.
- Quick checks:
  Inspect the effective `Path`, `Args`, `Entrypoint`, and `Cmd` for both
  containers. Run `docker compose config` and confirm the format options are
  not separate shell lines and the gateway starts the `juicefs` binary rather
  than a nonexistent `gateway` executable.
- Root cause:
  Compose command/entrypoint semantics differ from shell syntax. A multiline
  `sh -c` value can preserve newlines that turn continuation-looking options
  into separate commands, while list/string `command: gateway ...` replaces
  the image command without prepending `juicefs`. A trailing `|| true` can then
  hide the failed format and satisfy `service_completed_successfully`.
- Fix:
  Use `entrypoint: ["juicefs"]` plus an exec-form argument list for both
  `format` and `gateway`. Let format errors fail the init container. Pass object
  store credentials through the supported environment rather than literal
  `$VARIABLE` command arguments, and set the gateway's own MinIO credentials
  explicitly.
- Validation:
  Run `docker compose config --quiet`, the Compose graph unit test, then
  `docker compose up -d --build --wait` and `node scripts/smoke.mjs`. Both the
  one-shot init and gateway health dependency must complete without ignored
  errors.
- References:
  [docker-compose.yml](../../tools/docker-simulations/docker-compose.yml)
  [enterprise-docker-simulations.test.mjs](../../tools/scripts/enterprise-docker-simulations.test.mjs)

### The VDI VM provisions but AppImage or Kasm setup runs out of space

- Symptom:
  An isolated Linux x86-64 VM starts successfully, but `pnpm install`, Linux
  desktop packaging, the Kasm image build/pull, or nested Docker fails with
  `ENOSPC`/`no space left on device`. The VM may have been configured with a
  large thin disk even though `df` reports only a few GiB free. The current
  launcher instead stops before copy/build with `vdi_storage_insufficient`,
  or with `vdi_storage_check_failed` when it cannot measure both roots.
- Quick checks:
  Run `df -h` on the virtualization host and inside the VM. Read Docker's root
  with `docker info --format '{{.DockerRootDir}}'`, then check that filesystem
  and `docker system df`. Use
  `docker context inspect --format '{{json .Endpoints.docker.Host}}'` to confirm
  that the selected daemon is reached through a local absolute Unix socket;
  TCP, SSH, named-pipe, and relative-socket contexts are rejected as
  `vdi_remote_docker_denied`. Do this before copying the checkout or installing
  dependencies; a configured thin-disk maximum is not reserved physical
  capacity.
- Root cause:
  The Phase 1 fixture needs simultaneous space for repository dependencies,
  the Linux AppImage, the pinned Kasm base and build layers, its profile volume,
  and the workspace's nested rootless-Docker data. A VM manager can advertise a
  larger sparse disk while the backing host has too little physical free space
  to materialize it.
- Fix:
  Use a disposable isolated VM backed by at least 20 GiB of real free capacity
  beyond its base OS, with additional headroom for experiment output. Stop and
  destroy a failed disposable VM before retrying elsewhere. Select its local
  Docker Unix-socket context rather than bypassing the endpoint check. Do not
  weaken the isolated-VM boundary, reuse the host Docker socket, or delete
  unrelated user data merely to make the PoC fit.
- Validation:
  Recheck host, guest, workspace, Docker endpoint, and Docker-root free space;
  build the Linux AppImage; then run `pnpm vdi:poc -- up`, `verify`, and `down`.
  Passing the logical preflight is not physical-capacity evidence. Only a
  completed automated summary plus the closed manual acceptance record counts
  as Phase 1 evidence.
- References:
  [VDI PoC README](../../tools/vdi-poc/README.md)
  [run-vdi-poc.mjs](../../tools/scripts/run-vdi-poc.mjs)

### The OrbStack reference deployment stays Pending after image builds

- Symptom:
  `deploy.sh` builds the reference images, then waits until rollout timeout
  while every Pod remains `Pending`. Scheduler events report an untolerated
  `node.kubernetes.io/disk-pressure:NoSchedule` taint. Current versions stop at
  the schedulability preflight before starting image builds.
- Quick checks:
  Run `kubectl describe node orbstack`, inspect the `DiskPressure`,
  `MemoryPressure`, `PIDPressure`, and `Ready` conditions, and check the actual
  host filesystem with `df -h`. A dynamically sized VM disk is not evidence
  that its backing macOS filesystem has usable capacity.
- Root cause:
  Kubelet adds pressure taints to prevent new Pods when node capacity crosses
  eviction thresholds. Building several local images before checking the node
  can consume more of the scarce resource and hide the actual cause behind a
  five-minute rollout wait.
- Fix:
  Free or expand capacity without deleting unrelated user data, then wait for
  kubelet to clear the pressure condition and taint. Do not add a workload
  toleration or manually remove a pressure taint while its condition remains
  true. Re-run `deploy.sh` only after the preflight passes.
- Validation:
  Require `check-node-schedulability.sh orbstack` to succeed, confirm the node
  condition is healthy, and then run the deployment and complete Kubernetes
  smoke. The helper's unit test must also prove a pressure condition and its
  scheduling taint fail closed.
- References:
  [Kubernetes deployment README](../../tools/docker-simulations/kubernetes/README.md)
  [check-node-schedulability.sh](../../tools/docker-simulations/kubernetes/check-node-schedulability.sh)
  [enterprise-docker-simulations.test.mjs](../../tools/scripts/enterprise-docker-simulations.test.mjs)

### KubeVirt Arm64 software-emulation VM stays Starting on `host-passthrough`

- Symptom:
  On an Apple-silicon Kubernetes node without `/dev/kvm`, KubeVirt creates the
  `virt-launcher` Pod but the VMI remains `Scheduled` or `Starting`. Events and
  the compute-container log report that Arm64 QEMU does not support CPU mode
  `host-passthrough` with the current hypervisor.
- Quick checks:
  Confirm the actual Kubernetes node architecture, test whether `/dev/kvm` is
  exposed inside the node, inspect the KubeVirt
  `developerConfiguration.useEmulation` value, then read VMI events before
  changing the VM image or storage. Also check whether the platform is an
  Apple-silicon VM layer such as OrbStack rather than a dedicated Linux KVM
  node.
- Root cause:
  KubeVirt's Arm64 admission path permits only the `host-passthrough` CPU model,
  while libvirt requires a software-emulated Arm64 guest to use a QEMU CPU
  model such as `max`. Enabling `useEmulation` selects QEMU but does not resolve
  that CPU-model conflict. Host capacity and an Arm64 container disk do not
  supply hardware virtualization to the nested Kubernetes node.
- Fix:
  For production, stop and move the workload to a dedicated Linux node with
  verified `/dev/kvm`; never label a software-emulation node as hardware
  verified. For an explicitly acknowledged development smoke only, use the
  checked-in KubeVirt installer and assignment manifest. They enable the
  release-coupled Sidecar gate and use a structured `onDefineDomain` XML hook
  to replace only the final CPU model with QEMU `max`. Do not apply that hook to
  the production profile or treat it as an isolation/performance workaround.
- Validation:
  Require `verify-manifest.mjs` and the KubeVirt tool tests to pass, observe one
  libvirt domain in `running`, then require the VM to return to `Halted`, its
  VMI to disappear, both RWO claims to remain bound, and the default service
  account token mount to remain disabled. Production acceptance additionally
  requires the hardware preflight and must report software emulation disabled.
- References:
  [KubeVirt foundation README](../../tools/enterprise-sandbox/kubevirt/README.md)
  [KubeVirt on Arm64](https://kubevirt.io/user-guide/cluster_admin/virtual_machines_on_Arm64/)
  [KubeVirt hook sidecars](https://kubevirt.io/user-guide/user_workloads/hook-sidecar/)
  [Upstream Arm64 emulation issue](https://github.com/kubevirt/kubevirt/issues/11917)

### The Enterprise Remote Gateway on direct 9443 cannot be reached

- Symptom:
  `pnpm dev:enterprise-remote` fails before opening Electron because the live
  backend smoke cannot resolve the direct HTTPS Gateway on port `9443`, or SSH
  to the configured OrbStack host times out. The Sandbox route is intentionally
  not served through a CDN/proxy or the default HTTPS port.
- Quick checks:
  From the client, run `tailscale status`, `tailscale ping <orbstack-host>`,
  `ssh -o ConnectTimeout=5 <user>@<orbstack-ip> 'kubectl config current-context'`,
  and `curl --noproxy '*' -i --max-time 10
https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway/health`. On the host, confirm the `orbstack`
  Kubernetes context, the node is Ready and schedulable, the dedicated Sandbox
  Certificate is Ready, and the Gateway/OIDC ingress services have ready
  endpoints.
- Root cause:
  The host may be asleep/offline, Tailscale may have no direct or relay path,
  or the host's `9443 -> apiwebsecure` bridge may be down while the Gateway Pod
  remains healthy. Retrying the Electron build cannot repair any of these
  conditions.
- Fix:
  Wake or reconnect the host and Tailscale first. Then verify the API TLS
  Secret, the DNS-only `sandbox.singularity-x.ai` A record, the dedicated
  Sandbox Certificate, the `apiwebsecure` Ingress annotations, and the host
  bridge on `9443`; rerun the reference deployment rollout on the OrbStack
  host, verify Gateway and OIDC health, and only then retry the client smoke.
  If cert-manager reports DNS-01 propagation failure, test the configured
  recursive resolver from a cluster Pod; a resolver returning stale NXDOMAIN
  must be replaced with a reachable public resolver before retrying issuance.
  Keep the Enterprise client fail-closed; do not bypass its HTTPS/WSS origin
  checks by pointing it at plaintext port-forwards or `443`.
- Validation:
  Require a successful SSH/Kubernetes health check, Gateway `/health`, OIDC
  discovery, and the complete live smoke before claiming the local Electron
  experience is available.
- References:
  [Remote-client Kubernetes README](../../tools/docker-simulations/kubernetes/README.md)
  [remote-client live smoke](../../tools/docker-simulations/scripts/remote-client-live-smoke.mjs)

### The Assignment VM fails bundle integrity or exhausts its root disk

- Symptom:
  The VMI reaches `Running`, but runner, daemon, preview, and LLM health never
  become ready. The serial console reports either a bundle SHA-256 mismatch or
  `No space left on device` while extracting `/opt/tutti`.
- Quick checks:
  Read the `guest-console-log` container for the current `virt-launcher` Pod,
  compare the digest in `assignment-runtime-identity` with the artifact
  server's `SHA256SUMS`, and confirm that the artifact Deployment was recreated
  after rebuilding its fixed local tag. Distinguish the small ephemeral Ubuntu
  root disk from the mounted state and workspace claims.
- Root cause:
  Applying an unchanged fixed-tag artifact Deployment leaves its old Pod
  serving the previous bundle while the runtime Secret contains the new
  digest. After that mismatch is corrected, expanding the Node/Docker bundle
  directly onto the base image's small root filesystem can still fill it even
  though the persistent claims have ample capacity. Cloud-init is once-per-root
  disk, so neither failure recovers inside the same VMI.
- Fix:
  Use the checked-in runtime deploy ordering: restart and await the artifact
  Deployment, halt and delete any current VMI, then start a fresh VMI. Cache and
  expand the reviewed bundle under `/state/runtime-root` and expose only the
  fixed `/opt/tutti` and `/opt/enterprise-sandbox` symlinks; do not disable the
  digest check or enlarge an unrelated workspace claim as a workaround.
- Validation:
  Run the runtime-image tool test, require the serial marker
  `TUTTI_ASSIGNMENT_BOOTSTRAP ready`, and complete the runner, `tuttid`,
  preview, rootless-process, and LLM proxy smokes from outside the VM.
- References:
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)
  [runtime deploy](../../tools/enterprise-sandbox/runtime-image/kubernetes/deploy.sh)

### Rootless Docker restarts continuously on an Ubuntu 24.04 Assignment VM

- Symptom:
  The serial console repeatedly starts and stops
  `tutti-rootless-docker.service`; the runtime-image loader never completes and
  the bootstrap does not emit `TUTTI_ASSIGNMENT_BOOTSTRAP ready`.
- Quick checks:
  Read the rootless service output from the current `virt-launcher` Pod's
  `guest-console-log` container and confirm the guest still reports
  `kernel.apparmor_restrict_unprivileged_userns = 1`.
- Root cause:
  Ubuntu 24.04 restricts unprivileged user namespaces unless the executable has
  an AppArmor `userns` grant. Docker's DEB supplies the RootlessKit profile, but
  the Assignment development image uses checksum-pinned static rootless extras,
  so it must install the equivalent profile itself.
- Fix:
  Let bootstrap load the checked-in profile for the exact resolved
  `/state/runtime-root/opt/tutti/docker/rootlesskit` path before starting the
  service, and fail if the stable `/opt/tutti` entry no longer resolves there.
  Do not turn off `kernel.apparmor_restrict_unprivileged_userns` globally. Keep
  rootless service output in the user journal and emit only a bounded tail to
  the serial console when bootstrap cannot start it.
- Validation:
  Require the manifest verifier and runtime-image tests to enforce the scoped
  profile, then recreate the VMI and require the full rootless Docker and LLM
  smoke suites to pass.
- References:
  [Docker rootless troubleshooting](https://docs.docker.com/engine/security/rootless/troubleshoot/)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### A non-root terminal cannot access the Assignment rootless Docker socket

- Symptom:
  `docker compose version` works in the terminal container, but `docker version`
  reports permission denied for `/run/tutti-docker/docker.sock`. `stat` inside
  the container shows the socket as group `0` while the terminal joins a
  different supplemental group.
- Root cause:
  A rootless daemon's host user/group and its IDs inside the daemon user
  namespace are not interchangeable. Leaving the socket on the daemon's guest
  group makes a bind-mounted socket appear as root-owned inside its child
  container, so the non-root terminal cannot use it.
- Fix:
  Start the rootless daemon with the reviewed numeric socket group and join that
  same in-namespace group in the terminal container. Do not make the socket
  world-writable, run the terminal as root, or expose a VM/cluster host Docker
  socket.
- Validation:
  Recreate the VMI so cloud-init installs the updated user unit, then require
  the live Remote-client smoke to observe both a Docker server version and a
  Compose version through the terminal PTY.
- References:
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)
  [Docker daemon CLI reference](https://docs.docker.com/reference/cli/dockerd/)

### The Assignment VM loads its offline archive but cannot find a digest image

- Symptom:
  `docker load` completes, but `tutti-runtime-images.service` fails an image
  inspection or runner later tries to pull a digest while the VM is intended to
  use only its reviewed offline archive.
- Quick checks:
  Extract `manifest.json` from `runtime-images-arm64.tar` and inspect
  `RepoTags`. A digest-only source saved by Docker can appear with an empty tag
  list even though all of its content is present.
- Root cause:
  Docker's save/load archive restores repository tags, not a runnable registry
  digest association for an input that had no saved tag. Inspecting or running
  the original `name@sha256:...` reference after the offline load therefore
  fails or reaches the network.
- Fix:
  During the checksum-pinned artifact build, tag the two already digest-pulled
  fixture images with the exact reviewed local tags before `docker save`. Permit
  those values in runner only behind `TUTTI_REFERENCE_LOCAL_IMAGE=1`; never
  accept arbitrary tag overrides, and keep production defaults digest-pinned.
- Validation:
  Require the archive loader to inspect all three local identities, complete
  its marker, and pass a real runner process plus terminal smoke inside the VM.
  Keep the archive SHA-256 check ahead of `docker load`.
- References:
  [Assignment runtime build](../../tools/enterprise-sandbox/runtime-image/build.sh)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### Assignment workspace initialization cannot create its README

- Symptom:
  `tutti-workspace-init.service` exits immediately and its serial diagnostic
  reports failure on the first write below `/workspace`, even though the PVC
  mountpoint was created with the intended owner before mounting.
- Quick checks:
  Compare the owner of the mounted filesystem root with the VM `sandbox` UID,
  then distinguish guest UID `1000` from rootless Docker's subordinate-ID map.
- Root cause:
  Mounting an ext4 volume hides the ownership of the pre-created mountpoint.
  A fresh filesystem root is owned by root, and container UID `1000` maps to
  subordinate UID `100999` when the rootless daemon itself is guest UID `2000`;
  granting an ACL to guest UID `1000` authorizes the wrong account.
- Fix:
  Set ownership after the mount, remove the unrelated guest-UID ACL, and grant
  access/default ACLs to the `sandbox` service account plus only the exact
  mapped agent/terminal and execution UIDs. Apply default ACLs only to
  directories so later bootstraps remain idempotent when files already exist.
- Validation:
  Require `TUTTI_WORKSPACE_INIT ready`, then start both a runner process and a
  terminal container that write only below the fixed workspace root.
- References:
  [Assignment runtime bootstrap](../../tools/enterprise-sandbox/runtime-image/kubernetes/bootstrap.sh)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### An Assignment VM is ready but its runtime Service has no Endpoint

- Symptom:
  The serial console reports `TUTTI_ASSIGNMENT_BOOTSTRAP ready`, yet the
  `assignment-runtime` EndpointSlice contains no addresses and every
  cluster-side smoke request times out.
- Quick checks:
  Compare the Service and NetworkPolicy selectors with the actual
  `virt-launcher` Pod labels. Do not assume `vm.kubevirt.io/name` equals the
  `VirtualMachine` resource name when the guest has an explicit hostname.
- Root cause:
  A generated KubeVirt name label can reflect the VMI/guest identity rather
  than the longer controller object name. Selecting it couples product routing
  to controller-specific label semantics and silently produces an empty
  Service.
- Fix:
  Select the conjunction of the domain-owned assignment label and
  `app.kubernetes.io/component=assignment-vm` in the Service, every VM-facing
  NetworkPolicy, and operational discovery. This also avoids matching the
  assignment's artifact Pod, which carries the assignment label but not the VM
  component.
- Validation:
  Require one ready EndpointSlice address and complete the external runner,
  daemon, preview, and rootless-process smoke.
- References:
  [Assignment runtime manifest](../../tools/enterprise-sandbox/runtime-image/kubernetes/runtime.yaml)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### Rootless Docker rejects `--cpus` because no cgroup driver is active

- Symptom:
  Runner health succeeds, but every bounded process or terminal start returns
  `docker_start_failed`; a controlled terminal diagnostic reports that
  `NanoCPUs` cannot be set because the CPU scheduler/cgroup is unavailable.
- Quick checks:
  Inspect `docker info` for cgroup v2 and a `systemd` cgroup driver. Verify the
  daemon belongs to `user@<uid>.service`, not a system unit with `User=`.
- Root cause:
  Docker supports rootless cgroup limits only with cgroup v2 and a systemd user
  manager. A system-level unit that merely switches `User=` can launch the
  daemon, but it is an unsupported topology and does not provide the controller
  delegation Docker needs for `--cpus`, `--memory`, and `--pids-limit`.
- Fix:
  Enable linger for the sandbox account, install Docker as a systemd user unit,
  and delegate exactly `cpu cpuset io memory pids` from `user@.service`. Keep the
  per-container limit flags; do not remove them to make a smoke pass.
- Validation:
  Start a bounded runner process and terminal with all three limit classes,
  then inspect the resulting cgroup placement before accepting a production
  image.
- References:
  [Docker rootless resource limits](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### Assignment New API smoke returns 503, 403, or 400 before the first delta

- Symptom:
  The VM LLM proxy and private token exchange are healthy, but a live protocol
  request fails before any SSE delta. New API can return `503` when no channel
  matches the token routing group, `403` when the native issuer user has no
  quota even though the issued token does, or `400` when an upstream Responses
  channel rejects a request shorthand or unsupported optional parameter.
- Quick checks:
  Use the bounded request ID from the proxy failure to find the New API relay
  row. Inspect only active channel names/model lists/routing groups and the
  issued token's status/group/model-limit/quota metadata; never select or print
  channel keys or token keys. Check the non-loginable issuer user's remaining
  quota separately from the short token's quota.
- Root cause:
  New API channel selection, native user quota, token quota, model limits, and
  the upstream provider's accepted request shape are independent gates. Passing
  assignment-token exchange does not prove any later gate. Some Responses
  providers require a structured `input_text` message list and reject optional
  fields that the wider Responses schema permits.
- Fix:
  Bind the operator policy to one already approved routing group while keeping
  the token's exact model limit. Provision a finite non-loginable issuer
  ceiling without replay-based refill, and use the provider-tested structured
  request shape. Do not widen the model list, enable cross-group retry, grant
  unlimited quota, or expose the raw relay response merely to make a smoke pass.
- Validation:
  Require real Responses streaming/function-call/client-cancel, Messages
  streaming/tool-use, and local denied-model checks through the VM. Retain only
  bounded request IDs and event counts, then revoke the tokens and deactivate
  the disposable policy.
- References:
  [New API token exchange](../../tools/enterprise-sandbox/new-api-token-exchange/README.md)
  [Assignment runtime live smoke](../../tools/enterprise-sandbox/runtime-image/README.md)

### Removing Secret data leaves a credential copy in the apply annotation

- Symptom:
  A JSON patch removes workload identity keys from `Secret.data`, but a metadata
  inspection still finds the previous base64 values under
  `kubectl.kubernetes.io/last-applied-configuration`.
- Quick checks:
  Inspect only the current data key names and whether the annotation key exists;
  do not print the Secret or annotation value. This commonly follows a prior
  `kubectl apply` of a generated Secret followed by a narrow data-key removal.
- Root cause:
  The apply annotation is an independent serialized copy of the previously
  applied object. Removing live data fields does not rewrite that metadata.
- Fix:
  After the compare-before-remove identity patch, apply an idempotent merge
  patch that sets the exact apply annotation to `null`. Do this for every source
  and destination Secret carrying the disposable identity; do not replace the
  whole annotations map or skip the ownership preflight.
- Validation:
  Require zero projected identity key names and an absent apply annotation in
  every destination, while confirming unrelated Secret keys and retained RWO
  volumes still exist.
- References:
  [Contract-test identity projection](../../tools/enterprise-sandbox/runtime-image/kubernetes/project-contract-test-new-api-identity.sh)

### SSH-scoped `kubectl port-forward` leaves the remote loopback port occupied

- Symptom:
  A subsequent assignment smoke reports that its local proxy never becomes
  ready, while the remote host reports `bind: address already in use` for the
  previous port-forward. The orphaned `kubectl` process has parent PID 1 after
  the SSH client exits.
- Quick checks:
  Identify the unique launcher Pod through the domain-owned assignment and
  component labels, then list only exact `kubectl port-forward` command lines
  for that Pod and VM-only port. Do not solve this by publishing the LLM proxy
  through a Service or Ingress.
- Root cause:
  Terminating the local SSH process does not reliably terminate the remote
  `kubectl` child when the remote shell/session disconnects.
- Fix:
  Choose a per-run remote loopback port, keep the workstation port local-only,
  and on every exit kill only the anchored, exact kubectl command containing the
  validated launcher Pod and selected port. Continue using a unique stable-label
  Pod query and reject empty, multiple, or malformed results.
- Validation:
  Run the live smoke twice and require no matching remote port-forward process
  after either run. Confirm port 8085 remains absent from Gateway/public ingress
  and that its Assignment Service path is allowed only by the exact self-VM
  NetworkPolicy.
- References:
  [Assignment runtime live-smoke wrapper](../../tools/enterprise-sandbox/runtime-image/kubernetes/run-live-new-api-smoke.sh)

### Codex in a rootless Agent container repeatedly reconnects to the VM LLM proxy

- Symptom:
  The VM LLM proxy and direct New API contract smoke pass, but an Agent turn
  emits `Codex connection interrupted. Reconnecting...` five times and no new
  assignment-token exchange row appears.
- Quick checks:
  Compare the runner's child provider URL with the network namespace that owns
  the Codex process. If the runner passes `127.0.0.1:8085`, that address points
  at the child container, not the Assignment VM.
- Root cause:
  Loopback addresses are namespace-local. A host service URL that works for
  `runnerd` is not automatically valid inside a rootless child container, and
  enabling broad host-loopback access would expose unrelated VM services.
- Fix:
  Route the child through the assignment-scoped Kubernetes Service and resolve
  it before process launch. Keep port `8085` behind a NetworkPolicy whose source,
  destination, and policy selector are all the same exact Assignment VM labels;
  do not add the port to Gateway ingress or enable RootlessKit host loopback.
- Validation:
  Require the direct New API protocol smoke and the full Remote-client smoke.
  The latter must complete a real Codex app-server turn from the rootless Agent
  container while terminal Docker, PTY, file, Git, Preview, REST, and WSS checks
  remain green.
- References:
  [Assignment runtime manifest](../../tools/enterprise-sandbox/runtime-image/kubernetes/runtime.yaml)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### Remote AgentGUI reports unavailable sessions in a fixed Assignment

- Symptom:
  The Remote workspace opens, but the AgentGUI session rail reports that
  sessions are unavailable. The daemon request for
  `agent-session-sections` returns `400` with
  `invalid agent session request: user project reader is unavailable`.
- Quick checks:
  Inspect the Gateway deployment's effective `TUTTID_URL` before changing a
  reference daemon. If it resolves to an Assignment runtime Service, compare
  that VM's daemon health and session-section response with any standalone
  `tuttid-full` reference deployment; a healthy reference Pod does not prove
  which backend serves the desktop.
- Root cause:
  Fixed-assignment Remote composition intentionally omits the Local-only user
  project reader. Treating that optional reader as required makes project
  discovery fail the entire native AgentGUI section projection, including
  assignment conversations that do not depend on Local projects.
- Fix:
  Project zero user-project sections when the reader is absent while retaining
  pinned and conversation sections. When the Gateway targets a KubeVirt
  Assignment runtime, rebuild the reviewed runtime artifact, update its
  checksum identity, and recreate the VMI so the guest loads the new daemon;
  restarting a standalone reference daemon alone cannot update that route.
- Validation:
  Require the Gateway-routed session-section request to return `200` with the
  expected assignment conversation sections, then complete and remove a
  disposable real Agent turn through the same Gateway and VM runtime.
- References:
  [Enterprise Sandbox architecture](../architecture/enterprise-sandbox.md)
  [Assignment runtime README](../../tools/enterprise-sandbox/runtime-image/README.md)

### Remote Harness selection starts the wrong Agent or asks for local login

- Symptom:
  A newly enabled Harness appears in AgentGUI, but its process logs look like
  Codex, or Claude Code reports `Authentication required` even though the
  assignment LLM gateway is healthy.
- Quick checks:
  Inspect the runtime image through the Docker Engine used by `runnerd`, not
  only through the Kubernetes-node Docker context. Confirm its entrypoint is
  the Harness dispatcher. For Claude Code, confirm the child receives
  `ANTHROPIC_BASE_URL` and a process-scoped `ANTHROPIC_AUTH_TOKEN` without
  printing either value. Compare the model in ACP `session/new` with the model
  in the brokered Anthropic Messages request; matching AgentGUI state alone is
  not proof that Claude Code used the assignment-selected model.
- Root cause:
  The reference runner launches child containers through the assignment's
  nested Docker Engine. Rebuilding only the node-side image leaves the nested
  engine on an older Codex-only image. Separately, an OpenAI-compatible token
  environment does not satisfy Claude Code's Anthropic transport contract.
  Claude Code can also accept a custom model in ACP metadata but silently fall
  back to its built-in Sonnet model when its Sonnet/Opus/Haiku aliases are not
  mapped to the assignment-selected New API model.
- Fix:
  Load the signed runtime image into the exact nested engine after every image
  rebuild. Derive the Anthropic base URL from the process broker route and
  inject the short-lived broker token as `ANTHROPIC_AUTH_TOKEN`; never copy a
  user's Claude credential into the assignment. Send the selected model in
  `claudeCode.options.model` and the compatibility `extraArgs.model`, and map
  `ANTHROPIC_MODEL` plus all three `ANTHROPIC_DEFAULT_*_MODEL` aliases to that
  same model in the per-session Claude options environment. Keep the Messages
  proxy validator aligned with real Claude Code request fields and bounded
  JSON Schema keys such as `$schema`; do not weaken assignment model checks.
- Validation:
  Run ACP `initialize` inside the nested engine and require the selected
  Harness identity in `agentInfo`. Then complete a real turn through Gateway
  and verify the runner log records the same provider and model without a
  login prompt or fallback model request.

### Pi starts in Remote mode but never produces an assistant reply

- Symptom:
  Pi is shown as available, but a turn either exits after `Unknown modeId:
auto`, retries without reaching New API, or receives `400`/`403` before the
  first response delta.
- Quick checks:
  Inspect the runtime image in the nested Docker Engine and require both
  `pi-acp` and `pi`; the ACP package does not contain the Pi CLI it launches.
  Confirm ACP `session/new` advertises the selected model as
  `tutti-sandbox/<model>`, and inspect only the New API request id/status and
  quota metadata. Do not print assignment tokens or request content.
- Root cause:
  Pi exposes ACP `session/set_mode` as a thinking-level channel, so forwarding
  Tutti's permission tier `auto` is invalid. Pi also namespaces custom models
  by provider and otherwise resolves an unqualified model to its built-in
  OpenAI provider. Finally, Pi sends `max_output_tokens` from model metadata;
  the reference token pre-authorizes that entire budget while New API's current
  Responses compatibility channel rejects the optional field upstream.
- Fix:
  Install and pin the Pi CLI beside `pi-acp`; do not send permission tiers via
  Pi's `session/set_mode`; map assignment model ids to the `tutti-sandbox`
  provider; cap the reference Pi request at 4096 output tokens. Validate the
  bounded field in the LLM proxy, then omit it only at the known New API
  Responses compatibility hop. Keep the short assignment token as the
  authoritative server-side model/quota boundary.
- Validation:
  Ask a normal-language question through the public Gateway and require a real
  non-fixture assistant answer. Verify the runner selected
  `tutti-sandbox/<model>`, New API returned a successful Responses stream, and
  the answer is not `TUTTI_AGENT_RUNTIME_OK`.

### Codex completes Remote turns but warns that assignment model metadata is missing

- Symptom:
  A Codex turn completes through the assignment LLM proxy, but AgentGUI shows
  `Model metadata for ... not found` and warns that fallback metadata can
  degrade performance.
- Quick checks:
  Inspect the Codex app-server process arguments inside the runner-owned child
  container. Confirm `model_catalog_json` names an absolute file baked into the
  Agent Runtime image, then use `codex debug models` with that path and require
  every assignment-allowed model slug. Rebuilding only `runnerd` does not add
  the file to the nested Docker Engine's runtime image.
- Root cause:
  The Tutti model picker and LLM proxy allowlist do not populate Codex's own
  model metadata manager. Unknown slugs still route successfully, but Codex
  deliberately emits a fallback-metadata warning for every such turn.
- Fix:
  During the Agent Runtime image build, read the catalog bundled with the
  pinned Codex version and generate a static assignment catalog from it. Keep
  the bundled base instructions and native metadata for known slugs, clone a
  compatible bundled entry for assignment aliases, and override only bounded
  policy data such as slug, display name, context window, input modalities,
  and disabled search/service tiers. Pass the baked catalog path on every
  Codex app-server launch. Do not hide the warning in AgentGUI or copy LLM
  credentials into the catalog.
- Validation:
  Run real, fresh Codex sessions for at least one custom alias and one
  non-OpenAI model. Require the expected assistant completion and absence of
  the fallback-metadata warning in persisted session messages. Historical
  warning messages in older sessions are intentionally unchanged.
