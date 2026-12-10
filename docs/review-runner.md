# Review worktrees and ordinary subagent execution

`src/extensions/review-runner/` consumes a pinned `ResolvedReviewTarget`; it does not register `/review`, select lenses, or reconcile findings. Lenses, the review orchestrator, and follow-ups are all ordinary worker-gated subagents.

## API

```ts
const runner = await ReviewRunner.create({
  ctx, pi, target, outputDir,
  concurrency: 2,
  execute: true, // command coordinator already resolved change trust
  permissionMode: "auto", // optional implicit mode for review workers only
  allowInstall: true, // optional review-scoped installation consent
  signal,
})

await runner.prepareOrchestration(["spec", "standards"])
const lens = await runner.spawnReviewer({ id: "spec", prompt, agent, execute: true })
const orchestrator = await runner.spawnOrchestrator({ id: "orchestrator", prompt, agent })
const followUp = await runner.spawnFollowUp({ id: "follow-up-1", revision: "base", prompt, agent })

runner.cancelReviewer(id, reason)
runner.cancelActiveReviewers(reason)
await runner.cleanup()
```

`prepareOrchestration` creates the pinned head checkouts before setup begins. Each `ReviewWorktree` also exposes an agent-owned `scratchDir` beside its checkout. `spawnReviewer` uses the existing bounded lease pool. Orchestrator and follow-up worktrees are separate and do not consume lens leases; the panel scheduler nevertheless places follow-ups in the same effective reviewer slot budget as lenses. Follow-ups select pinned `head` or `base`. Worktree creation/removal is serialized per repository. There is no verifier spawn method.

The optional per-spawn `execute` narrows the review-wide decision for an individual lens or follow-up. The panel uses it to select read-only tools when that worktree's coordinator setup outcome is not `prepared` or `not_needed`. `unverifiedOrchestratorRecipe` exposes acceptance validation for setup declarations; orchestrator Bash operations record exact command text, worktree-relative cwd, and real exit status. `replayReviewSetupRecipe` creates one lifecycle-owned backend per recipe, validates each command's real cwd immediately before spawn, and runs directly with ignored/EOF stdin, per-command bounding against the verification safety limit, cancellation, one retry, and a file-handle-backed scratch log whose errors produce failed outcomes.

`ReviewAgentResult` includes the ordinary `RunResult`, writer/worktree, optional structured reconciliation, session identity, and per-attempt metric. Metrics distinguish `lens`, `orchestrator`, and `follow-up`; a resumed orchestrator creates another attempt artifact against the same persisted session. `firstSubmittedAt` records the first accepted submission, not a rejected attempt. An accepted terminal reconciliation is a successful outcome: the deliberate trailing abort does not become its stop reason or error.

## Tools and permissions

`execute` selects only the tool profile. It never approves commands, disables rules, or selects a special environment. Omitting it defaults to static/read-only.

Every executing child receives the normal persona tools and standard worker permission gate: allow/deny/hard-block rules, danger behavior, classifier, and parent prompt queue. Explicit user modes remain inherited. An optional `permissionMode` instead fixes an implicit auto/default choice in that worker gate only, without changing or persisting the invoking session's mode. Optional `allowInstall` gives that gate a host-owned, worktree-scoped installation approval fact; the ordinary classifier must explicitly recognize the covered operation, and every independent check still applies. Without it, the permission path is unchanged. Review project instructions, hooks, settings, skills, and extensions are not loaded from the reviewed head. All children use `inheritContext: false` and isolated project configuration.

- Lenses and follow-ups get ordinary Bash at their worktree cwd through `createCommandProcessLifecycleOperations(createLocalBashOperations(), { processGroup: "owned" })`.
- The orchestrator gets the existing `bash-background` and `bash_control` extensions with the same lifecycle-wrapped backend. Its opt-in `cwd` parameter resolves and validates worktree-relative directories; ordinary background Bash schemas do not expose that parameter. Session shutdown kills any commands it leaves running.
- No child gets review-specific custom command tools, pre-approved builds/tests, an isolated HOME/cache map, or an offline wrapper. Coordinator setup replay is a separate command-execution path, not an agent or a blanket approval. Install consent is semantic classifier context for the original orchestrator command, not command matching or a blanket setup/test approval.
- Static children get `read`, `grep`, and `find` plus coordinator submission/panel tools. Bash and write/edit tools are absent. A static trust decision applies to orchestrator, all lenses, and all follow-ups. In an executing review, the same profile applies selectively to a lens/follow-up whose worktree setup is unavailable, failed, or incomplete.

Coordinator-owned finding/summary/reply/reconciliation submissions and orchestrator panel tools register as read-only providers so Plan can write review output without running repository code.

Lens and follow-up prompts deliver the coordinator's current structured shared setup (`artifacts`, `paths`, and working `commands`) automatically, authorize reading/executing explicitly named shared artifacts, and name each agent's scratch directory. Lens prompts include the coordinator's factual setup outcome, reason, optional replay log, and prepared commands when applicable, plus supplemental orchestrator context and orchestrator-owned integration verification. They prohibit duplicating integration builds/full selfchecks and running the full build/test suite. They permit focused tests, reproductions, and comparison controls, request reproduction steps, require preserving every test/validation command's real exit status, and ask for environment gaps instead of competing dependency repair. Follow-ups receive the same exit-status and scratch guidance plus a setup note when one exists for their worktree. Agents do not clean their scratch directories themselves; coordinator cleanup owns that lifecycle.

## Sessions and submissions

Each panel child receives an immutable writer closure through `createReviewSubmitExtension`; there is no process-global writer selection. Child sessions use the invoking parent session's directory and a `review:<writer>` role/backlink when the parent has a flushed session file. Otherwise each child is persisted under the run's `state/sessions/` directory without a parent backlink, and its path is recorded in metrics and orchestration/follow-up state. The orchestrator's saved file is reopened on crash resume.

Submission tools write only coordinator-owned artifacts. The orchestrator's `submit_reconciliation` returns structured values for strict panel validation; lens and follow-up submissions are revalidated during intake.

Accepted summaries are tracked through tool activity rather than only the projected session transcript, so compaction cannot cause a redundant turn-limit wrap-up. A real wrap-up preserves the initial `abortReason`, sets `wrappedUp: true`, and combines turn/model usage; its own `aborted` value survives separately as the final execution outcome. Runtime cleanup callbacks registered by either the initial run or its resume are invoked exactly once when the reviewer finishes, including failure paths. Per-model accounting reconciles lifetime session stats against all usage observed during the run plus usage already present when it opened; compaction never resets that baseline, so pre-compaction usage is not counted or attributed to a later model twice.

## Worktree lifecycle and recovery

Worktrees isolate files and agent edits; they are not OS containment. Commands inherit the invoking environment, normal network, installed toolchains, user caches, and mutable cache behavior permitted by ordinary permissions.

The pool writes a `review-worktrees/v1` manifest before `git worktree add`, creates the owned scratch directory, and marks the checkout ready only after registration. Recovery handles interruptions before and after add, merges manifest-owned paths with Git registrations under the run directory, removes owned worktrees and scratch directories, prunes metadata, releases the pinned snapshot, and deletes the run manifest. A same-host manifest whose owner PID has exited or has a different start identity is reclaimed regardless of age; a live owner is never touched. Foreign hosts, missing identities, and other unverifiable owners retain the caller's 24-hour age rule. The zero-age local crash-recovery mode does not reclaim unverifiable owners. Recovery never edits the user's checkout, branch, index, or stash.

Normal cleanup follows the same order and is retryable after partial failure; removing the per-worktree private directory removes its checkout and scratch without wildcard removal by the agent. Recursive review-owned directory removal retries once after making remaining directories owner-writable when plain removal fails with `EACCES`, `EPERM`, or `ENOTEMPTY`; symlinks are never followed out of the tree. Live `worktree add` and recovery removal/prune operations have no wall-clock limit: the review or recovery abort signal ends them, rather than a repository-size-dependent timeout. Checkout adds on POSIX own a process group. Cancellation terminates that whole group and starts waiting for it and every in-flight checkout creation immediately, without starting directory deletion. `ReviewRunner` first cancels and awaits every active leased and unleased run; pool cleanup then awaits the same checkout drain before deleting pending, partial, or ready directories. This drain is bounded by `REVIEW_CLEANUP_GIT_TIMEOUT_MS`; failure to settle retains the manifest and reports an error without deleting a directory that may still be written. Post-cancellation Git cleanup uses one helper to create a fresh ten-minute signal and numeric timeout per subprocess. If `worktree remove --force` fails or is interrupted for either a ready or pending entry, cleanup deletes the checkout directory directly, prunes stale registrations, and continues with the remaining entries. A failed removal keeps the target pinned and reports an aggregate error only when the checkout directory still exists or cannot be checked; the snapshot-ref detail is included only for a target that actually has a snapshot ref. If prune fails after all checkouts are gone, cleanup releases the target, removes other run contents, retains the manifest for a later recovery sweep, and reports the prune failure. Generic descendant cleanup uses owned process groups, bounded TERM/settle/KILL, inherited ownership markers, process-start identity checks, and no signaling of unrelated PIDs. Late adoption of the root PID requires a start time no earlier than command launch; if that root already exited, only fresh members of its process group can be adopted. Process observation polls at 75 ms for the first 1.5 seconds and then every 1.5 seconds, reading environments only for PIDs not seen before (and again if a PID disappears and later reappears). Cleanup returns after one capture when no process was ever owned and skips settle delays when nothing was signalled. Identity revalidation still precedes every signal. A cleanup observation that cannot prove attributable descendants are gone is uncertain, not a successful hermetic execution claim.
