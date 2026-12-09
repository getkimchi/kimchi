# Ferment: ordinary work through PR Watch

`/ferment <objective>` runs Kimchi's ordinary coding flow with three additions: a research-and-scope prompt block, one hidden PR turn after a completed run, and PR Watch on the resulting pull request. It does not create a Ferment phase, step, worker, or tool profile.

## Start a run

```text
/ferment add passwordless login and cover its callback flow
```

The objective becomes an ordinary user message. The command works in the interactive terminal UI and IDE (ACP) clients; print and JSON modes refuse it. It stays out of the ACP command palette, although a client can send the registered slash command. Starting requires a git repository and an execution mode allowed by organization policy. Plan mode must be left first.

Use `/ferment` alone to see usage. Words such as `list`, `pause`, and `resume` have no special meaning; every non-empty argument is part of the objective.

If the agent is busy, the objective is queued as a follow-up instead of failing with `Agent is already processing`. Starting while another run is `working` or `opening_pr` asks before replacing that run. Declining keeps it unchanged.

Escape stops the current model turn normally. The run remains `working`; its next ordinary completed turn can still reach the PR turn. An error likewise leaves it active without opening a PR. Plan review's **Start as ferment** starts this same flow with the approved plan as its objective, and onboarding asks for an objective before starting it.

## Research gate and scope statement

While the run is `working`, a dynamic system-prompt block asks the agent to:

1. Read the relevant code, docs, and tests with a short research gate rather than a broad survey.
2. State “Doing X, not Y, done when Z” in one or two sentences before editing.
3. Continue without waiting for scope approval and use the questionnaire only for materially unclear decisions.
4. Stop when the work is done, with no final summary and no Inbox or other notification, so Kimchi can request the PR turn. Its reply carries the PR URL.

The block disappears when the run enters `opening_pr` or ends.

## Permission mode

Starting from `default` switches the session to `auto` with a runtime-owned mode change; it does not rewrite the user's saved default. Auto and yolo modes are left unchanged. The switch is never reversed when the run ends.

If organization policy disallows auto, the session stays in default mode and push/PR commands still use ordinary approval prompts. The same rule applies during the PR turn: auto does not bypass permissions that require confirmation.

## Branches and worktrees

The agent works on the current non-default branch when it relates to the objective. Otherwise it creates a feature branch from the up-to-date default branch. It never intentionally commits to or pushes the default branch, force-pushes, merges, or enables auto-merge.

A separate git worktree is useful when unrelated uncommitted changes are present or when you want to keep working while PR Watch handles the PR. PR discovery follows the tracked command directory into that worktree, so the settle-time lookup does not incorrectly use the session's original checkout.

A new worktree does not inherit installed dependencies, ignored `.env` files, or caches. Set it up under normal permissions before expecting its checks to pass.

## Completion and the PR turn

A completed run has an ordinary terminal assistant response, is not waiting for the user, has no pending queued input, is outside Plan mode, and changed either HEAD or the working tree since the run started. Only edits made after `/ferment` starts count: when the run starts, Kimchi records a baseline (HEAD plus SHA-256 fingerprints of the tracked diff and of untracked paths and file contents, with size and mtime for files over 1 MiB; no source text is stored), so uncommitted work already in the checkout does not make a run "complete". If the agent works in a different git worktree, any uncommitted change or moved HEAD there counts. The snapshot is bounded at 10 seconds; if it cannot be read the run refuses to start. The PR turn tells the agent not to stage pre-existing unrelated changes. Starting a run does not ask whether to include existing uncommitted changes; that is an open follow-up. Aborted and error outcomes are not completed.

With no changes, the run ends and reports **Finished without changes; no PR opened**. Otherwise Kimchi appends one hidden custom-message turn with the built-in `open-pr` skill. The skill:

1. Reviews the branch diff against the merge base once and fixes obvious mistakes or unrelated changes.
2. Commits using the repository's conventions and pushes the feature branch.
3. Opens a ready-for-review GitHub PR or GitLab MR against the default branch, following templates and documented labels.
4. For an existing open PR, preserves its title and body, pushes the branch, and adds one comment summarizing the run.
5. Replies with the PR URL and any publication or watching limitation.

The PR turn is a continuation inside the same agent run. In ACP it arrives before the originating `session/prompt` receives its stop reason. Its hidden instruction and the run's custom state entry are omitted from replay; the visible assistant answer replays normally.

If no open PR can be verified, an aborted PR turn returns to `working`. A PR turn that ends waiting on the user (for example, approving demo evidence) stays in `opening_pr`, and the PR is looked up again after the next turn. Otherwise the run ends as `pr_failed`, and the notice names the real cause: an unsupported remote, a failed lookup, a push that left no remote branch with the commits, or a pushed branch with no matching open PR (quoting the first line of the agent's last message). Open the PR yourself and then use `/pr-watch` to recover.

## PR Watch

Once an exact PR URL and checkout are known, Kimchi starts PR Watch with:

```text
autoFix: true
mode: "all"
instructions: ""
```

This grants automatic repairs for both CI failures and trusted review comments. The three-repair limit is shared between those sources. Repairs still require an idle session, no queued input, a clean trusted checkout at the PR head, an available lease, and a mode outside Plan mode. Granting a watch does not change the global PR Watch preference.

ACP clients receive the watch only when they opted into both `prMonitoring` and `backgroundRuns` during initialization. A plain client still receives the ordinary task and PR turns, with no background watch; the PR-turn answer says that automatic CI and review repairs will not start. Between turns, an unopted client receives no Ferment or PR Watch work.

## Known gaps and operational notes

- PR Watch does not repair merge conflicts; resolve them in the checkout.
- Review fixes currently do not reply on review threads or resolve them. Bot nitpicks count toward the same three-repair limit.
- After a restart, PR Watch resumes monitoring, but automatic repairs need a new grant unless automatic PR watching is enabled globally.
- Final session shutdown records `session_ended` for active V3 runs. Working runs are not resumed in this version; resumability is a follow-up.
- Auto mode remains active after the run; switch modes explicitly if you want different permissions afterward.
- Questions and recommended answers are not auto-selected by this version of Ferment; permission prompts always retain their normal behavior.
- Existing `.kimchi/ferments/` V1 runs remain on disk but cannot be resumed with the new `/ferment`.

## Legacy one-shot

Terminal-Bench can still load V1 with `--ferment-oneshot` or `--init-git`. These flags select V1 instead of V3; both extensions are never loaded together. Their behavior and telemetry are unchanged. V1 is otherwise not loaded, and there is no `/ferment-legacy` command.

## Telemetry

V3 emits `ferment.run.started`, `ferment.run.pr_opened`, `ferment.run.pr_watch_started`, and `ferment.run.ended` through the existing telemetry extension. Session events carry `session_type: "ferment"` while a V3 run is active. Legacy `ferment.*` events retain their V1 meaning under the one-shot flags.
