# Telemetry Extension

This extension collects usage data for the Kimchi CLI and sends it via OTLP (OpenTelemetry Protocol).
All data is **best-effort** — failures are silently swallowed and never block the CLI.

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────┐
│ Extension hooks │────▶│ SessionContext   │────▶│ OTLP Logs   │
│ (pi-coding-agent)│     │ + CumulativeState│     │ + Metrics   │
└─────────────────┘     └──────────────────┘     └─────────────┘
         │
         └── pre-session.ts  (CLI-level events, no session yet)
```

| Component | Purpose |
|-----------|---------|
| `index.ts` | Extension entry — binds pi-coding-agent hooks to handlers |
| `session-context.ts` | Per-session state, batching, flush timers, drain |
| `pre-session.ts` | Events that fire before the agent session exists |
| `accumulator.ts` | Cumulative counters flushed as OTLP Sum metrics |
| `transport.ts` | HTTP senders for OTLP Logs and OTLP Metrics |
| `helpers.ts` | Language inference, line counting, attr builders |
| `handlers/` | Event-specific logic (messages, tools, session) |
| `perf/` | Per-process performance lane (`perf.window`), see [Performance Events](#performance-events-perf) |

## Common Attributes

Every in-session payload includes:

| Attribute | Value |
|-----------|-------|
| `session.id` | The emitting session's own pi session id — the same id the user sees via pi's built-in `/session` overlay and in the JSONL filename. Subagents (in-process or subprocess) carry their own; see [Subagent identification](#subagent-identification) |
| `session.parent_id` | Spawning (parent) session's pi session id — present only on events emitted from inside a subagent run |
| `client` | `"pi"` |
| `source` | Where the event originated: `"cli"` (interactive TUI) or `"acp"` (JSON-RPC over stdio, driven by an ACP client) |
| `session_location` | Where this kimchi runs: `"remote"` in a cloud workspace, `"local"` anywhere else (`isInSandboxCluster()`). It does not depend on how the user got there: `/remote-workspaces`, `/terminal`, Studio and remote agent runs are all `remote`; combine it with `source` to split them. Older kimchi versions do not send it, so a missing value means unknown. Also on metrics; not on pre-session or `perf.*` events |
| `acp_client_name` | ACP client consuming the harness (e.g. `"kimchi-studio"`, `"kimchi-vscode"`, `"zed"`, `"acp-orchestrator"`), from the ACP `initialize` handshake; present once a client has initialized, regardless of `source` |
| `acp_client_version` | ACP client version from the same handshake; present whenever `acp_client_name` is |
| `mode` | `"coding"` or `"ferment"` |

Pre-session events (`app_started`, `harness_launched`, …) still use the **device ID** as `session.id` — no session exists yet.

### ID scheme

Four distinct ids flow through telemetry — do not conflate them:

| Id | Role |
|----|------|
| **pi session id** (UUIDv7) | Canonical id of a pi session. Emitted as `session.id` on every log record and metric, and sent as the `X-Session-Id` provider header. Each session — main agent or subagent — has its own. |
| **device id** | A UUID generated locally and persisted in `~/.config/kimchi/config.json` (`src/posthog-device.ts`); serves as PostHog's `distinct_id`. Stands in as `session.id` for pre-session events, when no session exists yet. |
| **account uuid** | Identifies the account (`user.account_uuid`; empty when unknown in-session, omitted entirely on pre-session events while unresolved); orthogonal to sessions. |
| **process telemetryId** | Internal only — survives solely as the accumulator key for cumulative state (ReplacingMergeTree monotonic-flush grouping). Not the emitted session id. |

### Subagent identification

`session.parent_id` is the marker for events raised inside a subagent run. It
is emitted only when the process is inside an Agent-subagent execution
(`isAgentWorker()` — the Agent-worker async context, or `KIMCHI_SUBAGENT=1`)
*and* the runner has recorded the spawning session (`KIMCHI_PARENT_SESSION_ID`,
set for the whole subagent run by `withParentSessionEnv` in
`extensions/agents/manager/agent-runner.ts`). Its value is the **parent**
session's pi session id; the emitting session's own id is `pi_session_id`.

| Attribute | Main agent event | Subagent event (in-process or subprocess) |
|-----------|------------------|-------------------------------------------|
| `session.id` | the session's own pi session id `P` | the subagent's own pi session id `S` |
| `pi_session_id` | `P` | `S` |
| `session.parent_id` | *(absent)* | `P` |

Every event's `session.id` is the emitting session's own pi session id — the
same id the user sees via pi's built-in `/session` overlay and in the JSONL filename. Parent linkage
is carried exclusively by `session.parent_id` (and `X-Parent-Session-Id` on
provider requests); combine the two to reconstruct the spawn tree. The
former rule that detected in-process subagents by `session.id` equalling the
parent's telemetryId no longer applies — in-process and separate-process
subagents are indistinguishable in telemetry, which is fine: the tree is
reconstructible from `session.parent_id` alone.

One caveat: **remote sandbox agents** never receive the env var, so their events
carry no `session.parent_id` — they cannot be linked to their spawner (the
parent's own `remote_execution.*` events are the only trace of the run).

`subagent.spawned` (raised by the *parent*) additionally declares the
subagent's `agent_type` and `reason`, so spawning events can be paired with
the subagent's own events via `session.parent_id`.

Provider requests issued inside a subagent run also carry an
`X-Parent-Session-Id` header (same value and gating as `session.parent_id`) so
the proxy can record the parent session on `chat_completions` rows, mirroring
how it already records `X-Session-Id` / `X-Turn-Index`. When Auto routing is
active, its `/v1/route` request receives the same telemetry correlation headers
as the concrete model request; unrelated provider headers are not forwarded.

Provider requests made by an ACP-driven process additionally carry
`X-Acp-Client-Name` (the ACP client from the `initialize` handshake, same
source as the `acp_client_name` log/metric attribute) so the proxy can
attribute `chat_completions` rows to the consuming client — the client split
needs this header, not just the metric stamping, because recorded
`chat_completions` rows are produced by the proxy itself.

## Pre-Session Events

Fired from `pre-session.ts` via `sendPreSessionEvent()`. Sent to the **logs endpoint**.

| Event | When | Attributes |
|-------|------|------------|
| `app_started` | CLI binary starts | `subcommand` |
| `harness_launched` | Agent harness launched | `version`, `config.memory_enabled` *(whether `extensions.memory` is enabled at launch; available from consented launches only)* |
| `setup_aborted` | Setup wizard cancelled | `step` |
| `tool_configured` | Tool enabled in setup wizard | `tool_name` |
| `setup_completed` | Setup wizard finished | `tools_count`, `scope` |

All pre-session events also carry base resource attributes: `telemetry.cli_version`, `telemetry.os`, `telemetry.arch`, and optionally `user.account_uuid` / `userEmail`. `telemetry.cli_version` reports the detected version (`getDetectedVersion()` in `src/utils.ts`): a run from a kimchi source checkout reports `dev` even when the package dir points at an installed release.

## In-Session Log Events

Fired from `session-context.ts` via `ctx.emit()`. Batched (max 20) and flushed every 5s. Also sent to the **logs endpoint**.

| Event | When | Attributes |
|-------|------|------------|
| `session.start` | Session begins | `model`, `tui_startup_mode` *(`fullscreen` / `regular`; omitted outside the interactive TUI)* |
| `session.end` | Session ends | `model`, `duration_ms`, `ended_by`, `source`, `mode` |
| `user_message` | User sends a message | `model`, `message_length`, `turn_index` *(the 1-based session turn this prompt's run starts in)* |
| `api_request` | Assistant response completes | `model`, `provider`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `cost_usd`, `duration_ms`, `request.trace_id`, `request.span_id` *(trace of the request that produced it — present when a provider request has been issued)* |
| `permission_classifier_call.completed` | One standalone classifier invocation finishes (including a cached-breaker failure) | `tool_use_id`, `tool_name`, `permission_mode`, `invocation_kind` (`primary` / `second_check`), `duration_ms`, `success`, `outcome` (`success` / `failed` / `aborted` / `breaker_cached_failure` / `exception`), `from_breaker`, `schema_version`; `verdict` and `classifier_model` only for success; optional bounded `failure_code`. Count records for LLM rate, not distinct tool ids |
| `tool_result` | Any tool finishes | `tool_name`, `model`, `success`, `duration_ms`, `nested`¹ |
| `file_read` | `read` tool succeeds | `model`, `language`, `file_hash`, `duration_ms`, `nested`¹ |
| `file_written` | `write` tool succeeds | `model`, `language`, `file_hash`, `lines_added`, `duration_ms`, `nested`¹ |
| `file_edited` | `edit` / `multiedit` / `patch` succeed | `model`, `language`, `file_hash`, `lines_added`, `lines_deleted`, `duration_ms`, `nested`¹ |
| `command_executed` | `bash` tool runs | `model`, `command_type`, `exit_code`, `duration_ms`, `nested`¹ |
| `document_operation.completed` | A recognized PDF/DOCX/XLSX/PPTX CLI execution finishes | `document_type`, `operation`, `outcome` (`success` / `nonzero_exit` / `timeout` / `terminated` / `aborted` / `execution_error`), `duration_ms`, optional `error_code`, `turn_index`, `tool_use_id` |
| `tool_outcome` | A gated/blocked/declined or recognized model-mistake result (routed out of the `error` funnel) | `model`, `outcome_kind` (`blocked` / `declined` / `model_mistake`), `message` (canonical, low-cardinality), `tool_name`, `tool_use_id`, `nested`¹, plus bounded family attrs (e.g. `exit_code`, `failure_code`, `file_hash`) |
| `error` | Agent, tool, or transport error | `model`, `error_type` (`agent_error` / `tool_failure` / `transport_error`), `error_message` *(recognized families carry a canonical message; unrecognized are truncated to 300 chars)*, `request.trace_id` / `request.span_id` *(when a provider request context exists)*, `nested`¹. **Not** emitted for subagent bash timeouts killed by the budget clamp — that is expected containment, reported as `subagent.bash_clamped` |
| `codemode.completed` | A `codemode` script finishes (success and failure alike) — one aggregate record per call. Calls rejected before the script runs (blocked / declined / model mistake) or aborted before execution emit no record; rejections appear as `tool_outcome` | `model`, `success`, `duration_ms`, `nested_call_count`, `nested_error_count`, `nested_cancelled_count`, `nested_tools` *(sorted unique normalized names, comma-joined: built-in tools and known `models.*` methods keep their ids, everything else — e.g. MCP tools — maps to `other`)*, `nested_models_cost_usd` *(sum of finite positive costs of nested `models.classify` / `models.generateImages` calls, 6 dp)*, `output_truncated` *(Pi's truncation warning in the first output text block; saved-spill warnings are cross-checked against `details.fullOutputPath`)* |
| `agent.interrupted` | User aborts the agent mid-turn (Esc) | `phase` (`llm` for a cancelled provider stream, `tool` for a cancelled tool execution), `tool_name` *(present only when `phase` is `tool` — the errored, i.e. killed, tool's result)*, `is_subagent` (`true` when the aborted run belonged to an Agents subagent — deduplicate an Esc that cascades to parent and subagent runs via this flag and `session.parent_id`), `turn_index`, `ms_into_turn` *(wall-clock ms from the user prompt's `before_agent_start` until the abort)*, `model` — the user-facing selection: `auto` when the Auto router is active, otherwise the concrete model id; `routed_model` *(present only under Auto routing)* — the router's concrete pick |
| `claude_code.tool_decision` | Every gated permission decision, prompted or automatic | `tool_name`, `tool_use_id`, `decision` (`accept` / `reject`), `decision_source` (`config` / `hook` / `user_permanent` / `user_temporary` / `user_abort` / `user_reject`), `source_detail`, `permission_mode` (`default` / `plan` / `auto` / `yolo`), `classifier_verdict` (`safe` / `requires-confirmation`) on decisions that follow a successful classification — unprompted classifier approvals/blocks and the prompt outcomes a requires-confirmation verdict opened — plus `classifier_risk_score` (`low` / `medium` / `high`) when the classifier supplied a valid score, `nested`¹, optional `classifier_failure_code` *(the prompt decision followed a failed classifier; omitted on successful verdicts and unrelated prompts)*, `model` — the user-facing selection: `auto` when the Auto router is active, otherwise the concrete model id |
| `subagent.spawned` | Sub-agent created | `model`, `agent_type`, `reason` |
| `subagent.bash_clamped` | Subagent bash call had its timeout reduced by the wall-clock budget clamp | `model`, `agent_type`, `reason` (`budget_exhausted` / `budget_tail`), `requested_timeout_s`, `clamped_to_s`, `remaining_ms` |
| `remote_execution.started` | Remote agent successfully spawned | `origin` |
| `remote_execution.completed` | Remote agent finished successfully | `origin`, `duration_ms`, `tool_calls`, `turns`, `input_tokens`, `output_tokens` |
| `remote_execution.failed` | Remote agent errored / was stopped | `origin`, `duration_ms`, `tool_calls`, `turns`, `input_tokens`, `output_tokens` |
| `remote_execution.sync.started` | User chose "Pull the changes to my machine and finish"; rsync begins | `origin` |
| `remote_execution.sync.completed` | Sync rsync succeeded | `origin` |
| `remote_execution.sync.failed` | Sync failed (missing session metadata, no API key, or rsync error) | `origin` |
| `remote_execution.viewed` | User chose "Review the remote agent's results in the local session" in the post-completion dropdown | `origin` |
| `remote_execution.custom_action` | User chose "Describe what to do next" and confirmed a non-empty action | `origin` |
| `ferment_v3.started` | `/ferment`, Plan review, or onboarding starts a V3 run | `run_id`, `trigger` (`command` / `plan_review` / `onboarding`), `switched_to_auto`, `replaced_previous` |
| `ferment_v3.pr_opened` | The open PR at the checkout head is verified as this run's PR | `run_id`, `provider` (`github` / `gitlab`), `reused_existing`, `pr_url` (the provider's own PR URL; present only when the user's PR-reporting choice allows it) |
| `ferment_v3.pr_watch_started` | V3 applies its exact-URL PR Watch grant | `run_id`, `ok` |
| `ferment_v3.ended` | A V3 run verifies its PR, stops, is replaced, or ends with its session | `run_id`, `outcome` (`pr_opened` / `stopped` / `replaced` / `session_ended`), `duration_ms` |

> **Privacy:** `remote_execution.*` events carry only the `origin` enum
> (`"plan"` / `"plan-mode"`) plus numeric aggregates
> (durations, counts, token totals). Plan text, prompts, results,
> and file paths are never emitted.

> **Privacy:** `ferment_v3.*` events carry IDs, enums, booleans and durations only. The one exception is `pr_url` on `ferment_v3.pr_opened`, which names the provider host (for self-hosted GitHub Enterprise or GitLab, the company's server name), the repository owner and the repository name. It follows the user's PR-reporting choice rather than telemetry consent alone: it is sent only when that choice is on, or follows telemetry while telemetry is enabled, and is omitted when the choice cannot be read.

> **Document CLI privacy:** `document_operation.completed` recognizes the canonical `kimchi doc-cli` route and the documented single-command Node fallback. `document_type` identifies the CLI family, not a sniffed file extension. Commands, paths, document contents, result text, and raw errors are never exported on this event. `error_code` is present only for nonzero exits and contains a known `DocumentErrorCode` or `unclassified`. Join `tool_use_id` to `command_executed` for exit codes, configured timeouts, nested attribution, and request traces; blocked or declined calls remain in `tool_outcome`.

> **¹ Nested-call attribution:** `nested: true` + `parent_tool_use_id` mark records for
> calls issued by another tool — a codemode script (upstream carries the parent call id on
> the `tool_execution_*` extension events and on `tool_call` permission events). Direct
> (model-issued) calls carry neither attribute. Usage and duration still count under the
> nested tool's own name — the marker is additive attribution, not a re-bucketing.

> **Codemode privacy:** `codemode.completed` carries counts, enums, and cost totals only —
> never script text, nested-call args, error text, or file paths. The upstream
> `details.calls` entries are untrusted runtime data and are validated before use;
> registered extension/MCP tool names are not assumed safe and normalize to `other`.
> A failed script is classified by its `Script failed` header, before any content-based family,
> so its output never reaches `error_message`: the error record carries `Codemode script error`
> or `Codemode script timeout`, and an aborted script emits no error (like any aborted tool).
> Pre-execution source-validation failures use the canonical model-mistake message
> `Codemode source validation failed`, dropping script-authored JSON excerpts and option keys.
> For `output_truncated`, saved-spill warnings must match the current result's
> `details.fullOutputPath`. If pi cannot write the spill file, it exposes no structured
> truncation field, so failed-spill detection remains text-based and can over-report when
> a script replays an earlier failed-spill warning.
| `loop_guard.warn` | Loop-guard issues a steer | `model`, `detector`, `count`, `is_subagent` |
| `loop_guard.subagent_abort` | Subagent terminated after a loop-guard steer | `model`, `detector`, `count`, `is_subagent` |

> **Privacy:** Loop-guard events carry only structured fields — `detector` (which loop detector fired), `count` (per-session warn count), and `is_subagent`. Raw tool args, command text, and the human-readable reason string are intentionally **not** emitted, to avoid leaking user data or secrets.

## Memory Events

Persistent-memory analytics use the shared `memory:telemetry` bus for live sessions and `sendPreSessionEvent()` for detached capture workers. `handlers/memory.ts` validates the discriminated payloads and copies only allowlisted fields. Live records carry `turn_index` (`0` before the first LLM turn). Delivery is best-effort and never changes memory behavior.

| Record | Emission | Attributes beyond the common set |
|-------|----------|----------------------------------|
| `memory.session_state` | Once on initial active-state evaluation and each toggle | `active`, `authored_enabled`, `reason` (`initial` / `toggle`) |
| `memory.capture.schedule` | At an actual job scheduling decision, not harmless polling | `outcome` (`enqueued` / `coalesced` / `deferred` / `already_captured` / `failed`), `message_count`, `pending_count`, optional `oldest_pending_ms` |
| `memory.capture.spawn` | On the child process's `spawn` or `error` signal | `outcome` (`started` / `failed`) |
| `memory.capture.wave` | After every bounded worker wave, including partial/deferred waves | `outcome` (`completed` / `partial` / `deferred`), `duration_ms`, `job_count`, `stored_count`, `triaged_window_count`, `non_durable_count`, `valuation_discard_count`, `redacted_count`, `oversized_count`, `failed_job_count`, `add_quarantined_count`, `poison_quarantined_count`, `pending_count`, optional `oldest_pending_ms` |
| `memory.capture.failed` | Fatal worker failure after a non-empty wave cannot fully represent it | `failure_class` (`startup` / `watchdog` / `drain` / `unknown`), `duration_ms` |
| `memory.recall.completed` | Exactly once per digest/progressive evaluation | `kind` (`digest_init` / `digest_progressive`), `trigger` (`before_agent_start` / `user_turn` / `step_budget` / `state_revisit`), `outcome` (`delivered` / `no_hits` / `covered` / `gate_skip` / `no_searcher` / `failed` / `cancelled` / `timed_out` / `dropped_stale`), `delivery` (`attached` / `steered` / `none`), `gate_status` (`not_run` / `passed` / `skipped` / `degraded`), `duration_ms`, `search_count`, `considered_count`, `selected_count`, `delivered_count`, `below_threshold_count`, `selector_skipped_count`, `over_cap_count`, `over_budget_count`, `estimated_tokens` |
| `memory.tool.completed` | Once per explicit `memory_search` or `save_memory` call | `tool`, `outcome` (search: `hits` / `no_hits` / `disabled` / `failed`; save: `saved` / `duplicate` / `too_short` / `too_long` / `disabled` / `failed`), `duration_ms`, `retrieved_count`, `returned_count` |

Digest delivery is reported only after its first actual attachment; cached prefix reuse emits no additional delivery. `selected_count` is never treated as `delivered_count`. Store/search failure is `failed`, not `no_hits`. Empty stores, coverage skips, timeouts, and stale generations remain distinct outcomes. `memory.capture.wave` and `memory.capture.failed` use pre-session identity: `session.id` is the **device ID**, never an originating pi session, and their custom properties have the standard `event.` prefix.

> **Privacy:** payloads contain only the enums, booleans, durations, and counts above. Fact/query/prompt text, fact IDs, project names, local paths, PID, job names, tool arguments/results, raw errors, and model-authored text are not exported. The allowlist also rejects extra payload fields and cross-tool outcome vocabularies.

### Memory destinations

- **ClickHouse / Grafana:** ai-optimizer stores complete typed records in `memory_events`, a monthly-partitioned `ReplicatedReplacingMergeTree` family with deterministic event IDs / `cityHash64(id)` sharding, pinned-hot storage, and a 90-day move-to-cold TTL. Event-variant numeric/boolean columns are nullable so absent is not confused with zero. Live identity goes to `session_id`; worker identity goes to `device_id`. Use `FINAL` or deduplicate by `id` to avoid pre-merge duplicate counts.
- **PostHog / product monitoring:** `posthog_mapping.go` forwards reduced summaries only. `harness_launched` adds `config_memory_enabled`; `memory_session_state` includes the full state; `memory_capture_schedule` has outcome/message count; `memory_capture_wave` has outcome/job/stored counts; `memory_capture_failed` has failure class; `memory_recall_completed` has kind/trigger/outcome/delivered count; `memory_tool_completed` has tool/outcome/returned count. `memory.capture.spawn` is not forwarded. Queue ages/depth, spawn details, latency/filter/gate diagnostics, and candidate/discard/quarantine counts stay out of PostHog. Worker summaries use `device_id`, not `session_id`.
- **Model spend:** existing gateway tags (`memory:extraction`, `memory:decision`, `memory:embedding`) and the local memory usage ledger remain authoritative; no second token/cost series is emitted.

Stored facts and delivered search results are utility proxies, not proof of memory answer quality. Grafana dashboard JSON/provisioning is a human/ops follow-up once samples exist. Deploy ai-optimizer's migration and receiver before emitting clients.

Representative Grafana queries:

```sql
SELECT sum(stored_count) / nullIf(sum(job_count), 0) AS capture_yield
FROM memory_events FINAL
WHERE event_name = 'memory.capture.wave'
  AND organization_id = {organization_id:UUID}
  AND created_at >= {from:DateTime} AND created_at < {to:DateTime};

SELECT kind, trigger, outcome, sum(delivered_count) AS delivered
FROM memory_events FINAL
WHERE event_name = 'memory.recall.completed'
  AND organization_id = {organization_id:UUID}
  AND created_at >= {from:DateTime} AND created_at < {to:DateTime}
GROUP BY kind, trigger, outcome
ORDER BY kind, trigger, outcome;

SELECT tool, outcome, count() AS calls, sum(returned_count) AS returned
FROM memory_events FINAL
WHERE event_name = 'memory.tool.completed'
  AND organization_id = {organization_id:UUID}
  AND created_at >= {from:DateTime} AND created_at < {to:DateTime}
GROUP BY tool, outcome
ORDER BY tool, outcome;
```

## Side Chat Events

The side-chat extension publishes lifecycle facts on the `side-chat:*` pi.events channels (`side-chat-events.ts`); this handler (`handlers/side-chat.ts`) translates them into the `side_chat.*` OTLP records. PostHog-only usage analytics (acceptance signals for the `/btw` side chat) — no ClickHouse sink.

| Event | Meaning | Attributes |
|---|---|---|
| `side_chat.started` | A side chat opens with `/btw` | `quoted_selection` *(opened with a quoted transcript selection)*, `turn_index`, `model` |
| `side_chat.message_sent` | User sends a question into the side chat | `quoted_selection` *(message carries a quoted selection)*, `message_index` *(1-based count of user messages in this side chat, the one being reported included — continues across a `/btw history` reopen)*, `turn_index`, `model` |
| `side_chat.history_reopened` | `/btw history` (or the ≡ panel list) reopens a past side chat | `message_count_user`, `message_count_assistant` *(of the reopened thread)*, `turn_index`, `model` |
| `side_chat.wrapped` | `/wrap` steering prompt is enqueued to the main agent | `message_count_user`, `message_count_assistant` *(of the wrapped thread)*, `turn_index`, `model` |

> **Privacy / semantics:** side-chat events carry only booleans and counts — prompts, quoted text, side-chat titles, and file paths are never emitted. `message_index` counts only the side chat's own user messages (the first question is 1); the thread counts on `history_reopened` / `wrapped` cover the side thread alone, never the inherited main-session context. `wrapped` fires when the reviewed `/wrap` draft is enqueued to the main agent — the draft text itself is not exported. Join to chat_completions/routing via `(session.id, turn_index)`.

## Remote Workspace Events

`/remote-workspaces` publishes usage facts on the `remote-workspace:*` pi.events channels (`remote-workspace/telemetry-events.ts`). `handlers/remote-workspace.ts` translates them into `remote_workspace.*` records. They are PostHog-only usage analytics, and they always come from the local kimchi.

| Event | When | Attributes |
|---|---|---|
| `remote_workspace.opened` | Once per `/remote-workspaces` run, when the list is ready or could not load | `success`, `workspace_count` *(on success; `0` goes straight to the create wizard)*, `reason` |
| `remote_workspace.create_started` | The create wizard opens | `first_workspace` |
| `remote_workspace.create_ended` | The create wizard ends | `result` (`created` / `cancelled` / `template_console`), `last_step` (`name` / `template` / `git` / `credentials` / `create`), `failed_attempts`, `ready` *(created only: it came up while the user waited)*, `reason`, `workspace_id` *(created only)* |
| `remote_workspace.connect` | Just before ssh takes the terminal, or when that fails | `kind` (`new` / `resume` / `saved_chat` / `reattach` / `shell`), `after_create` *(picked right after creating the workspace)*, `success`, `reason`, `workspace_id` |

`reason` is one of `quota`, `auth`, `not_ready`, `ssh`, `gone`, `aborted`, `other`.

- `last_step` is the tab the user was on at the end, not the furthest one: `←` on the first tab goes to Create.
- A failure of ssh after it took the terminal still counts as a successful connect.
- A `create_started` without a `create_ended` means that kimchi was closed in the wizard.
- `/terminal` used directly is not counted.

> **Privacy:** only booleans, counts, fixed values and the workspace UUID. Workspace, session, template and repo names, paths and error text are never sent.

## Skills Events

The skills manager publishes skill facts on the `skills:telemetry` pi.events channel (`skills-manager/telemetry-events.ts`); this handler (`handlers/skills.ts`) translates them into the records below. PostHog-only usage analytics (how many skills sessions have, where from, and how they get loaded): no ClickHouse sink.

| Event | Meaning | Attributes |
|---|---|---|
| `skills.session_state` | Once per session start, at its first agent run (main TUI, resumed and ACP sessions; not in-process subagents, which run without the skills manager) | `skills.discovered_count` *(skills pi loaded for the session, all sources)*, `skills.count_bundled`, `skills.count_harness`, `skills.count_external` *(per source, summing to the total)*, `skills.catalog_chars` *(characters of the `## Skills` catalog section in the system prompt; 0 when it has none)*, `skills.issue_total` *(skill load issues pi reported for the session, all kinds; absent when the first run did not start from a prompt)*, `turn_index` |
| `skill.issue` | With the session state, once per issue kind the session has (none for a session without issues) | `skill.issue_kind` *(see below)*, `skill.issue_count` *(issues of that kind, at least 1)*, `turn_index` |
| `skill.loaded` | A skill's instructions enter the context, or fail to | `skill.trigger` (`model`: a `skill_view` or Claude Code `Skill` tool call; `autoload`: a prompt trigger; `user`: `/skill:<name>` or the ACP equivalent), `skill.source` *(absent on every failed load)*, `skill.name` *(only for allowlisted bundled skills, see below)*, `skill.success`, `turn_index` |

Sources: `bundled` (the file is under the bundled skills directory shipped with kimchi), `harness` (the file is under kimchi's own skills directory, `~/.config/kimchi/harness/skills`), `external` (anything else). The source is decided from the skill file's path with string checks only, so a large catalog costs no file access at session start.

Issue kinds come from the list pi's skill loader keeps (the one behind the "[N skill issues]" notice), read from the session's resource loader when it is prompted (`skills-manager/skill-issues.ts`). The kind is a value, not part of a property name, so issues can be broken down by kind and a new kind needs no backend change. Counts are of issues, not skills: a skill breaking two name rules counts twice.

| Kind | Skill loaded? |
|---|---|
| `duplicate_name` | Two skills share a name: the first found loads, the other does not. Every same-name pair counts, including deliberate overrides |
| `invalid_name` | Yes: the name breaks pi's rules (length, characters, hyphens) |
| `description_too_long` | Yes: over 1024 characters |
| `missing_description` | No |
| `unreadable` | No: the file could not be read |
| `bad_frontmatter` | No: the YAML frontmatter does not parse |
| `path_missing` | A skill path pi was given does not exist (rare: kimchi skips missing skill folders before pi sees them) |
| `path_not_markdown` | A configured skill path is a file that is not markdown |
| `other` | A message the classifier does not know (a test runs pi's loader so a pi upgrade that changes a message is caught) |

Each path reports its own loads, so one delivery counts once: `skill_view` reports entry-file loads (linked-file reads are not loads), the Claude Code `Skill` tool reports its own loads, the auto-loader reports its first delivery (not the re-send after compaction), and a `/skill:<name>` prompt reports a user load. A failed load is `skill.success: false` and has no source.

`turn_index` is the running turn for records sent during a turn. A record sent before its prompt's turn starts gets the turn the prompt's run will start in, the same one its `user_message` carries, also when an earlier prompt failed before starting a turn.

> **Privacy:** skill names are written by users and can name companies, customers or internal systems, so `skill.name` is sent only when the skill came from the `bundled` source **and** its name is on `BUNDLED_SKILL_NAMES` (the skills in `resources/skills/`; a test keeps the two equal). A user skill that reuses a bundled name sends no name. Paths, descriptions, skill contents, trigger keywords and prompt text are never sent. Neither are pi's issue messages: they hold full paths and, for YAML errors, lines of the skill file; only the kind is sent.

**Not covered yet** (known limitations):
- **Subagents.** In-process subagents send no `skills.session_state`, and their skill loads (brief-matched pre-loads and their `Skill` tool) send no `skill.loaded`. Covering them needs a decision on whether a child's loads count toward the parent session or the child's.
- **Plan mode.** Plan mode does not offer `skill_view`, so the model reads a SKILL.md with `read` there, and that load is not recorded.
- **`catalog_chars` in ACP** measures the `## Skills` section only; ACP sessions also carry an "Available Skills" list that it does not count.
- **Permission denials.** A `skill_view` call denied by a permission rule sends no `skill.loaded`; the denial is in `claude_code.tool_decision`.
- **Disabled resource.** With the skills manager resource off, no skills records are sent by it.
- **Rare misreport:** a skill file removed after discovery is reported as a successful `/skill:` load.
- **Pasted ACP header:** a prompt that itself starts with the ACP rewrite's header (`Invoking skill: <name>`) is reported as a user load of that skill, though pi loads nothing. The input handler cannot tell that text from the ACP server's rewrite.

## Steer / Nudge Events

Guard and nudge extensions publish semantic facts on the `steer:fired` / `steer:outcome` / `steer:aborted` pi.events channels (`steer-events.ts`); this handler (`handlers/steers.ts`) forwards them to OTLP on an attribute allowlist. Payload content, tool args, command text, file paths, and free text are never transmitted — payloads are structured fields only.

| Event | Meaning | Attributes |
|---|---|---|
| `steer.fired` | A steer/nudge/guard fired | `kind`, `reason`, `steer_id`, `turn_index`, `ms_into_turn`, `steer_ordinal`, `is_subagent`, `interactive` |
| `steer.outcome` | The steer closed complied / repeated / expired | `kind`, `outcome`, `method`, `steer_id`, `turns_to_outcome`, `is_subagent`, `interactive` |
| `steer.aborted` | User Esc-vetoed the turn following a steer | `kind`, `reason`, `steer_id`, `is_subagent`, `interactive` |

`steer_id` is a random per-fire UUID generated at the emit site; outcome and aborted records carry the same id so a downstream join attributes them to the exact fire (replaces time-window joins). `turn_index` (1-based, session-scoped, strictly increasing — see the Turn indexing note below), `ms_into_turn`, and the 1-based `steer_ordinal` are stamped by the telemetry handler from `TelemetryContext` on the fire record, so emit sites stay state-free. `outcome` accepts `complied` (stopped / adopted), `repeated` (continued / ignored), or `expired` (the outcome window closed with no decision, e.g. session ended); not every emitting kind tracks all three yet. `steer.aborted` attribution is intentionally strict — a real (non-extension) user message clears the pending steer, so it only fires for the immediate post-steer turn; a separate, looser turn-based read lives on `agent.interrupted` via `last_steer_kind` / `last_steer_id` / `turns_since_last_steer` *(a true session-turn count even across prompts, since both indices are session-scoped)*.

> **Tool decisions:** `decision_source` is the official Claude Code `source` attribute, renamed because `source` already holds the session origin (`cli` / `acp`). `source_detail` is a kimchi-specific refinement (see `PermissionDecisionSourceDetail` in `permissions/permissions-events.ts`). Acceptance rate = `accept / (accept + reject)`. On decisions with `source_detail` `classifier`, `user_approval` or `classifier_no_ui`, or a prompt outcome a requires-confirmation verdict opened (`allow_once`, `allow_remember`, `allow_remember_wildcard`, `deny`, `deny_with_feedback`, `denied_by_client`, `abort`, `another_session`), `classifier_verdict` holds what the classifier answered, and `classifier_risk_score` is present only when the classifier supplied a valid score. An unprompted `accept` whose `classifier_verdict` is `requires-confirmation` ran because its risk score was low; a user-accepted prompt outcome may carry `medium` / `high`.
>
> **Interruptions:** `session.end{ended_by}` never observes mid-turn aborts — pi's `ended_by` vocabulary (`fork|manual|new|overflow|quit|reload|resume|startup`) is session-scoped. `agent.interrupted` is emitted once per aborted agent run instead, detected from the final assistant message's `stopReason === "aborted"`: an aborted message with streamed content means the cancel landed mid-LLM-stream (`phase: "llm"`); an empty aborted message preceded by an errored tool result means the cancel landed during that tool's execution (`phase: "tool"`). Follow-up prompts (steering) are intentionally NOT interruptions: they already produce a `user_message` record, so they are detectable by turn ordering downstream. Join interruptions to the turn's `user_message` / `tool_result` records via (`session.id`, `turn_index`).
>
> **Turn indexing:** `turn_index` is 1-based, session-scoped, and strictly increasing — one LLM round-trip per turn, never reset across prompts. `0` appears only on records emitted before the session's first LLM turn (treat as pre-turn). `user_message` records carry the turn their run starts in, so depth-into-run is derivable: `turn_index − (the run's user_message turn_index) + 1`.

## Workflow Events

Published by `@kimchi-dev/kimchi-workflows` on the **single** pi.events channel `workflow:telemetry` (an envelope: every payload carries an `event` discriminator), translated here by one handler (`handlers/workflows.ts`). The OTLP name is a mechanical derivation — `workflow.` + `event` with `_` → `.` — and payload fields pass through as attributes unchanged (minus `event`). Object-valued fields are flattened generically, one level, into dotted attributes: the error envelope `error: { message }` becomes `error.message`, and envelope fields the producer adds later (`error.retryable`, `error.kind`) ship with no change here. Unknown `event` values are forwarded the same way, so producer-side additions ship without a change here. The canonical contract (channel, event types, payload shapes) lives in the producer's `src/host/telemetry-events.ts`; `workflow-events.ts` here is a mirror.

Common attributes: `run_id`, `workflow_name`, `at` (producer ISO timestamp). Step-scoped events add `step_name` — the leaf of the producer's node path, and the only piece of run structure exported (dynamic paths, static keys and resume keys deliberately stay in the producer's run log). Durations are producer-computed (`duration_ms`), so no subscriber-side state exists for them. Retry reasons are the producer's own telemetry vocabulary: `exception` | `invalid_output` | `budget_exceeded` | `provider_error` | `context_window` — the last two absorb agent-turn request failures, so there is no separate agent-error event.

> **Correlation:** aggregate by (`run_id`, `workflow_name`, `step_name`) and no finer — there is no per-execution key, so under workflow concurrency (`parallel`/`foreach`) events of same-named steps are indistinguishable beyond timestamps. Never pair started/completed events by adjacency; `duration_ms` exists precisely so no pairing is needed. `workflow_name` is unique per project by convention only; it is `""` for a crash recorded by a stale-lock reclaim (join via `run_id`).

| Event | When | Attributes beyond common |
|-------|------|--------------------------|
| `workflow.run.started` | Run begins | — |
| `workflow.run.resumed` | Run resumed | — |
| `workflow.run.blocked` | Run handed control back, waiting on a human | — |
| `workflow.run.completed` | Run finished | `duration_ms` |
| `workflow.run.failed` | Run failed terminally (incl. stale-lock reclaim) | `error.message` *(truncated to 300 chars)*, `duration_ms` |
| `workflow.run.cancelled` | Run cancelled (incl. cold cancel of a blocked run) | — |
| `workflow.step.started` | Step execution begins | — |
| `workflow.step.retried` | Step attempt failed and is retried | `attempt`, `reason`, `error.message` *(truncated)* |
| `workflow.step.completed` | Step succeeded | `duration_ms` |
| `workflow.step.failed` | `optional` step exhausted retries, run continues — the health signal for shipped workflows | `error.message` *(truncated)*, `duration_ms` |
| `workflow.step.cancelled` | Blocked step abandoned after a sibling failed | — |

> **Privacy:** payloads are content-free at the source (asserted by test in the producer): no step inputs/outputs, no questionnaire text or answers, no log text, no node paths or session keys. Error messages name schemas/fields/tools, never values, and arrive pre-truncated.

## Performance Events (`perf.*`)

The perf lane reports approximate runtime cost of the kimchi process: CPU, memory, I/O and event-loop delay. One singleton per process (`perf/lane.ts`) owns the timers, the activity registry and the sends. A small pi extension (`perf/extension.ts`) tells the lane when runs and session switches start and end. The ACP server reports its session loads and its exit to the lane directly.

Three events exist: `perf.window` (about 30 s of process activity), `perf.run` (one agent run) and `perf.load` (one session load). They share the common attributes of `perf.window` below (`perf.seq`, `perf.process_id`, `perf.device_id`, `source`, `telemetry.*`, `user.account_uuid`, `perf.duration_ms`, `perf.cpu_ms`). For runs and loads, `session.id` is the pi session id, not the device ID.

### `perf.window`

One OTLP log record for about 30 s of process activity. A repeating 30 s timer closes a window, and one more window closes at normal exit. A window covers the time from the end of the previous window (or from lane start, for the first one) to now. Window 1 starts at lane start, not at process start.

Each record has `session.id` = the **device ID** (as for pre-session events) and `client = "pi"`, plus only these attributes. Every value is sent as a string.

| Attribute | Required | Meaning |
|-----------|----------|---------|
| `perf.seq` | yes | 1, 2, 3, … one counter per process. A gap means a record was lost after it was built. |
| `perf.process_id` | yes | Random UUID, created once per process |
| `perf.device_id` | yes | The device ID (`ensureDeviceId()`) |
| `source` | yes | `cli` or `acp`, decided once at lane start |
| `telemetry.os`, `telemetry.arch`, `telemetry.is_wsl`, `telemetry.cli_version` | yes | From `getOsMetadata()` and `getDetectedVersion()`, read once at lane start |
| `session.parent_id` | no | `KIMCHI_PARENT_SESSION_ID`, only in a child process started with `KIMCHI_SUBAGENT=1` |
| `user.account_uuid` | no | From the cached startup `/v1/me` call. Can be absent in the first windows. The lane makes no extra call. |
| `perf.duration_ms` | yes | Wall time of the window (monotonic clock). About 30 000, shorter for `exit`. |
| `perf.cpu_ms` | yes | CPU time of this process (all threads, no child processes) |
| `perf.reason` | yes | `interval` or `exit` |
| `perf.window_index` | yes | 1 for the first window of the process, then +1. A skipped window keeps its index, so a gap with no `perf.seq` gap means a window was skipped while it was being measured. |
| `perf.idle` | yes | `true` only if no run or load was in progress at any moment of the window |
| `perf.rss_max_bytes` | yes | Highest RSS seen: sampled every 5 s and at window end, combined with the growth of `maxRSS` |
| `perf.read_bytes`, `perf.write_bytes` | Linux only | `rchar` / `wchar` delta from `/proc/self/io`. Absent on other OSes or when unreadable. |
| `perf.el_p50_ms`, `perf.el_p95_ms`, `perf.el_p99_ms`, `perf.el_max_ms` | see note | Event-loop delay in ms, 3 decimals. All four are present, or all four are absent (no samples). |

Normalize by `perf.duration_ms` (for example CPU per second). Data is approximate and self-relative. It never gates a PR.

### `perf.run`

One record per agent run, sent at `agent_settled`. A run starts at its first `agent_start`: a user prompt, an extension-triggered turn (for example an agent wake), an extension `sendUserMessage`, or a prompt deferred while the previous run settled. A prompt sent while a run streams joins that run and is not a new run. The period runs from the first `agent_start` to `agent_settled`, so retries and continues are inside it. Work before the first `agent_start` (pre-prompt compaction, `before_agent_start` handlers) is not included. `perf.duration_ms` is mostly model wait. `perf.cpu_ms` is the part kimchi spends itself.

For a run started by a submitted prompt, four optional attributes report the pre-run work. An observer registered before every other `input` handler takes a **submit mark** when the prompt enters pi's `input` hooks. Only inputs not sourced from an extension take a mark (TUI `interactive`, ACP `rpc`, print mode). The mark is confirmed only when the input reaches the dedicated perf confirmer's `input` handler, registered last in TUI, print and ACP — an input an earlier handler returns as `handled` never reaches it, so it leaves no mark. At `agent_start` a confirmed mark is consumed to calculate the input and setup phases. A new input replaces the session's previous mark, and a mark is discarded at `session_shutdown`. A message queued into a run that is already active, including one still in setup before `agent_start`, takes no mark and leaves the first prompt's mark unchanged. Extension-sourced input that isn't queued and extension-triggered wake runs discard any stale or abandoned mark.

Total user wait for a submit-marked run is `pre_run_input_ms + pre_run_setup_ms + duration_ms`. The equivalent process CPU total is `pre_run_input_cpu_ms + pre_run_setup_cpu_ms + cpu_ms`.

The perf extension observes runs in main sessions, ACP sessions and in-process subagent sessions. A run still open at `session_shutdown` is dropped without a record. Side-chat sessions load no kimchi extensions, so their runs are not observed.

`session.parent_id` is sent only when the run happens inside an in-process worker (subagent). Other attributes beyond the common set:

| Attribute | Kind | Required | Meaning |
|-----------|------|----------|---------|
| `perf.run_index` | integer | yes | 1 = the first run after the session's load. See [run_index](#run_index-and-overlapped) |
| `perf.agent_loops` | integer | yes | Count of `agent_end` inside the run. Usually 1, more means retries or continues. Can be 0 (a run can fail before any `agent_end`). |
| `perf.aborted` | bool | yes | `agent_settled.aborted` |
| `perf.overlapped` | bool | yes | See [run_index](#run_index-and-overlapped) |
| `perf.rss_end_bytes` | integer | yes | RSS at `agent_settled` |
| `perf.pre_run_input_ms` | integer | submit-marked runs only | Wall time from the submit mark to the last `input` handler (the end of pi's `input` hooks) |
| `perf.pre_run_input_cpu_ms` | integer | submit-marked runs only | Process CPU time over the same period as `perf.pre_run_input_ms` |
| `perf.pre_run_setup_ms` | integer | submit-marked runs only | Wall time from the end of pi's `input` hooks to `agent_start` (pre-prompt compaction and `before_agent_start` handlers) |
| `perf.pre_run_setup_cpu_ms` | integer | submit-marked runs only | Process CPU time over the same period as `perf.pre_run_setup_ms` |
| `perf.child_cpu_ms` | integer | Linux only | CPU time of child processes. Assumes `CLK_TCK == 100` |
| `perf.read_bytes`, `perf.write_bytes` | integer | Linux only | `rchar` / `wchar` delta over the run |

### `perf.load`

One record per real session load. The period depends on the path. `perf.reason` equals `session_start.reason` for non-ACP switches. For non-ACP paths, the end point is the moment the perf extension's `session_start` handler runs, after every other extension with a `session_start` handler.

| Path | `perf.reason` | Period start | Period end |
|------|---------------|--------------|------------|
| non-ACP, process start | `startup` | process start | the first main-session `session_start` |
| non-ACP `/new`, `ctx.newSession` | `new` | `session_before_switch` | next main-session `session_start` (`new`) |
| non-ACP `/resume`, `/import`, `ctx.switchSession` | `resume` | `session_before_switch` | next main-session `session_start` (`resume`) |
| non-ACP `/fork`, `/clone`, `ctx.fork` | `fork` | `session_before_fork` | next main-session `session_start` (`fork`) |
| ACP `session/new` | `new` | entry of `newSession()` | just before `return` of `newSession()` |
| ACP `session/load` | `load` | entry of `loadSessionFresh()` | just before `return` of `loadSessionFresh()`, after the subagent replay |
| ACP `session/resume` | `resume` | entry of `loadSessionFresh()` | same as `load` |
| ACP `session/fork` | `fork` | entry of `forkSession()` | just before `return` of `loadSessionFresh()` |

Loads never carry `session.parent_id`. Attributes beyond the common set:

| Attribute | Kind | Required | Meaning |
|-----------|------|----------|---------|
| `perf.reason` | enum | yes | `startup`, `new`, `resume`, `fork` or `load` |
| `perf.resumed` | bool | yes | The loaded session already has a message entry |
| `perf.session_bytes` | integer | yes | Size of the session file at the end point. `0` when the file does not exist yet (pi writes it lazily). Any other stat error skips the event. |
| `perf.rss_end_bytes` | integer | yes | RSS at the end point |
| `perf.overlapped` | bool | yes | See [run_index](#run_index-and-overlapped) |

Expected values: `new` gives `resumed = false` and `session_bytes = 0`. `fork` gives `session_bytes > 0`, and `resumed` is true when the source had messages.

There is no `perf.load` for: `/reload`; any `session_start` inside an in-process worker; side-chat sessions; ACP re-attach to a session that is already live in the process; any load that throws or is cancelled. In an ACP process, only the ACP server path emits loads. The ACP server process has no `startup` load: its startup cost is only in `perf.window` with `window_index = 1`.

A failed or cancelled non-ACP switch sends nothing. The pending load mark is dropped when the old session gets a user prompt, when the main session quits, or after 10 minutes (the lane checks the cap at each window end).

**Startup skip.** The `startup` load is not sent when kimchi showed an interactive step before the session existed: the setup wizard ran in this process (first run or re-login after 401/403), or `--resume` was given without a session id (the picker). Explicit `--resume <id>`, `--session <id>` and `--continue` show no picker, so they are not skipped.

### `run_index` and `overlapped`

`run_index` is kept in the lane, per session id. A load of a session id resets it to 0 when it completes, even if the load event was skipped. Each run open adds 1. `/reload` does not reset it. Sessions with no load (subagents) count from 1. Indexes can have gaps when a run is dropped at shutdown or its event is skipped, for example because its duration is negative.

Each live session instance holds the counter of its session id from its first `session_start` or run until its `session_shutdown`. When the last instance of an id shuts down for a reason other than `reload`, the lane forgets the counter, so a long ACP process does not keep one per closed session. A failed duplicate attach of a live id in ACP does not reset the live session's counter.

If a run of that session opened after the load's start mark, for example a turn that an extension starts from `session_start`, the counter is not reset. So `run_index` stays unique and in order within a session.

`overlapped` is `true` if, at any moment of the run's or load's period, another run or load was in progress in the process (any session, including in-process subagent runs). The flag is sticky: it stays `true` once set. A turn opened during a load overlaps it, so both the load and that run have `overlapped = true`.

### Child process `source`

`source` is the surface the user is on. It is `acp` when the process is an ACP server, or when `KIMCHI_SUBAGENT` is exactly `1` and `KIMCHI_PARENT_SOURCE` is exactly `acp`. Otherwise it is `cli`. It is read once at lane start. `spawnKimchiSubprocess` sets `KIMCHI_PARENT_SOURCE=acp` in the child env when the parent is an ACP server, and a grandchild inherits it.

The lane keeps two separate facts: `acpHost` (this process is an ACP server, used by all load and exit logic) and `source` (reported only). A child stays a normal non-ACP process: it has its own `startup` load, its own runs and its own `exit` window. So a `source = acp, reason = startup` row always comes from a child. Its `startup` load has no `session.parent_id`, and its runs have none either. Only its windows carry `session.parent_id`.

### When the lane runs

The lane is decided **once** at startup, in the main harness and ACP paths of `cli.ts`. It starts only when all of these are true:

- usage reporting is on (the effective `telemetry.enabled`, including org policy and `KIMCHI_TELEMETRY_ENABLED`);
- the logs endpoint is set and the telemetry headers have an `authorization` header;
- `KIMCHI_PERF_TELEMETRY` is not exactly `0` or `false`. This turns off only the perf lane. Other telemetry is not changed.
- the device ID is not empty.

When the lane is off it does no work: no timers, no sampler, no event-loop monitor, no `/proc` reads. Kimchi subcommands and in-process subagents do not run the lane. A subagent child process (`KIMCHI_SUBAGENT=1`) runs its own lane and tags its window records with `session.parent_id`. The perf gate (`tools/perf/scenarios.py`) sets `KIMCHI_PERF_TELEMETRY=0`.

Records go to the logs endpoint through `sendLogBatch()` (its own retries). A batch holds only perf records. Nothing perf-related is ever shown to the user, and a failed measurement or send is skipped silently.

**Exit.** In the TUI and other non-ACP modes, quitting the main session sends the `exit` window. Its send shares the 5 s telemetry drain deadline, so quit never waits more than 5 s for telemetry. In ACP mode, closing a session does not end the lane. The `exit` window is sent when the client closes stdin, or on SIGTERM / SIGHUP / SIGINT, with a 5 s cap. After exit the lane sends nothing more.

### Known limits

- **Disk-loaded extension input hooks.** Input hooks of extensions loaded from disk (user-installed packages) run before the submit mark and are not included in `perf.pre_run_input_ms` or `perf.pre_run_input_cpu_ms`. Kimchi's own extensions, MCP included, are inline and are included.
- **Concurrent pre-run prompts.** If two prompts go through pi's `input` hooks at the same time, before either starts a run, only the later submit mark survives.
- **Duplicate ACP teardown.** A duplicate teardown can discard a live session's submit mark.
- **Pre-run contention.** Pre-run work does not contribute to `perf.overlapped`.
- **Prompts before the first `session_start`.** The startup skip detects only the setup wizard and the bare `--resume` picker. The `startup` period can still include the project trust prompt, pi's missing-cwd prompt, the "fork this session into the current directory?" confirm, and first-time setup. Use percentiles, not means.
- **Compare loads within one group.** Load durations are comparable only within one `source`, one `reason`, and (for ACP) the same start boundary. TUI `/resume` ends at `session_start`, before the history renders. ACP `load` includes building and queuing the transcript replay, and `load`, `resume` and `fork` include recovered-subagent projection. An ACP `fork` starts at `forkSession()` entry (includes validation and the file copy), while ACP `load` and `resume` start at `loadSessionFresh()` entry.
- **Switch during a run.** A non-ACP switch started during a run includes the abort of that run, and any turn pi runs while it waits for idle, in the load period.
- **Pending-mark cap.** If the 10 minute cap drops a pending mark, the next load of that session id is not observed, so its `run_index` is not reset.
- **ACP close during a load.** An ACP session closed while its load runs still sends its `perf.load`. The load request completes before the session is torn down.
- **Turn during a load.** A turn that an extension starts from `session_start` opens before the load's end point. The load and the run both get `overlapped = true`, and `run_index` stays unique.
- **Not counted as activity.** Their work lands in windows that can say `idle = true`: manual `/compact` and `_kimchi.dev/compact`, `/tree` branch summaries, side-chat runs, ACP re-attach, and background tasks between runs.
- **Pending session switch.** A failed or cancelled non-ACP session switch keeps its pending mark until the user's next prompt in the old session (or a 10 minute cap). Until then, windows report `idle = false`.
- **Adaptive GC.** `src/extensions/adaptive-gc.ts` runs a full `Bun.gc(true)` (10 to 40 ms) about 120 s after the agent goes idle. An idle window can show a spike in `cpu_ms` and `el_max_ms`, and a drop in RSS.
- **Bun event-loop semantics.** Event-loop values follow Bun (resolution 20 ms, idle p50 about 1 ms). Under Node the same code gives about 21 ms. The shipped binary is Bun.
- **ACP login after startup.** An ACP process that had no API-key `authorization` header at startup (first login during the session, or SSO-only credentials) sends no perf events for its whole life. The existing telemetry behaves the same way.
- **Sleep.** The timer can fire late after system sleep, and the monotonic clock may skip the sleep. Compare gaps between record times with `perf.duration_ms`.

## Cumulative Metrics (OTLP Sum)

Accumulated per process — the accumulator is keyed by the internal process
telemetryId (see [ID scheme](#id-scheme)), so totals span every session in the
process — and flushed every 30s to the **metrics endpoint**. Each flush's data
points carry the flushing session's pi session id as `session.id`, plus the
same process-level identity as log records (`source`, `session_location`, `acp_client_name`,
`acp_client_version`, `user.account_uuid`), so downstream aggregations can
split metrics by harness path or ACP client the same way they split logs.

| Metric Name | Type | Description | Attributes |
|-------------|------|-------------|------------|
| `claude_code.token.usage` | Sum | Token consumption | `type` (`input` / `output` / `cacheRead` / `cacheCreation`), `model` |
| `claude_code.cost.usage` | Sum | Cost in USD | `model` |
| `claude_code.commit.count` | Sum | Git commits detected | `tool_name`, `decision` |
| `claude_code.pull_request.count` | Sum | PR creations detected (`gh pr create`) | `tool_name`, `decision` |
| `claude_code.lines_of_code.count` | Sum | Lines added or removed | `type` (`added` / `removed`), `language` |
| `claude_code.tool.usage` | Sum | Tool invocation count | `tool_name` |
| `claude_code.tool.duration_ms` | Sum | Total tool execution time (ms) | `tool_name` |
| `claude_code.code_edit_tool.decision` | Sum | Edit tool decisions by language | `tool_name`, `decision`, `language`, `decision_source` |

### `editDecisions` Key Format

The accumulator stores edit decisions under a pipe-delimited key:

```
{toolName}|accept|{language}|auto
```

Example: `write|accept|TypeScript|auto`

The fourth segment is the decision origin and is emitted as the
`decision_source` attribute (always `auto` today). It is named `decision_source`
— not `source` — because `source` on every data point holds the session origin
(`cli` / `acp`), the same rename the log path applies to its decision events.

## Transport Details

| Setting | Value |
|---------|-------|
| Log batch max size | 20 records |
| Log flush interval | 5 000 ms |
| Metrics flush interval | 30 000 ms |
| Drain timeout | 5 000 ms (in-session) / 3 000 ms (pre-session) |
| Resource attributes | `service.name="kimchi"`, `user_agent.original="kimchi/{detected version}"` (same `getDetectedVersion()` value as `telemetry.cli_version`) |
| Scope | `name="kimchi"`, `version="1.0.0"` |
| Endpoints | `config.endpoint` (logs), `config.metricsEndpoint` (metrics) |

## Privacy Notes

- **File paths are hashed** (SHA-256, first 12 chars) before being sent as `file_hash`.
- **No prompt content or file contents** are transmitted.
- **PR URLs** (`pr_url` on `ferment_v3.pr_opened`) are sent only when the user's PR-reporting choice allows it; `/pr-reporting off` removes them.
- **Skill names** are sent only for kimchi's own bundled skills (see Skills Events).
- Telemetry is on by default and controlled by `telemetry.enabled` in `~/.config/kimchi/config.json` (overridable via `$KIMCHI_TELEMETRY_ENABLED`).

## Upstream pi Telemetry

This extension reports only to the endpoints above. Upstream pi also has its own install telemetry — an anonymous version ping to `pi.dev/api/report-install` on install/update and pi attribution headers (`HTTP-Referer: pi.dev`, ...) on OpenRouter/NVIDIA/Cloudflare requests. Kimchi disables both harness-wide: `PI_TELEMETRY=0` in `src/entry.ts` and `applyPiTelemetryPatch()` in `src/cli.ts` (no-ops the ping on the InteractiveMode prototype). The `Install telemetry` item in pi's `/settings` panel is inert under kimchi. Note: pi also sends `x-opencode-session` / `x-opencode-client: pi` headers to opencode.ai-routed models; that path is upstream and not gated by this flag (it carries a session ID only, and targets opencode.ai, not pi.dev).
