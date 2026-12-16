# Ferment: ordinary work through PR Watch

`/ferment <objective>` runs Kimchi's ordinary coding flow with four additions: a research-and-scope system-prompt block, a switch from default permission mode to auto, auto-mode approval of the run's own push and PR commands, and PR Watch after Kimchi verifies the run's PR. The model does the whole job, including committing, pushing, and opening the PR with the built-in `open-pr` skill. Kimchi adds no hidden turns and does not infer completion from the model's message or the working tree.

## Start, status, stop, and replacement

```text
/ferment add passwordless login and cover its callback flow
```

The objective becomes an ordinary user message verbatim. The command works in the interactive terminal UI and IDE (ACP) clients; print and JSON modes refuse it. It stays out of the ACP command palette, although a client can send the registered slash command. Plan mode and organization policy can refuse a new run. A missing or unusable git repository is not a harness refusal: the model discovers it during research and asks what to do.

Only `stop` is reserved. Words such as `list`, `pause`, and `resume` are ordinary objective text.

- Bare `/ferment` with no active run opens the objective editor in the TUI. Other clients show `Usage: /ferment <what to build or fix>`.
- Bare `/ferment` with an active run shows its elapsed time and objective.
- `/ferment stop` ends the run without undoing work, stopping the current turn, changing PR Watch, or restoring permission mode. It also discards a never-activated pending objective.
- A new objective while a run is active or pending asks before replacing it. Replacement does not undo activated work.

If the agent is busy, the objective stays in a V3-owned pending slot instead of failing with `Agent is already processing`. Nothing is sent and no run bookkeeping, `startHead`, auto-mode switch, or `ferment_v3.started` event occurs yet. At the next non-aborted settle, Kimchi activates the run and sends the objective once as an ordinary idle user message. An aborted settle discards the pending objective. Escape stops the current model turn; an already-active run remains active. Plan review's **Start as ferment** starts this same flow with the approved plan, and onboarding asks for an objective before starting it.

## Research gate and scope statement

While a run is active, its dynamic prompt block asks the agent to:

1. Read relevant code, docs, and tests with a short research gate, including linked tickets or documents when tools allow.
2. State “Doing X, not Y, done when Z” before editing, continue without waiting for scope approval, and use the questionnaire only for materially unclear decisions.
3. Work on a suitable feature branch and isolate unrelated changes in a worktree when useful.
4. Finish the task with the `open-pr` skill and the PR URL. `/ferment` authorizes committing, pushing the feature branch, and opening its PR without another approval request. It never authorizes force-pushing, merging, or pushing the default branch.
5. Explain a missing repository, remote, or access problem and ask the user what to do.

An unanswered question waits for the user just as it does in any other session. There is no timeout, recommended-answer selection, or continuation nudge in this version.

## Permission mode

Starting from `default` switches the session to `auto` with a runtime-owned mode change; it does not rewrite the user's saved default. Auto and yolo modes are left unchanged. The switch is never reversed when the run ends.

In auto mode, while a run is active, the permission gate accepts the run's own publish commands without asking the classifier: `[cd <dir> &&] git [-C <dir>] push [-u] <remote> <branch|HEAD>` when `<branch>` is the checkout's current branch and not the remote's default branch (read from `refs/remotes/<remote>/HEAD`; if that is unset, every publish goes to the classifier), and `[cd <dir> &&] gh pr create …` / `glab mr create …` on such a branch with only these flags:

- `gh pr create`: `--title`, `--body`, `--body-file`/`-F`, `--base`, `--head`/`-H`, `--label`/`-l`, `--draft`, `--fill`
- `glab mr create`: `--title`/`-t`, `--description`/`-d`, `--description-file`, `--target-branch`/`-b`, `--source-branch`/`-s`, `--label`/`-l`, `--draft`, `--fill`/`-f`, `--yes`/`-y`

`--head`/`--source-branch`, when given, must be exactly the checkout's branch (no `owner:` fork prefix). A body or description file must resolve, symlinks included, to a regular file under that checkout's `.kimchi/docs/`, which must itself be a real folder in the checkout (a symlinked `.kimchi` or `docs` is refused); `-` (stdin) and paths with `~` are refused. The run's first accepted publish binds it to that checkout and branch: later publishes from another checkout or branch go to the classifier. Nothing is bound before the first publish, so a run may publish from a fresh clone or worktree; a stopped or replaced run, a new session, and a reload start unbound. The decision is recorded as `ferment_internal`. Any other shape goes to the classifier as before: force-push, delete, a refspec, another branch, the default branch, `--all`/`--tags`, any other PR/MR flag (such as `--repo`/`-R`, `--target-project`, `--web`, `--attach`, `--template`), expansions, redirects, env prefixes, or more chained commands. Deny rules still win. The shapes live in `src/extensions/ferment-v3/publish-permission.ts`.

If organization policy disallows auto, the session stays in default mode and the model's push and PR commands still use ordinary approval prompts.

## Branches and worktrees

The agent works on the current non-default branch when it relates to the objective. Otherwise it creates a feature branch from the up-to-date default branch. It must not commit to or push the default branch, force-push, merge, or enable auto-merge.

A separate git worktree helps when unrelated uncommitted changes are present or when you want to keep working while PR Watch handles the PR. PR verification runs in the checkout the publish command named with `cd <worktree> &&` or `git -C <worktree>`. A newly created worktree has no installed dependencies, ignored `.env` files, or caches; set those up before expecting checks to pass.

## Opening and recognizing the run's PR

The `open-pr` skill tells the model to:

1. Review its own diff against the merge base once and fix obvious mistakes, debug leftovers, and unrelated changes.
2. Commit using the repository's conventions and push the feature branch without force.
3. Open a ready-for-review GitHub PR or GitLab MR against the default branch, following templates and documented labels.
4. For an existing open PR, preserve its title and body, push the branch, and add one comment summarizing the run.
5. End with the PR URL.

After a turn that ran `git push`, `gh pr create`, or `glab mr create`, Kimchi performs one awaited PR lookup at settle, including after an aborted turn. The lookup runs in the directory the publish command ran in (its own `cd <dir>` or `git -C <dir>`; a publish without one keeps the previous publish's directory), then the session directory; replacement or session shutdown cancels it. No publish command means no lookup. A found PR must:

- be open on that checkout's current branch;
- have a head commit equal to that checkout's `HEAD`; and
- differ from the run's starting `HEAD` when it was readable. This prevents a PR that predates the run from being adopted. If no starting `HEAD` was readable, any open PR at the current local head can qualify.

A missing PR, unsupported remote, closed PR, timeout, or head mismatch leaves the run active and produces no harness notice. The plain `publishSeen` flag remains pending, so the next settle performs one more lookup without requiring another publish command. The flag clears when the run's PR is found or the run ends. The model's own response remains the explanation of what happened. A model that stops without a PR likewise leaves the run active; Kimchi does not schedule a reminder or hidden PR turn.

When the exact PR is verified, the run ends as `pr_opened`. Kimchi records the URL and starts PR Watch for that URL with:

```text
autoFix: true
mode: "all"
instructions: ""
```

An existing target receives the same grant. Kimchi does not write the global PR Watch preference.

## PR Watch and IDE clients

The grant covers CI failures and trusted review comments, with a shared three-repair limit. Repairs still require an idle session, no queued input, a clean trusted checkout at the PR head, an available lease, and a mode outside Plan mode. They do not reply on review threads or resolve them.

ACP clients receive the watch only when they opted into both `prMonitoring` and `backgroundRuns` during initialization. The prompt block warns the model when watching is unavailable so its PR response can explain that limitation. Otherwise a watch failure produces one warning naming the PR and `/pr-watch` as the retry path. Between turns, an unopted client receives no Ferment or PR Watch work. Visible command replies use ordinary ACP message chunks, while the custom run entry is omitted from replay. A `/ferment` sent while an ACP prompt is in progress is refused like any other prompt; the pending slot applies to the terminal UI.

## Known gaps and operational notes

- A run without a verified PR stays active and its nudge remains in the system prompt until `/ferment stop`, replacement, PR verification, or session end.
- Kimchi does not remind a model that stopped before opening a PR; ask it to continue.
- Questions wait for the user. No recommended answers are auto-selected.
- Unsupported remotes may allow the model to open a PR but prevent Kimchi from verifying it or starting PR Watch. Use `/pr-watch` manually when appropriate.
- The lookup runs in the directory the publish command ran in (its own `cd <dir>` or `git -C <dir>`; a publish without one keeps the previous publish's directory), then the session directory. A clone or worktree works, even when the session started outside any repository. A `cd` form the parser does not understand falls back to the session directory; the lookup then finds nothing and stays silent.
- Publish detection is deliberately limited to the `git push`, `git -C <dir> push`, `gh pr create`, and `glab mr create` text forms. Wrappers such as `env … git push` do not trigger verification; use `/pr-watch` manually if needed.
- The run's starting `HEAD` is read in the session directory only. In a worktree or clone, a push that adds nothing still adopts that branch's existing open PR.
- PR Watch does not repair merge conflicts; resolve them in the checkout.
- Review fixes do not reply on threads, and bot nitpicks count toward the three-repair limit.
- Normal session shutdown finalizes the active run with best-effort `session_ended` telemetry. Ordinary resume has no active run, so start again with `/ferment`. `/reload` stays silent and restores the active run for continuity. PR Watch resumes monitoring, but automatic repairs need a new grant unless automatic PR watching is enabled globally.
- Auto mode remains active after the run.
- Legacy V1 runs cannot be resumed or migrated. Existing V1 state is retained as historical data and is not read by the current runtime.

## Telemetry

V3 emits `ferment_v3.started`, `ferment_v3.pr_opened`, `ferment_v3.pr_watch_started`, and `ferment_v3.ended` through the existing telemetry extension. Session events carry `session_type: "ferment"` while a V3 run is active. `ferment_v3.pr_opened` carries the provider's own PR URL as `pr_url`, read live, only when the effective PR-reporting choice allows it — the saved choice, overridden while the organization locks Cost to PR attribution on or off — so a Force on/Force off lock applies here as it does to PR-cost uploads. Without consent the attribute is absent and the event is unchanged.