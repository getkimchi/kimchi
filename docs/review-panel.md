# Review panel, reconciliation, and wrap-up

`src/extensions/review-panel/` owns fixed lens selection, the continuous review orchestrator, durable candidate state, deterministic fallback, semantic reconciliation, and idempotent wrap-up. The detailed orchestration flow is in [review-orchestrator.md](review-orchestrator.md); execution and worktree ownership are in [review-runner.md](review-runner.md).

## Coordinator API

```ts
runReviewPanel(options: RunReviewPanelOptions): Promise<ReviewPanelResult>
wrapUpReviewPanel(options: WrapUpReviewPanelOptions): Promise<ReviewPanelResult>
resolveReviewPanel(input?: ReviewPanelSelectionInput): ResolvedReviewPanel
loadReviewPanelState(outputDir: string): Promise<ReviewPanelRunState>
```

Every surface resolves a pinned target and calls the same fresh-panel path. `execute` is the command coordinator's resolved change-trust decision, not a permission override. Optional `permissionMode` is an implicit auto/default override fixed to this panel's workers; explicit modes remain inherited and the parent session is unchanged. Optional `allowInstall` passes review-scoped dependency-install consent to the same workers, and every agent prompt records the resulting consent fact. Static execution always clears it. `deadline` is an absolute epoch-millisecond manifest deadline; local reviews omit it. Manifest callers omit both review-scoped options. `onProgress` uses the same coverage/reconciliation data in TUI and ACP, and `onChildUsage` differentially reports per-model usage. The optional `onOrchestrationProgress` callback is a separate TUI-only channel for follow-up status, finalizing, and fallback display; it adds no ACP events and does not change the `ReviewPanelProgress` schema. Buffered usage is flushed at reserve, completion, and cleanup, with a deadline signal for a callback that cannot finish.

`ReviewPanelResult` exposes panel state, progress, final findings, summary, and artifact paths. Finding count never implies complete coverage: every selected lens must have a non-error terminal result and a valid summary or accepted candidate.

## Selection and orchestration

The default panel is `spec`, `standards`, `operational`, and `adversarial`; `--all` adds `security`. Repeated `--lens` values are deduplicated, and explicit lens selection cannot be combined with `--all`. Explicit `--concurrency` wins, with effective slots capped at the lens count. Without it, the local panel budgets 1 GiB per lens, independently of CPU count: `max(1, min(lens count, floor(memory GiB)))`. A 1 CPU / 2 GiB sandbox therefore gets two slots, while less than 1 GiB still gets one. Adequate memory runs the whole selected panel together. `panel.json` records the effective `slotCount` and a `concurrencyReason` explaining the explicit or resource-derived choice.

The coordinator pre-checks lens and orchestrator worktrees. One orchestrator starts lenses with `start_lenses` and a structured shared setup, consumes both lens and follow-up findings with `wait_for_results`, optionally runs relevant tests as background Bash, starts no more than three asynchronous `start_follow_up` agents, and makes the final reconciliation submission. Starting a follow-up returns an acknowledgement immediately; its result arrives through the wait tool. Lenses and follow-ups share one FIFO slot queue and the effective slot budget, while retaining the existing bounded leases and progress states. `start_follow_up` may replace the shared setup for later prompts. Lens and follow-up candidates enter the same intake and fallback checkpoints; lenses never inherit orchestrator context or each other's context.

Before launching an agent, the coordinator ensures `review-context/diff.patch` exists for the exact pinned comparison and records its byte size, line count, format, and digest in the scope. Function context is preferred; a cap overflow retries with a complete default-context patch and records `diff_reduced_context`. Lens, follow-up, and orchestrator prompts—all in both static and executing modes—name the available patch and explain how to read large files in `offset`/`limit` slices. This exposes removed and replaced source lines as well as Git's binary-file reports, instead of limiting reviewers to head-side files.

See [review-orchestrator.md](review-orchestrator.md) for setup, cutoff, static behavior, background-command cleanup, crash resume, and state sidecars.

## Candidate checkpoints and ranking

Reviewer files remain `findings/<writer>.jsonl`; follow-up writers are `follow-up-1` through `follow-up-3`. Every ingest validates writer, sequence, stable ID, fields, and anchors against the original `commentable-lines.json`. Reviewer-created lines or temporary tests cannot be anchors.

`findings/final.jsonl` is created empty before agent launch and atomically replaced as candidates arrive. Interim checkpoints collapse only exact duplicates. Final publication ranks by capped priority, path, line, type, semantic text, and deterministic source tie-breakers; caps are `P4` for `convention`/`docs` and at most `P3` for `test-gap`. It assigns contiguous `final-<seq>` identities, enforces 50 findings/1 MiB, and keeps complete untruncated provenance in `panel.json` when emitted `derived_from` is capped to 50 IDs.

A later writer rescan at the publication boundary prevents an accepted late candidate from being lost. A bounded retry ends in deterministic fallback if candidate input keeps changing. Closed stores ignore late coordinator mutations.

## Final orchestrator submission

The orchestrator uses the existing `submit_reconciliation` result tool. There is no separate verifier agent. Strict coordinator validation requires:

- `review-reconciliation/v1`, exact supported keys, and no aliases;
- exactly one reasoned `retained`, `merged`, or `rejected` decision per candidate, with `retained` reserved for single-candidate findings and every multi-candidate member `merged`;
- bidirectional agreement between decisions and each finding's `candidate_ids`;
- valid fields, anchors, priorities, types, and aggregate limits;
- copy-from-first-candidate defaults for omitted fields; title and priority may be rewritten, and a multi-candidate merged finding may synthesize its `description`, `explanation`, and `suggestion` from all sources while other fields still match a source;
- evidence-based corrections of those body fields on retained single-candidate findings, with a short `correction_reason` required whenever any differs from the source candidate; candidate IDs, path/line anchors, and other preserved fields remain unchanged, and normal field and anchor validation applies;
- allowed thread replies only, with equivalent current candidates rejected and linked;
- for orchestrated runs, the `orchestration` summary, relevant-test outcome, unresolved questions, and optional stable IDs of environment gaps resolved by orchestrator verification.

The tool can validate inside the continuous session so a rejected submission can be corrected there. Finalization validates again before publication and performs no second agent launch for repair. An absent, invalid, cancelled, or expired result retains deterministic fallback and records why.

A validated result publishes findings before replies and summary. The coordinator computes and prepends total and per-priority finding counts to the final summary, so `orchestration.summary` must not state those counts itself. Identical candidate/thread input reuses cached semantic output and reply idempotency prevents duplicates. Overflow rejects the semantic result before state changes. A failed or unavailable result for an already-final input does not get retried merely because wrap-up is called again.

`summary/final.json` retains `review-summary/v1` and structured public coverage. Its body additionally records lens setup failures and unknown status (excluding the orchestrator worktree), environment gaps encountered by each lens, unresolved environment gaps, relevant-test outcome, and unresolved questions. Resolved IDs retain their sources in the encountered history but are omitted from structured final `environment_gaps`. `state/coverage.json` carries the same orchestration detail plus `environment_gaps_encountered` entries with writer-local sources and resolution state. A static summary contains one coordinator-written statement that no code was run and that per-lens execution gaps are not expected. Static agents report only genuine read-only gaps, such as an unreadable file; the coordinator does not remove or reinterpret gaps by matching their free text.

The human-readable summary body is capped at 64 KiB. Over that limit, gap notes are compacted to 256 UTF-8 bytes, then the largest gap entries are omitted with a `see structured environment_gaps` marker; complete structured gap and coverage artifacts remain available. If further truncation is needed, a `Summary truncated` marker is included. The relevant-test and unresolved-question footer takes precedence over earlier body text, but an oversized footer is also shortened and marked rather than losing the truncation signal.

## Reserve, cancellation, and wrap-up

The reconciliation reserve begins at `D - R` (normally 120 seconds) and all waits are bounded by `D - H` (normally five seconds before deadline). Every orchestrator, lens, and follow-up launch receives the whole seconds remaining to `D - H` (minimum one), recalculated at that launch. With no deadline, all these agents explicitly use unlimited wall-clock duration (`maxDuration: 0`) instead of the generic subagent default; their turn limits remain in force. Queued lens and follow-up launches stop immediately; active children of either kind get the configured submission grace followed by bounded cancellation settlement. No new follow-up is accepted after reserve begins. Finalization does not wait for a wedged child beyond final-write headroom.

Wrap-up first cancels same-process abandoned children and rescans durable writers. Queued/running lenses and follow-ups from the crashed process become cancelled. It attempts to regenerate `diff.patch` from the persisted base/head IDs; non-cancellation failure records `diff_unavailable` and leaves the patch absent without blocking recovery. When an agent must resume, wrap-up recovers old worktrees and resumes the persisted orchestrator session with candidates and current paths; unfinished lenses and background Bash are not implicitly restarted. Only resumed persisted sessions retain the old `wait_for_lenses` tool as a compatibility alias for `wait_for_results`. The v1 panel state carries any review-scoped `permissionMode` and normalized `allowInstall` decision from the original run, and wrap-up restores both. Older state without those fields, and manifest runs that deliberately created no such channel, keep inherited caller-owned behavior. When the parent has no persisted session, review transcripts live under `state/sessions/`, so headless runs retain the same resume capability. An already-final cached reconciliation or deterministic fallback is reused without another agent, runner creation, or access to the original checkout.

Findings are replaced before the corresponding summary, and repeat wrap-up converges byte-stable output for identical logical content. Cleanup remains bounded by the earlier of deadline and cancellation grace. Generic command lifecycle ownership handles attributable descendants; retained worktree manifests support later recovery if cleanup cannot finish.
