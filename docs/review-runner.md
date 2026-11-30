# Reviewer worktrees and ordinary subagent execution

`src/extensions/review-runner/` is the coordinator-facing library for a review
panel. It consumes a stage 2 `ResolvedReviewTarget`; it does not register a
`/review` command, select lenses, or reconcile findings.

## Review API

```ts
const runner = await ReviewRunner.create({
  ctx,                 // invoking session
  pi,                  // invoking session's ExtensionAPI
  target,              // pinned target and snapshot cleanup
  outputDir,           // review output
  concurrency: 2,
  execute: true,       // command coordinator has resolved change trust
  signal,
})

const result = await runner.spawnReviewer({
  id: "adversarial",
  type: "General-Purpose",
  prompt,
  signal,
  agent: { maxTurns: 30, maxDuration: 900 },
})
```

Core signatures:

```ts
ReviewRunner.create(options: ReviewRunnerOptions): Promise<ReviewRunner>
runner.spawnReviewer(options: SpawnReviewerOptions): Promise<ReviewAgentResult>
runner.spawnVerifier(options: SpawnReviewerOptions): Promise<ReviewAgentResult>
runner.cancelReviewer(id: string, reason?: unknown): boolean
runner.cancelActiveReviewers(reason?: unknown): void
runner.cleanup(): Promise<void>

createReviewWorktreePool(options: ReviewWorktreeOptions): Promise<ReviewWorktreePool>
recoverReviewWorktrees(options: RecoverReviewWorktreesOptions): Promise<RecoveredReviewWorktrees[]>
```

`ReviewAgentResult` includes the ordinary `RunResult`, writer ID, worktree,
reconciliation result when applicable, session identity, and per-agent metrics.
`firstSubmittedAt` records the first accepted submission, not a rejected attempt.
An accepted terminal submission is successful: its deliberate trailing abort does not become a stop reason or error.
Reviewer leases are bounded by `concurrency`; worktree creation and removal are
serialized per repository. Verifier worktrees do not consume a reviewer lease.

`execute` selects only the reviewer tool profile. It does not approve commands,
disable permission rules, or select a network environment. Omitting it defaults
to static/read-only execution. The command coordinator resolves this flag before
creating the runner through the shared change-trust decision.

## Writer identity and child initialization

The process entry point reads `--review-writer`, defaulting to `final`. Each
panel child instead receives an immutable closure through
`createReviewSubmitExtension({ writer, writerLimit, contextDir, outputDir })`.
All three submit tools capture that object. Concurrent children never consult
writer-related process environment state.

The internal spawn path forwards each worktree cwd, cancellation signal,
ordinary worker options, inline submission tools, and
`isolateProjectConfiguration`. Child initialization uses
`createSubagentSettingsManager` **before** creating the resource loader:

- the settings manager is rooted in the invoking session's configuration cwd;
- that exact manager is passed to `SubagentResourceLoader` and the session;
- an isolated child uses `skipPackageResolution`, explicitly replacing package
  discovery with an empty resource set. Reviewed-checkout instructions, skills,
  hooks, settings, and extensions are not loaded as agent instructions;
- selected inline review resources provide only coordinator-owned submissions,
  optional structured reconciliation, and—for executing reviewers—the ordinary
  Bash definition with generic command lifecycle ownership.

Reviewers use the standard worker permission gate. It re-reads the invoking
session's effective mode, rules, trusted configuration, and organization policy.
Default-mode approval requests use the ordinary parent prompt queue. Deny rules,
hard blocks, Plan/read-only behavior, auto/yolo behavior, and the danger setting
are identical to those of other subagents.

Coordinator-owned result submissions register as session-scoped read-only
providers. They therefore remain available in Plan without approving scripts,
writes, or any other command.

## Static and executing reviewers

An executing reviewer receives its persona's ordinary tools. Bash is Pi's
standard tool definition at the reviewer worktree cwd, wrapped by
`createCommandProcessLifecycleOperations(createLocalBashOperations())`. It uses
the invoking process environment, normal network, user caches, and installed
toolchains. There is no review-specific network wrapper, install detector,
online approval, custom command tool, headless command slot, or isolated
HOME/TMP/cache map.

Executing lenses must not run a full build or full test suite. They may write
and run focused tests, reproduction scripts, and small base/head controls within
their lens scope, recording exact commands, cwd, and outcomes in candidate
evidence. Setup/tool gaps belong in the summary rather than competing dependency
installation or full-suite troubleshooting.

A static reviewer receives exactly `read`, `grep`, and `find`, plus coordinator
submission tools. Bash, write/edit, and review-specific command tools are not
registered. Static findings state that their evidence comes from reading code.

## Worktree lifecycle and recovery

Worktrees isolate pinned files and agent edits; they are not OS containment.
Commands can affect the normal user environment allowed by standard session
permissions. Worktree Git object/admin metadata remains subject to the ordinary
worker policy and reviewed commands.

The pool writes a `review-worktrees/v1` manifest. A pending entry is persisted
**before** `git worktree add`; ready state follows only after registration and a
second manifest update. Recovery merges that manifest with Git-owned
registrations under the run directory, handles both interruption points, then:

1. removes owned worktrees;
2. clears run contents except the manifest;
3. prunes Git worktree metadata;
4. releases stage 2's snapshot ref;
5. deletes the run directory/manifest.

Normal cleanup uses the same order. A failed worktree removal or failed ref
release keeps enough state for an idempotent retry. Recovery never deletes
arbitrary paths from an unowned manifest and never changes the user's checkout,
branch, index, or stash. Generic command lifecycle cleanup terminates owned
descendants with bounded TERM/settle/KILL handling and does not signal unrelated
processes.
