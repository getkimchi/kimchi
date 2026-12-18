---
name: factories
description: Inspect and act on CI/coding factories, multi-repo tickets, approvals, and settings via factory-mcp or /factories.
---

# Factories

Inspect and manage factory runs, multi-repo tickets, approvals, coordination requests, and runtime settings.

## Tool naming and `/factories`

- `factory-mcp` tools may be exposed unprefixed (`list_factories`, `get_factory`, `list_runs`, `get_ticket`, `get_run`, `get_step`, `approve_run`, `decline_run`, `answer_coordination`, `restart_run`, `get_settings`, `update_settings`) or gateway-prefixed as `<connName>_<tool>` (for example `factory_list_runs`, `factory_get_ticket`, or invoked through the `mcp` gateway tool). Always call the exact tool names registered in the active session.
- Point the user to the native `/factories` command in interactive terminal sessions when they want to browse the queue visually, inspect stage workflows or the catalog tab, or confirm approvals, coordination answers, or restarts directly in the TUI (or when MCP access is read-only). For a stopped run the panel offers `c` Continue (a new run that keeps the work done so far; ↑/↓ picks which allowed stage it starts at) before `r` Restart (start over).

## Safety invariants

1. **No-peek-unless-asked:** Inspect typed summaries and facts first (`list_factories`, `get_factory`, `list_runs`, `get_ticket`, `get_run`, and `get_step` without `artifact_id`, `file_path`, or `text`). Do not fetch `artifact_id` content, `file_path` definitions, or full `text` excerpts unless the user explicitly asks for them.
2. **Confirm-before-write:** Always get explicit user confirmation before calling `approve_run`, `decline_run`, `answer_coordination`, `restart_run`, or `update_settings`. Present the exact run/request ID, repository/stage, action, note, or settings diff first.
3. **Never auto-retry writes:** If a write tool times out, fails, or returns an ambiguous error, never retry it automatically. Re-read `get_run`, `get_ticket`, or `get_settings` first to verify whether the change was recorded.

## Core workflows

- **Org overview & Linear/Jira lookup:** Start with `list_factories` (or `get_factory`) or `list_runs` filtered by `bucket` (`needs_attention`, `running`, `waiting`, `done`), `factory_alias`, `flow`, `parent_run_id`, `repository`, or an issue key in `query` (such as `ENG-42` or `TASK-7`). Surface `issue_uri`, `tracker`, `attention`, and `pr_url`/`pr_state`.
- **Multi-repo tickets:** When a run has `parent_run_id`, `coordinator_role`, or `child_run_count`, call `get_ticket` (or `get_run` on the coordinator) to inspect `route_rationale`, per-repo `flows` (`repository`, `pipeline`, `stage`, `status`, `pr_url`, `checks`, `approval_id`, `retries_left`, `supervisor`, `attention`, `stop_reason`), `coordination_requests`, and recent `coordination_events`.
- **Coordination requests:** Inspect each request's `request_id`, `requesting_run_id`, `repository`, `operation`, `status`, and `allowed_responses`. Offer only decisions present in `allowed_responses`: if `allowed_responses` is empty, do not offer `approve` or `decline`; if `"approve"` is absent and `"decline"` is present, offer only `decline`. Call `answer_coordination` with `run_id: requesting_run_id` after confirmation.
- **Failure triage:** Read `get_run` (`stop`, `attention`, `retries_left`, `supervisor`, `pull_request` + `checks`, `attempts`) and `get_step` (typed `document`/`commit`/`checks`/`review`/`decision`/`link` cards only) to distinguish active retries or watchdog holds from terminal stops that need `restart_run` or manual fixes.
- **Runtime settings:** Read `get_settings` first to inspect `revision`, `repository_scope`, `coordinator_model`, `watchdog_model`, `write_to_tickets`, `ticket_writes_permitted`, `tracker_credentials_configured`, `effective_ticket_writes`, `documentation_sources`, and `available_doc_integrations`; confirm exact changes before calling `update_settings`. `update_settings` performs a partial read-modify-write: pass only the fields the user asked to change so unspecified settings stay preserved, and pass `documentation_sources: []` only when explicitly asked to clear all sources.
