# Ferment V3: replace `/ferment` with the regular Kimchi flow

> **Update:** Ferment V1, including `--ferment-oneshot` and `--init-git`, has since been removed. The rest of this note is preserved as historical research.

**Summary:** `/ferment <objective>` is the regular Kimchi flow with a few changes. The model does the whole job, as in any session:
1. A quick research gate checks that the scope is clear, and the model asks the user when it isn't.
2. The model implements.
3. The model opens the PR at the end with the built-in `open-pr` skill.

Kimchi adds only three things:
- a system-prompt nudge that says so;
- a switch from default permission mode to auto;
- after a turn in which the agent pushed or opened a PR, a check that the branch's open PR is **this run's** PR, followed by PR Watch on that exact PR (`autoFix: true`, `mode: "all"`).

Kimchi doesn't decide when the work is done. It adds no hidden turns and never ends a run with an error the model could handle. V3 works in the terminal UI and in IDE (ACP) clients. V1 stops being loaded, except behind `--ferment-oneshot`. A later PR may add recommended answers; until then a question waits for the user, as in any session.

Research snapshot: 2026-12-09. Kimchi `32a1de5de853fdc43282b03b560d5a5b53ea40cd`, pinned `@earendil-works/pi-coding-agent` **1.6.0** with `patches/@earendil-works__pi-coding-agent@1.6.0.patch`. Upstream source was read from the installed 1.6.0 package. Decisions in §2 were made by the project owner on 2026-12-09.

**Revision, 2026-12-09:** the first version of this spec had Kimchi detect completion and drive the PR:
- a git snapshot at start;
- a completion check before the run settled;
- a test for whether the model was waiting on the user;
- a hidden PR turn;
- failure notices.

Each of those produced harness errors the model could have fixed itself, such as "/ferment couldn't read the git checkout: The operation was aborted" and "Ferment couldn't open a PR". This revision removes them. The run is modelled on Claude Code's `/goal`, where an unmet goal goes back to the model, not to the user as an error. Unlike `/goal`, Kimchi adds no continuation turns.

How to read this document:

- §1 gives the requirements and the history of the previous swap.
- §2 records the design rule and the decisions, and §3 defines the terms.
- §4 lists the **verified facts** the design rests on.
- §5 is the **specification** of the swap PR, and §6 the optional follow-up.
- §7–§10 cover IDE (ACP) compatibility, edge cases, tests and review, and commands.
- §11 gives the delivery order, §12 the known gaps, and §13 what to check during implementation.

## 1. Requirements and history

### 1.1 Requirements

The goal is to replace `/ferment` with the regular flow. Acceptance criteria:

| ID | Acceptance criterion |
| --- | --- |
| AC1 | `/ferment` runs the regular flow without Ferment-specific execution logic, apart from the V3 additions below. |
| AC2 | A short system-prompt nudge makes the agent perform a quick research gate and confirm the scope is clear before starting work. |
| AC3 | A completed run automatically opens a PR. |
| AC4 | Opening the PR also starts PR Watch with automatic fixes enabled, not watch-only mode. |
| AC5 | An unanswered prompt with a default answer automatically selects that default after the configured inactivity timeout and continues the run. |
| AC6 | Existing behavior remains unchanged for prompts that do not provide a default answer. |

AC5 and AC6 are **not** in the swap PR (D22): a question waits for the user, as in any session. §6 keeps the design of an optional later PR, where "default answer" was refined into "recommended answer".

### 1.2 The previous swap

An earlier effort, "Complete the Ferment v2 → Ferment transition", planned to make `/ferment` run V2 and move V1 to `/ferment-legacy`. Git history:

| Commit | What happened |
| --- | --- |
| `383680fec` (#1902) | "make Ferment V2 the main /ferment, move V1 to /ferment-legacy". 139 files, +5024/−990. It added a legacy resource, a hint for bare V1 words, gating of Plan review "Start as ferment" and the V1 tips, an ACP palette entry for `/ferment`, and a way for a command's reply to reach plain ACP clients. |
| `080a77131` (#1968, tag `v1.46.0`) | Full revert: "After v1.44.0, /ferment prints "Error: Agent is already processing" and starts late, and /ferment-legacy does not run." |

The checked-out source reflects the revert: `/ferment` is V1, and V2 is the experimental `/ferment-v2`. Upstream throws exactly that error when a prompt is started while the agent is streaming without `streamingBehavior` (upstream `dist/core/agent-session.js` L1727-L1736, L1776-L1778). V3 therefore queues its message when the agent is busy (§5.3).


## 2. Design rule and decisions

### 2.1 The rule

**The model runs the task. Kimchi only adds context and starts PR Watch.**

- Kimchi never guesses the model's state: whether it is done, whether it is waiting on the user, or whether its work changed files.
- Kimchi never adds a turn of its own: no hidden PR turn and no continuation.
- Kimchi shows the user an error only for a cause the model cannot handle: a refusal at start (print mode, Plan mode, org policy), or PR Watch failing to start. Anything else the model can see or fix is the model's to report, in its own words.
- When a Kimchi check fails or finds nothing (a git call, a PR lookup), the run carries on unchanged, and the check runs again after the next push or PR command.

Every new error path, refusal or hidden message in a review of this feature has to justify itself against this rule (§9.3).

### 2.2 Decisions

| # | Area | Decision |
| --- | --- | --- |
| D1 | Rollout | Swap `/ferment` to V3 directly, with no interim experimental command. Delete V1 later (D3). |
| D2 | V1 | V1 is no longer loaded for `/ferment`, and there is no `/ferment-legacy`. Existing `.kimchi/ferments/` runs stay on disk and can't be resumed; the release notes say so. |
| D3 | V1 flags | V1 stays available behind `--ferment-oneshot` and `--init-git`, which the Terminal-Bench adapter uses. Consequence: V1 can't be deleted until Terminal-Bench moves off `--ferment-oneshot`. |
| D4 | Surfaces | V3 runs in the terminal UI and in IDE (ACP) clients. Print and JSON mode refuse `/ferment`. It stays off the ACP command palette (as today). |
| D5 | Command | `/ferment <objective>` starts a run. A bare `/ferment` with no active run asks what to work on, as V1 did (terminal UI; other clients show usage). A bare `/ferment` with an active run shows its status. `/ferment stop` ends the active run or discards a pending objective, like `/goal clear`. `stop` is the only reserved word; other old V1 words (`list`, `pause`, …) count as part of the objective. The objective can be anything the model can act on, including a ticket or issue link ("/ferment Implement ticket: <url>"). Kimchi never parses it. |
| D6 | Second run | A `/ferment` while a run is active or pending replaces it after a confirmation. |
| D7 | Busy agent | `/ferment` typed while the agent is mid-turn stores its objective in V3-owned pending state. The next non-aborted settle activates and sends it once; an aborted settle discards it. In an IDE (ACP) client a busy session refuses the prompt as for any other prompt ("a prompt is already in progress"). |
| D8 | Refusals | Only Plan mode ("Leave Plan mode to start a /ferment run"), print/JSON mode and org policy refuse. A folder that isn't a usable git repository is **not** refused: the model finds out during the research gate and asks the user (nudge rule 5). |
| D9 | Permission mode | Default mode switches to auto for the run and is never switched back. Auto and yolo are left unchanged. If org policy disallows auto, the session stays in default mode and Kimchi says so. |
| D10 | Esc | Esc stops the current turn, as in any session. The run stays active. |
| D11 | Nudge | Research gate, then a **scope statement**. The agent continues without waiting, and asks the user with the questionnaire tool only when something material is unclear. A question waits for the user's answer, as in any session. |
| D12 | Authorization | `/ferment` authorizes committing, pushing a feature branch and opening its PR, without asking again. It does not authorize force-pushing, merging or pushing to the default branch. Worktrees are encouraged when useful (unrelated uncommitted changes, or to keep working while the PR is watched) and documented, not required. In auto mode the permission gate accepts the run's own feature-branch push and `gh pr create` / `glab mr create` without the classifier (`publish-permission.ts`); every other shape still goes to the classifier. |
| D13 | PR creation | **The model opens the PR as part of the task**, using the built-in `open-pr` skill. Kimchi adds no PR turn. |
| D14 | End and resume | A run ends when Kimchi verifies the run's PR, the user runs `/ferment stop`, a new `/ferment` replaces it, or the session ends. Normal shutdown emits best-effort `session_ended` telemetry and appends the terminal run entry; ordinary resume has no active run, so the user reruns `/ferment`. `/reload` stays silent and restores the active run for continuity. Kimchi doesn't detect "done" or "no changes". |
| D15 | Branch | On a non-default branch that relates to the scope, work there. Otherwise create a feature branch from the up-to-date default branch, or a worktree when there are unrelated uncommitted changes. Never push the default branch. |
| D16 | Before the PR | One self-review pass over the agent's own diff; no `/review`. No proof of verification is required in the PR body. The PR opens ready for review, not as a draft. |
| D17 | Existing PR | Push to it, keep its title and body, and add one comment summarizing the run. Kimchi watches it once the push lands (`reused_existing: true`). |
| D18 | PR Watch | `mode: "all"` (CI failures plus trusted review comments) with `autoFix: true`, and no flag to change it. Typing `/ferment` counts as the explicit request that review fixes require. The limit stays at 3 repairs per grant, shared between CI and review repairs. Repair rules are unchanged, so repairs still don't reply on review threads. Merge conflicts are a documented gap. After a restart, PR Watch keeps its current rule, which is documented. |
| D19 | Telemetry | Events named like V2's (`ferment_v2.*`): `ferment_v3.started`, `ferment_v3.pr_opened`, `ferment_v3.pr_watch_started`, `ferment_v3.ended` (§5.8). ai-optimizer ingestion must map them. |
| D20 | Entry points | Plan review "Start as ferment" starts V3, with the approved plan as the objective, in every client. Onboarding "Try a /ferment workflow" asks for an objective and starts V3. |
| D21 | Docs | Rewrite `docs/ferment.md` for V3. Delete the V1 docs except a short note on `--ferment-oneshot`. Update the README and the AGENTS.md doc list. |
| D22 | Unanswered questions | Not in the swap PR. A question waits for the user, as in any session. Recommended answers that auto-select after a timeout (§6) are an optional later PR. |

## 3. Terms

**Ferment run**: The span from activation of a `/ferment <objective>` until Kimchi verifies the run's PR, the user runs `/ferment stop`, a new `/ferment` replaces it, or the session ends. While a run is active the nudge is in the system prompt and Kimchi looks for the run's PR. Ordinary resume has no active run; `/reload` preserves continuity.
_Avoid_: ferment (as a stored object), objective, V1 phase/step

**Research gate**: The agent's short, targeted look at the code, docs and tests a task touches before it edits anything.
_Avoid_: scoping flow, survey

**Scope statement**: The agent's one- or two-sentence "doing X, not Y, done when Z", written after the research gate and before edits.
_Avoid_: scope approval, plan

**Run's PR**: The open PR/MR of the branch the agent pushed during the run, whose head commit is the checkout's current commit and differs from the commit at the start of the run.
_Avoid_: the branch PR (it may predate the run), completed run, PR turn

**Publish command**: A `bash` command the agent runs that can create or update a PR: `git push`, `gh pr create`, `glab mr create`.

## 4. Verified facts

### 4.1 Current `/ferment`, V1 and V2

| Fact | Source |
| --- | --- |
| `/ferment` is registered by V1's `registerFermentCommands`. Bare `/ferment` opens an editor, then creates a draft ferment and runs scoping. | [commands.ts L1174-L1185](../../src/extensions/ferment/commands.ts#L1174-L1185), [L207-L233](../../src/extensions/ferment/commands.ts#L207-L233), [L241-L306](../../src/extensions/ferment/commands.ts#L241-L306) |
| Resource `extensions.ferment`: label "Ferment", `defaultEnabled: true`, `restartRequired: true`. | [definitions.ts L98-L105](../../src/resources/definitions.ts#L98-L105) |
| `cli.ts` binds that resource to V1, ahead of `questionnaire` ("Ferment must see raw input before prompt enrichment rewrites print-mode text"). PR Watch is registered later. | [cli.ts L1100-L1106](../../src/cli.ts#L1100-L1106), [L1167-L1170](../../src/cli.ts#L1167-L1170) |
| V1 registers `--ferment-oneshot` and `--init-git` itself. `cli.ts` scans argv for the one-shot flag (print gate, org-policy refusal). | [events.ts L295-L302](../../src/extensions/ferment/events.ts#L295-L302), [cli.ts L548-L580](../../src/cli.ts#L548-L580) |
| V1 orchestration V3 must not carry: lifecycle/phase/step/knowledge tools, continuation scheduling after `agent_end`, the planning prompt block, the one-shot envelope, the `ask_user` judge, tool profiles, worktree checks. | [index.ts L495-L542](../../src/extensions/ferment/index.ts#L495-L542), [L568-L612](../../src/extensions/ferment/index.ts#L568-L612), [events.ts L506-L629](../../src/extensions/ferment/events.ts#L506-L629), [oneshot.ts L9-L57](../../src/extensions/ferment/oneshot.ts#L9-L57), [ask-user.ts L512-L557](../../src/extensions/ferment/ask-user.ts#L512-L557), [worktree.ts](../../src/extensions/ferment/worktree.ts) |
| V1 entry points outside the command: Plan review "Start as ferment" ([permissions/index.ts L1617-L1636](../../src/extensions/permissions/index.ts#L1617-L1636), [L1804-L1880](../../src/extensions/permissions/index.ts#L1804-L1880)); onboarding picker ([session-mode-picker.ts L25-L26](../../src/extensions/onboarding/session-mode-picker.ts#L25-L26), [session-mode-startup.ts L2-L33](../../src/extensions/onboarding/session-mode-startup.ts#L2-L33)); logo tips ([logo.ts L116-L119](../../src/components/logo.ts#L116-L119)); slash hint ([slash-commands.ts L16](../../src/extensions/slash-commands.ts#L16)); Terminal-Bench (`benchmark/terminal-bench-2/src/kimchi_agent/agent.py` L82-L83, L300, L579-L580, L716). | as listed |
| V1 is imported by 18 non-test files outside its folder. Most read module-level V1 state that stays empty when V1 isn't loaded. Plan review and onboarding call V1 code directly. | `grep` over `src` |
| V2 is separate (`extensions.ferment-v2`, `defaultEnabled: false`, `/ferment-v2`) and unaffected. | [definitions.ts L295-L303](../../src/resources/definitions.ts#L295-L303), [cli.ts L1156-L1158](../../src/cli.ts#L1156-L1158) |
| Plan review shows "Start as ferment" whenever `isFermentRunnable()`. | [permissions/index.ts L1617-L1636](../../src/extensions/permissions/index.ts#L1617-L1636), [policy.ts L69](../../src/extensions/permissions/policy.ts#L69) |

### 4.2 The regular flow and its hooks (upstream 1.6.0)

- Lifecycle: prompt → `before_agent_start` (system prompt) → turns → `agent_end`. Retries, compaction and queued messages chain within the run. Then `agent_before_settle` runs: it "can append session entries and request one continuation". An aborted run skips it. `agent_settled` reports `aborted`, and work requested from it is deferred until all settled handlers finish. Sources: upstream `docs/extensions.md` L310-L336, L663-L705; `dist/core/extensions/types.d.ts` L781-L840; `dist/core/agent-session.js` L1656-L1675 (a continuation is returned to the same run loop) and L740-L750.
- Handlers run in extension load order and are awaited one at a time (`dist/core/extensions/runner.js` L826-L853). V3 registered where V1 is today runs before `pr-watch`.
- `pi.sendUserMessage(content, { deliverAs })` maps to `streamingBehavior`. Calling it while the agent streams, without that option, throws "Agent is already processing" (`dist/core/agent-session.js` L1727-L1736, L1776-L1778, L2038-L2063).
- No Kimchi code uses `agent_before_settle` today. V3 doesn't use it either: it only reads `agent_settled`, after the run has ended.
- `<done>` is not a completion signal. `isAwaitingUserAnswer(message)` is the existing conservative "the turn waits on the user" check ([continuation-nudge.ts L22-L30, L110-L127](../../src/extensions/orchestration/continuation-nudge.ts#L110-L127)).

### 4.3 System prompt

| Fact | Source |
| --- | --- |
| `createSystemPromptBlocks(pi, owner).register({ id, render })` adds session-scoped blocks to the prompt built in `before_agent_start`. V1 uses it. | [system-prompt-blocks.ts L1-L120](../../src/extensions/prompt-construction/system-prompt-blocks.ts#L1-L120), [system-prompt.ts L84](../../src/extensions/prompt-construction/system-prompt.ts#L84), [ferment/index.ts L565-L578](../../src/extensions/ferment/index.ts#L565-L578) |
| Every block must be listed in `KNOWN_REGISTRARS` as `static` or `dynamic`, or a contract test fails. | [system-prompt-stability.contract.test.ts L27-L60](../../src/extensions/prompt-construction/system-prompt-stability.contract.test.ts#L27-L60) |
| The base prompt already treats "committing, pushing the current non-default branch, and opening a PR for that branch's committed work" as follow-through needing no confirmation. | [system-prompt.ts L391-L395](../../src/extensions/prompt-construction/system-prompt.ts#L391-L395) |

### 4.4 PR creation and discovery

| Fact | Source |
| --- | --- |
| **Verified absence:** nothing in `src` creates a GitHub PR or GitLab MR. The agent does it through `bash` under the normal permission gate. `gh pr create` is not in the read-only allowlist. | `grep`; [taxonomy.ts L405-L440](../../src/extensions/permissions/taxonomy.ts#L405-L440), [remote-run/git-workflow.ts L1-L40](../../src/extensions/remote-run/git-workflow.ts#L1-L40) |
| `lookupBranchPullRequest(cwd, signal, options?)` finds the open PR/MR of the current branch on GitHub or GitLab, within a 10 s budget. It returns nothing for the default branch or a detached HEAD. | [branch-status.ts L24-L52, L80-L97](../../src/extensions/pull-request-status/branch-status.ts#L24-L52) |
| `BRANCH_PR_OBSERVED_EVENT` (`"kimchi:branch-pr-observed"`) is emitted with session/cwd scope after a lookup. A `bash` call matching a publish command (`git push`, `gh pr create`, `glab mr create`) triggers an immediate lookup. A `cd <worktree>` moves the tracked anchor. | [events.ts L3](../../src/extensions/pull-request-status/events.ts#L3), [index.ts L247, L268, L344-L366](../../src/extensions/pull-request-status/index.ts#L344-L366) |
| `repositoryIdentity` throws `unsupported` when there is no unambiguous GitHub/GitLab remote. Branch status hides routine "unsupported" warnings. | [provider-api.ts L548-L623](../../src/extensions/pull-request-status/provider-api.ts#L548-L623), [index.ts L275-L282](../../src/extensions/pull-request-status/index.ts#L275-L282) |
| Built-in skills today: `create-skill`, `dap-debugging`, `docx`, `improve`, `kimchi-tmux`, `pdf`, `pptx`, `xlsx`. None handles PRs. | `resources/skills/` |

### 4.5 PR Watch

| Fact | Source |
| --- | --- |
| `getPRWatcher(sessionManager)` returns the session's watcher. The extension registers nothing when `isPRMonitoringPermitted()` is false, which is the case for ACP clients that didn't opt into both `prMonitoring` and `backgroundRuns`. | [index.ts L15-L19, L97-L99](../../src/extensions/pr-watch/index.ts#L97-L99), [session-policy.ts L1-L12](../../src/extensions/pr-watch/session-policy.ts#L1-L12), [pr-watch.md L77-L100](../pr-watch.md) |
| `add(requests, grant, toolCtx?, signal?)` watches explicit URLs. `start(grant)` looks up the branch PR itself. Per-target errors go into `state.message`; `add` doesn't necessarily throw. | [watcher.ts L141-L162, L216-L272](../../src/extensions/pr-watch/watcher.ts#L216-L272) |
| Grant: `autoFix` (false = watch-only), `mode: "ci" \| "reviews" \| "all"`, `instructions`. The tool says "Review fixes require an explicit user request"; the docs say "Review-comment fixes always need an explicit request". | [index.ts L48-L56, L70](../../src/extensions/pr-watch/index.ts#L48-L70), [pr-watch.md L12](../pr-watch.md) |
| `grant()` throws for an untrusted checkout and sets a Plan-mode message. | [watcher.ts L274-L284](../../src/extensions/pr-watch/watcher.ts#L274-L284) |
| Repairs need: idle with no queued input, not Plan mode, a clean trusted checkout at the PR head, and a lease. Each grant allows `MAX_ATTEMPTS = 3`. Repair requests forbid force-pushing, merging, disabling CI, weakening tests, replying to reviewers and resolving threads. Trusted feedback comes from owners/members/collaborators or GitLab Developer+ authors. | [watcher.ts L26, L335-L393, L447-L466](../../src/extensions/pr-watch/watcher.ts#L335-L393), [pr-watch.md L49-L70](../pr-watch.md) |
| **Verified absence:** no merge-conflict handling. | `grep conflict\|mergeable` over `src/extensions/pr-watch`, `docs/pr-watch.md` |
| On resume, `autoFix` is restored only when the global `pr-watch.json` preference is `true`; otherwise the target shows "Monitoring resumed. Enable auto-fix to allow new repairs." | [watcher.ts L57-L87, L118-L124](../../src/extensions/pr-watch/watcher.ts#L57-L87) |
| `followCheckoutPR` asks "Enable automatic PR watching?" once per new branch PR when no preference exists. It skips already-watched URLs and never asks while busy. | [offer.ts L39-L147](../../src/extensions/pr-watch/offer.ts#L39-L147) |

### 4.6 Questions, timeouts, cancellation

| Fact | Source |
| --- | --- |
| The `questionnaire` schema has `id`, `label`, `prompt`, `type` (`single`/`multi`/`text`/`confirm`), `options`, `allowOther` and `required`. **Verified absence:** there is no default or recommended field. | [questionnaire.ts L37-L77](../../src/extensions/questionnaire/questionnaire.ts#L37-L77), [questionnaire-reducer.ts L16-L39](../../src/extensions/questionnaire/questionnaire-reducer.ts#L16-L39) |
| TUI path: `ctx.ui.custom` form through `sessionPromptQueue(...).enqueue(showForm, signal)`; the tool signal cancels the form. Non-TUI path (including ACP): `promptQuestionnaireFallback`, one question at a time, signal not passed. Print mode doesn't register the tool. | [questionnaire.ts L187-L199, L255-L274](../../src/extensions/questionnaire/questionnaire.ts#L255-L274), [questionnaire-fallback.ts L97-L230](../../src/extensions/questionnaire/questionnaire-fallback.ts#L97-L230) |
| The result text always says "user selected" / "user wrote". | [questionnaire.ts L136-L173](../../src/extensions/questionnaire/questionnaire.ts#L136-L173) |
| The form's `done` path lives in `applyEffects`; the returned component has no `dispose`. | [questionnaire-form.ts L37-L77, L309-L321](../../src/extensions/questionnaire/questionnaire-form.ts#L309-L321) |
| One prompt queue per session serializes questionnaires, permission prompts and session-message questions. An entry whose signal aborts while waiting is dropped. | [prompt-queue.ts L1-L126](../../src/extensions/permissions/prompt-queue.ts#L1-L126) |
| **Verified absence:** no user-prompt inactivity timeout exists. The 120 s `DEFAULT_INACTIVITY_TIMEOUT` is the subagent model-silence watchdog. Upstream dialogs accept `{ timeout }` (on expiry they act like Esc); ACP's `select/confirm/input` ignore it. | [agent-runner.ts L213-L216](../../src/extensions/agents/manager/agent-runner.ts#L213-L216), upstream `types.d.ts` L40-L45, [acp-ui-context.ts L221-L307](../../src/modes/acp/acp-ui-context.ts#L221-L307) |
| V1's scoping options already use `recommended: true`. | [tool-schemas.ts L218-L221](../../src/extensions/ferment/tool-schemas.ts#L218-L221) |
| Permission prompts have no default answer. | [permissions/prompts.ts](../../src/extensions/permissions/prompts.ts) |

### 4.7 Permission modes

| Fact | Source |
| --- | --- |
| `setPermissionMode(sessionId, modeState, skipNotify?)` clamps to org policy and notifies the session controller's listeners. `isModeAllowed(mode)` checks policy. | [mode-controller.ts L64-L108](../../src/extensions/permissions/mode-controller.ts#L64-L108), [policy.ts L33](../../src/extensions/permissions/policy.ts#L33) |
| The permissions extension subscribes to the controller and runs `changeMode` for local side effects. `initiatedBy: "user"` triggers `maybePersistPermissionMode`. | [permissions/index.ts L1354-L1366](../../src/extensions/permissions/index.ts#L1354-L1366) |
| On ACP, a controller mode change sends `config_option_update` (standard ACP). | [acp/server.ts L4630-L4645](../../src/modes/acp/server.ts#L4630-L4645) |
| In `yolo` mode the permission classifier doesn't run. | [permission-classifier.md L13, L72](../permission-classifier.md) |

### 4.8 ACP surfaces

| Fact | Source |
| --- | --- |
| The ACP palette is a fixed list: `bug`, `compact`, `language`, `review`, `pr-watch`, `session-messages`. `/ferment` is not listed, but typing it runs the registered command. | [acp/commands.ts L19-L58](../../src/modes/acp/commands.ts#L19-L58), upstream `agent-session.js` L1727-L1736 |
| An ACP prompt ends when `session.prompt()` resolves, which waits for every chained continuation. | [acp/server.ts L2035-L2046](../../src/modes/acp/server.ts#L2035-L2046) |
| `ctx.ui.notify` becomes `_kimchi.dev/pi_notify`, a Kimchi extension notification that plain clients may ignore. | [acp-ui-context.ts L93-L100](../../src/modes/acp/acp-ui-context.ts#L93-L100), [capabilities.ts L103](../../src/modes/acp/capabilities.ts#L103) |
| Replay skips `custom` entries except `/compact` and artifact rows, and skips every entry type other than `message`. Hidden `sendCustomMessage` output is stored as type `custom_message`, so it is not replayed. | [transcript-replay.ts L262-L292](../../src/modes/acp/transcript-replay.ts#L262-L292), upstream `session-manager.d.ts` L110 |
| Replay passes tool `details` through to `rawOutput`. | [transcript-replay.ts L92-L94, L574](../../src/modes/acp/transcript-replay.ts#L92-L94) |
| ACP plan updates rank todo scopes including V1's `ferment` and `ferment-step`. | [acp/plans.ts L27-L28](../../src/modes/acp/plans.ts#L27-L28) |

### 4.9 Telemetry and configuration

| Fact | Source |
| --- | --- |
| V1 emits `ferment.started`, `ferment.completed`, `ferment.phase.*`, `ferment.step.*`, `ferment.stalled`, `ferment.abandoned`. | [telemetry/index.ts L355, L515](../../src/extensions/telemetry/index.ts#L355) |
| The `mode` attribute ("coding"/"ferment") comes from `getSessionType`, which reads V1's `getActiveFerment()` and the V2 context. | [session-type.ts](../../src/extensions/telemetry/session-type.ts), [telemetry README](../../src/extensions/telemetry/README.md) |
| Harness settings live in `~/.config/kimchi/harness/settings.json` and are read with `readConfigSetting(key, guard)`. `kimchi config set` only writes keys in `WRITABLE_KEYS`. | [config/settings.ts L22-L34](../../src/config/settings.ts#L22-L34), [commands/config.ts L22-L57](../../src/commands/config.ts#L22-L57) |


## 5. Specification: the swap PR

### 5.1 Files

| File | Responsibility |
| --- | --- |
| `src/extensions/ferment-v3/index.ts` | Factory: command, prompt block, pending objective activation, publish-command observation, the `agent_settled` PR check, reload/tree replay, and session-end finalization. Inactive in agent workers (`isAgentWorker()`). |
| `src/extensions/ferment-v3/command.ts` | Parse `/ferment`, apply the refusals, start or replace a run. |
| `src/extensions/ferment-v3/state.ts` | Run record as a `custom` session entry (never model context). |
| `src/extensions/ferment-v3/prompt-block.ts` | The nudge (dynamic block). |
| `src/extensions/ferment-v3/pull-request.ts` | Find and verify the run's PR; start PR Watch on it. |
| `src/extensions/ferment-v3/telemetry.ts` | The four `ferment_v3.*` emits. |
| `resources/skills/open-pr/SKILL.md` | How to branch, commit, self-review, push, and open or update a PR (§5.6). |
| `src/shared/command-reply-scope.ts`, `src/shared/command-turn-tracker.ts`, `src/modes/acp/*` | Command replies reach plain ACP clients; the ACP prompt stays open while a command's queued turn runs (§7). |
| `src/cli.ts` | Bind `extensions.ferment` to V3. Load V1 only when argv has `--ferment-oneshot` or `--init-git` (§5.9). |
| `src/extensions/permissions/index.ts`, `src/extensions/onboarding/session-mode-startup.ts` | Point "Start as ferment" and onboarding at V3 (§5.7). |
| `src/components/logo.ts`, `src/extensions/slash-commands.ts`, help | V3 wording. |
| `src/extensions/telemetry/session-type.ts` | Return `"ferment"` while a V3 run is active. |
| `src/extensions/prompt-construction/system-prompt-stability.contract.test.ts` | Register the V3 block as `dynamic`. |
| `docs/ferment.md`, `README.md`, `AGENTS.md` | V3 docs (§5.10). |

There is no `completion.ts`. Nothing in V3 uses `agent_before_settle`, `isAwaitingUserAnswer`, a working-tree snapshot or `git status`.

### 5.2 Interfaces (names illustrative)

```ts
// state.ts
export const FERMENT_RUN_ENTRY = "kimchi_ferment_run"
export type FermentRunOutcome = "pr_opened" | "stopped" | "replaced" | "session_ended"
export interface FermentRun {
	id: string
	objective: string
	trigger: "command" | "plan_review" | "onboarding"
	startedAt: string
	startHead: string | null // `git rev-parse HEAD` at start; null when it can't be read
	switchedToAuto: boolean
	pullRequestUrl?: string
	outcome?: FermentRunOutcome // set when the run ends; a run without an outcome is active
}
export function currentFermentRun(sessionId: string): FermentRun | undefined
export function isFermentRunActive(sessionId: string): boolean // prompt block, telemetry session type

// command.ts: shared by /ferment, Plan review and onboarding
export function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
): Promise<{ started: true } | { started: false; reason: string }>

// pull-request.ts
export function findRunPullRequest(
	run: FermentRun,
	cwd: string, // the checkout the PR was found in (the publish command's directory, or the session directory)
	signal: AbortSignal,
): Promise<{ url: string; cwd: string; provider: "github" | "gitlab" } | undefined> // undefined on any failure
export function watchFermentPR(
	pr: { url: string; cwd: string },
	deps: { watcher: Pick<PRWatcher, "add"> | undefined; ctx: ExtensionContext; signal: AbortSignal },
): Promise<{ ok: true } | { ok: false; reason: string }>
```

The run entry shape is new and unreleased. No compatibility with entries written by earlier development builds is needed.

### 5.3 Command (`/ferment <objective>`)

Checks, in order:

1. **Agent worker:** no-op.
2. **Print or JSON mode:** refuse with "Ferment runs in the interactive terminal UI or an IDE client." It goes to stderr in print mode.
3. **`/ferment stop`** (the argument is exactly `stop`, case-insensitive, trimmed): with an active run, end it with outcome `stopped` and emit `ferment_v3.ended`; with a pending objective, discard it without telemetry. Say "Stopped the /ferment run. The session continues as normal; nothing was undone." Without either, say "No /ferment run is active." Allowed in every mode, Plan mode included. It doesn't abort the current turn (Esc does that) and doesn't touch the permission mode or PR Watch.
4. **Bare `/ferment` with an active run:** show its status and start nothing: "/ferment run active for 12 min: <objective, first 80 characters>. /ferment stop to end it." With the PR found, the run has already ended, so this never shows.
5. **Plan mode:** refuse with "Leave Plan mode to start a /ferment run."
6. **Org policy, `!isFermentRunnable()`:** refuse with the policy message.
7. **Bare `/ferment` with no active run:** ask what to work on, as V1 did. In the terminal UI, ask "🍺  What would you like to ferment?" in the editor and continue with the typed text; cancel or blank starts nothing and stays silent. In ACP clients, without an editor, or for a caller other than the user's command, show "Usage: /ferment <what to build or fix>".
8. **A run is active or pending:** ask to replace it with `ctx.ui.confirm` (ACP maps it to a permission card). On yes, end an activated run with outcome `replaced`; discard a pending objective without telemetry. On no, stop.

Every refusal and the usage text must reach the user in every client. In TUI, `ctx.ui.notify`. In ACP, the command runs inside `withCommandReplyScope`, and `acp-ui-context.ts` mirrors command-owned notifications to the standard `agent_message_chunk` update for plain clients, while keeping the existing `pi_notify`.

Then:

1. `startHead`: one `git rev-parse HEAD` in `ctx.cwd` with the normal short git timeout. On any failure it is `null`, and nothing is shown. This is the only git call at start.
2. Permission mode: if the current mode is `default` and `isModeAllowed("auto")`, call `setPermissionMode(sessionId, { mode: "auto", initiatedBy: <non-user>, source: "runtime" })`. Use a non-user initiator so the user's saved default isn't rewritten. Record `switchedToAuto`. If auto isn't allowed, say "Your organization's policy doesn't allow auto mode; /ferment will ask before pushing." Never touch `auto`, `yolo` or `plan`. Never restore afterwards (D9).
3. Append the run entry and emit `ferment_v3.started`.
4. Idle: call `pi.sendUserMessage(objective)`. Busy: store the objective in V3-owned pending state and do not call `sendUserMessage` yet. At the next non-aborted `agent_settled`, perform steps 1–3 and send the pending objective once as an ordinary idle user message. Upstream defers that work until all settled handlers finish. An aborted settle, stop, or confirmed replacement discards pending state without started/ended telemetry. There is no `message_start` text matching. Publishes from the preceding turn do not belong to the newly activated run.

The text after `/ferment` is the objective verbatim. V1 words have no special meaning (D5).

### 5.4 Nudge

A block with owner `ferment-v3`, id `ferment-run`, rendered only while the session's run is active, and registered as `dynamic` in `KNOWN_REGISTRARS`. Draft text:

> ## /ferment run
> The user started this task with /ferment and may not be watching. The task is done only when its pull request is open: don't end your turn after a local edit or commit. Stop earlier only to wait for the user's answer to a question, or when rule 5 applies. These steps take precedence over skills or habits that stop at a local commit.
> 1. Research gate: before editing, read the code, docs and tests this task touches with a few targeted reads, not a survey. If the task links to a ticket, issue or document, read it first with the tools you have; if you can't, ask the user to paste it.
> 2. Scope statement: write "Doing X, not Y, done when Z" in one or two sentences, then start. If something material is unclear, ask with the questionnaire tool.
> 3. Work on a feature branch. If the current non-default branch is unrelated to this task, branch from the up-to-date default branch. Use a git worktree when the tree has unrelated uncommitted changes.
> 4. Opening the pull request is part of this task. When the work is done, use the `open-pr` skill. /ferment already authorizes committing, pushing this feature branch and opening the PR, so don't ask for approval to do that. Never push the default branch, force-push or merge. End with the PR URL.
> 5. If you can't open a PR (not a git repository, no remote, no access), say why and ask the user what to do with the questionnaire tool.
> {Only when `getPRWatcher(ctx.sessionManager)` is undefined:} 6. PR Watch isn't available in this client: when you share the PR URL, tell the user CI and review fixes won't start automatically.

The block is the same for every run, apart from the optional rule 6. It says nothing about stopping, summaries or notifications: the model ends the task as it would in any session.

### 5.5 Finding the run's PR and starting PR Watch

**When Kimchi looks.**
- `tool_execution_start` for `bash`: if the plain command text is a publish command, set `publishSeen`; PR creation is tracked separately for `reused_existing`. The publish command's own `cd <dir>` or `git -C <dir>` (`observedCommandDirectory`, shared with `pull-request-status`) gives its directory; each bash call starts in the session directory, so a `cd` in an earlier command does not count. V3's detector matches `git push`, `git -C <dir> push`, `gh pr create` and `glab mr create`; no wrapper, heredoc, or continuation parsing.
- `agent_settled`, any outcome, aborted included: if an activated run has `publishSeen`, call `findRunPullRequest` in the directory the publish command ran in (its own `cd <dir>` or `git -C <dir>`; a publish without one keeps the previous publish's directory), then the session directory (each once). That directory may be any checkout, including a clone made when the session started outside a repository. Otherwise do nothing. An empty or failed lookup keeps the plain flag pending, so the next settle tries once again without requiring another publish command. Clear it when the run's PR is found or the run ends. Replacement and session shutdown abort an awaited lookup without moving it to the background; V3 remains ordered before PR Watch.

**What counts as the run's PR** (`findRunPullRequest`):
1. `lookupBranchPullRequest(directory, signal)` returns an open PR/MR for that checkout's current branch.
2. Its head commit equals `git rev-parse HEAD` in that directory.
3. Its head commit differs from `run.startHead` when `startHead` is not null. A PR whose head is still the commit from the start of the run predates the run's work.

Any failure returns `undefined` and Kimchi stays silent: an unsupported remote, a lookup error or timeout, no PR, a closed PR, or a head mismatch. Each later settle tries again while the pending flag remains set. Failures are logged at debug level only.

**When it's found.**
1. Record `pullRequestUrl`, end the run with outcome `pr_opened`, and emit `ferment_v3.pr_opened`. `reused_existing` is true when no `gh pr create` / `glab mr create` ran during the run.
2. `watchFermentPR` calls `watcher.add([{ url, cwd }], { autoFix: true, mode: "all", instructions: "" }, ctx, signal)`. Success requires the returned target to be `enabled && autoFix && mode === "all"`; read `state.message` for per-target errors. It never calls `start()`, never writes the global PR Watch preference, and never uses `--pr-watch`.
3. Emit `ferment_v3.pr_watch_started` with `ok`, then `ferment_v3.ended`.
4. On failure with a watcher present (an untrusted checkout, a grant error), one warning: "PR Watch couldn't start for <url>: <reason>. Run /pr-watch to retry." With no watcher (ACP without opt-in), no notice: the model already said so (nudge rule 6).

V3's `agent_settled` handler runs before `pr-watch`'s, so the "Enable automatic PR watching?" offer skips this URL (§4.5).

| Situation | Run | What the user sees |
| --- | --- | --- |
| The run's PR found, watch ok | ends `pr_opened` | The model's reply with the PR URL, plus the PR Watch row |
| The run's PR found, watch failed | ends `pr_opened` | The reply, plus one warning with the reason and `/pr-watch` |
| The run's PR found, no watcher (ACP without opt-in) | ends `pr_opened` | The reply, which says PR Watch isn't available |
| No PR yet, lookup failed, or the PR predates the run | stays active | Only what the model says |
| The model asked a question, or stopped without a PR | stays active | Only what the model says |

### 5.6 The `open-pr` skill

`resources/skills/open-pr/SKILL.md`, usable by any session ("open a PR for this"). The skill file is the source of truth; its decisions:

- **Self-contained.** The skill is the whole publishing flow: the model writes the title and body itself. Live runs showed models otherwise following a user-level PR-writing skill's evidence or approval gate and stopping before the PR.
- **Authorization up front.** Committing, pushing the feature branch, opening the PR/MR, and the one summary comment on an existing PR/MR. Everything else (default branch, force-push, merge, auto-merge, resolving threads, requesting reviewers unless the repo requires it) needs the user's approval. Naming the comment removes the deliberation live runs showed over whether it was covered.
- **Steps.** Feature branch (same rule as the nudge; a worktree when unrelated changes are present) → one self-review pass over the diff → commit in the repo's style and push → `gh pr create` / `glab mr create`, ready for review, following the repo's template and label rules; or, with a PR already open, one summary comment and an unchanged title and body.
- **Finish.** End with the PR URL and any limitation the user needs to know.

### 5.7 Other entry points

- **Plan review "Start as ferment"** ([permissions/index.ts L1617-L1636](../../src/extensions/permissions/index.ts#L1617-L1636), [L1804-L1880](../../src/extensions/permissions/index.ts#L1804-L1880)). Replace the V1 calls (`createFerment`, `defaultFermentRuntime`, tool-profile swap) with `releaseFromPlanForApproval` followed by `startFermentRun(pi, ctx, planObjective, "plan_review")`. The objective is the approved plan text or a pointer to the saved plan file. This applies in all clients. Keep the `isFermentRunnable()` gate.
- **Onboarding.** "Try a /ferment workflow" opens `ctx.ui.editor` for the objective, then calls `startFermentRun(..., "onboarding")`.
- **Logo tips, slash hint, help.** Describe V3 (`/ferment <objective>`) and remove `/ferment exit`.

### 5.8 Telemetry (D19)

| Event | Attributes |
| --- | --- |
| `ferment_v3.started` | `run_id`, `trigger` (`command`/`plan_review`/`onboarding`), `switched_to_auto` (bool), `replaced_previous` (bool) |
| `ferment_v3.pr_opened` | `run_id`, `provider` (`github`/`gitlab`), `reused_existing` (bool) |
| `ferment_v3.pr_watch_started` | `run_id`, `ok` (bool), `reason` (string, when not ok) |
| `ferment_v3.ended` | `run_id`, `outcome` (`pr_opened`/`stopped`/`replaced`/`session_ended`), `duration_ms` |

- Common attributes apply. `getSessionType` returns `"ferment"` while `isFermentRunActive`.
- Emit through the telemetry extension's existing emitter.
- `ferment_v3.ended` with `session_ended` is best effort, on session shutdown with a run active.
- Add the events to the ai-optimizer PostHog mapping using the `telemetry-event` skill, and check them end to end with `verify-posthog-events`.
- V1's `ferment.*` events keep their meaning; they are still emitted under `--ferment-oneshot`.

### 5.9 V1 behind its flags (D3)

In `cli.ts`, check raw argv (the existing `hasFermentOneshotArg` scan, extended to `--init-git`). When either flag is present, bind `extensions.ferment` to the V1 factory, as today. Otherwise bind it to V3. The two are never loaded together. The existing org-policy refusal for one-shot stays. Terminal-Bench keeps working unchanged.

### 5.10 Docs (D21)

`docs/ferment.md` is rewritten for V3:

- what `/ferment` does, and that the model runs it like any task;
- research gate and scope statement;
- the auto-mode switch;
- branches and worktrees (when a worktree helps; that a new worktree needs dependency setup);
- PR creation, the `open-pr` skill, and how Kimchi recognizes the run's PR;
- PR Watch `mode: "all"`, with the 3-repair limit and no thread replies;
- IDE clients;
- the known gaps (§12);
- a short note that `--ferment-oneshot` still runs the legacy V1.

Delete `docs/ferment-storage-schema.md` and the V1-only sections, and update `README.md` (V1 section around L158-L251) and the AGENTS.md doc list. Release notes: `/ferment` changed, V1 runs aren't resumable, and V3 switches default mode to auto.

### 5.11 Removed compared with the first version

Each of these is removed from the code, its tests and the docs:
- the working-tree snapshot and `baseline`;
- `readPublishState` and `git status` checks;
- `decideCompletion`, `isAwaitingUserAnswer` / `isParkedOnUser` and the `agent_before_settle` handler;
- the hidden PR turn (`kimchi_ferment_pr_turn`, `buildPrTurnInstruction`);
- the `working` / `opening_pr` phases;
- the `no_changes`, `no_repository` and `pr_failed` outcomes and their notices;
- `describePullRequestFailure` and `isHeadPushed`.

## 6. Specification: optional later PR (recommended answers, AC5/AC6)

Not planned for now (D22). Kept so the design isn't lost. Its decisions are D23–D28 below; the review of PR 3a found issues that a revival must address first (`.kimchi/docs/pr3a-review-triage.md` in the research worktree).

| # | Area | Decision |
| --- | --- | --- |
| D23 | Schema (approved contract) | `single`/`multi`: `recommended: true` on options (at most one for `single`). `confirm`: `recommended: "yes" \| "no"` on the question. `text`: `recommended: "<text>"` on the question. An invalid value is a tool error. |
| D24 | Answer origin (approved contract) | Each answer carries `origin: "user" \| "auto-selected"`. |
| D25 | Timeout (approved contract) | 5 minutes per question, reset by any key press, with a visible countdown. The setting is `ferment.autoAnswerTimeoutSeconds` (default 300, `0` turns it off), also settable with `kimchi config set`. |
| D26 | Partial recommendations | A form auto-submits only when every required unanswered question has a recommendation. Otherwise it waits as today. |
| D27 | Timeout wording | The result tells the model the answer was auto-selected and to stop before destructive or hard-to-reverse steps. If the agent stops, no PR is opened. |
| D28 | Decision log | Auto-selected decisions are listed in the run's final message only. The yolo-mode gap (§12) is documented. |


### 6.1 Schema (D23, approved contract)

- `single` / `multi` options gain `recommended?: boolean`. `single` allows at most one.
- `confirm` questions gain `recommended?: "yes" | "no"`. `text` questions gain `recommended?: string`.
- Validation errors are tool errors naming the question, for example "single question 'scope' marks 2 options recommended". There is no silent fallback to the first option.
- The form shows "(Recommended)" next to a marked option in every mode.
- The nudge (§5.4) gains: "When you ask, mark the answer you would choose as recommended."

### 6.2 Auto-selection (D25, D26)

- A timer is armed only when all of these hold:
  - `ctx.mode === "tui"` and not ACP (use `isAcpSessionHost()` per [acp-compat.md](../acp-compat.md) rule 10);
  - `isFermentRunActive(sessionId)`;
  - `ferment.autoAnswerTimeoutSeconds > 0` (default 300);
  - every required unanswered question has a recommendation.

  Otherwise, behavior is exactly as today (AC6).
- **Start:** inside `showForm`, which runs only when the prompt reaches the head of the session prompt queue. Time spent queued behind a permission prompt doesn't count.
- **Reset:** any key press restarts the countdown (a wrapper around the form's `handleInput`). The form shows "Auto-selecting the recommended answer in 4:59".
- **Races:** one `settled` guard. The first of user answer, Esc, tool abort or timer wins. Clear the timer in a `dispose` composed into the returned component. The outer abort is checked again before returning auto-selected answers.
- **Expiry:** resolve `{ answers, cancelled: false }` with each auto-filled answer marked `origin: "auto-selected"`. User answers carry `origin: "user"` (D24).
- **Setting:** `ferment.autoAnswerTimeoutSeconds`, read with `readConfigSetting` (positive integer or `0`) and added to `WRITABLE_KEYS` for `kimchi config set`.

### 6.3 Result text (D27)

For auto-selected answers:

> No answer within 5 min; the user may be away. Auto-selected the recommended answer for "{label}": {answer}. Continue with it, but do not take destructive or hard-to-reverse steps based on this choice (deleting data, rewriting history, changing shared infrastructure). If one is needed, stop and say what you need.

User answers keep the existing text.

### 6.4 Decision log (D28)

- The V3 run entry records each auto-selected answer: question label, chosen answer, other options, time.
- The nudge asks the model to list "Decisions made without your answer" in its reply with the PR URL.
- Nothing goes into the PR body.


## 7. IDE (ACP) compatibility

The required PR-body statement: *what does a client that opts into nothing see change?*

| Surface | Change for a plain client | Verdict |
| --- | --- | --- |
| Main turn | `/ferment X` sends X as a normal prompt, and `CommandTurnTracker` keeps that command's ACP prompt open until the turn it queued drains. A `/ferment` sent while a prompt is in progress is refused like any other prompt ("a prompt is already in progress"). There are no hidden turns. | Compatible |
| Between turns | Nothing. PR Watch starts only for clients that opted into `prMonitoring` + `backgroundRuns` (existing contract). | Compatible |
| Mode | Default → auto sends the standard `config_option_update`, the same one a user-initiated mode change sends. | Compatible, visible by design |
| Replay | The V3 run entry (`custom`) is not replayed (§4.8). Everything the user saw is ordinary assistant text and tool calls. | Compatible |
| Plan review | "Start as ferment" stays and starts V3. | Compatible |
| Plan updates | V1 todo scopes (`ferment`, `ferment-step`) no longer appear. | Compatible (content only) |
| Palette | Unchanged (D4). | Compatible |
| Command replies | Refusals, usage, status, the stop reply and the replace confirmation reach plain clients as `agent_message_chunk` / a permission card through `withCommandReplyScope`. `pi_notify` is still sent. | Compatible (standard updates only) |

`pnpm run check:acp-wire` must stay green; no wire registry entry is added.

## 8. Edge cases

| Case | Behavior |
| --- | --- |
| `/ferment` while the agent streams | Store the objective without sending it. The next non-aborted settle activates it and calls `sendUserMessage` once while idle; aborted settle discards it. Never use busy `sendUserMessage` or follow-up delivery (the #1902 regression). |
| `/ferment Implement ticket: <Jira/GitHub/GitLab URL>` | Sent verbatim. The model reads the ticket with whatever tools the session has (an MCP server, `acli`, `gh`, `web_fetch`). If it can't, it asks the user to paste it (nudge rule 1). |
| `/ferment stop` mid-turn | An activated run ends and pending state is discarded; the current turn keeps going until it finishes or the user presses Esc. A PR pushed after the stop isn't watched by /ferment. Never-activated pending work emits no telemetry. |
| `/ferment stop` with no run, or bare `/ferment` with a run | "No /ferment run is active." / the status line. Nothing starts. |
| Second `/ferment` while a run is active or pending | Confirm, then replace: an activated old run is `replaced`; pending state is discarded without telemetry. Decline → nothing changes. |
| Esc during a run | The turn stops. An activated run stays active, and a publish before Esc still gets one PR check. A pending objective is discarded. |
| Turn ends in an error | Nothing special. The run stays active. |
| The model asks a question (questionnaire or prose) | Nothing special. The question waits for the user. |
| The model finishes without changes, or decides no PR is needed | It says so. The run stays active until stopped, replaced, or session end; ordinary resume has no active run (§12). |
| Not a git repository, no commits, no remote, no `gh`/`glab` login | The run starts. The model finds out and asks the user (nudge rule 5). Kimchi shows nothing. |
| Very large repository, slow git | Start runs one `rev-parse HEAD` with a short timeout; on timeout `startHead` is `null` and the run starts. No error. |
| Dirty tree before the run | The model uses a worktree for unrelated changes (nudge rule 3). Kimchi doesn't inspect the tree. |
| Started on an unrelated non-default branch | The model branches from the up-to-date default branch (nudge + skill). |
| Branch already had an open PR at start | Its head is `startHead`, so it isn't the run's PR until the model pushes new commits. Then it is watched (`reused_existing: true`). |
| The model pushed but didn't open a PR | Lookup finds nothing; silent. The model's message says what it did. |
| Push or PR creation fails (rejected, `gh` error, no auth) | The model sees the error in its tool result and retries, fixes it, or asks. Kimchi shows nothing. |
| Unsupported remote (Bitbucket, unknown host) | The model can open the PR itself, but Kimchi can't verify it, so PR Watch doesn't start. Documented gap. |
| The model opens the PR from a worktree or a fresh clone, then `cd`s back | The lookup runs first in the directory the publish command ran in. |
| The model `cd`s with a form the parser misses | Lookup runs in the old directory, finds nothing, stays silent. The user can run `/pr-watch`. |
| Permission prompts | Default mode was switched to auto, so the classifier decides. Anything it doesn't rate `safe` prompts as usual. |
| Org policy disallows auto | Stays in default. Push and `gh pr create` prompt as usual. |
| PR Watch disabled, or ACP without opt-in | PR found, `pr_watch_started ok:false`, the model already told the user (rule 6). |
| Untrusted checkout | `grant` throws → one warning naming `/pr-watch`. |
| Plan mode when the watch starts | The grant is recorded; repairs wait for Plan mode to end. |
| Review bot nitpicks | Count against the 3-repair limit; then fixes pause until re-granted. |
| Merge conflicts on the PR | Not repaired (documented gap). |
| Restart / resume | Ordinary resume does not restore an active run; `/reload` and session-tree navigation replay it. PR Watch re-watches, but fixes need a re-grant unless the global preference is on (documented). |
| Session shutdown mid-run | Normal shutdown appends `session_ended` and emits best-effort `ferment_v3.ended`. `/reload` emits nothing and preserves reload continuity. |

## 9. Tests and review

### 9.1 Unit tests (co-located)

| Area | Cases |
| --- | --- |
| `command.test.ts` | Idle → `sendUserMessage(objective)`. Busy → store pending without sending or starting telemetry. Stop and confirmed replacement handle pending without telemetry. Print refused. Plan mode and policy refused. A failing or slow `rev-parse` → run starts with `startHead: null` and no notice. `stop` with and without a run, in Plan mode too, any case and spacing. Bare with an active run → status, no prompt. `stop now` and `Stop the flaky test` → objectives. Bare with UI → prompt, typed text is the objective. Bare with UI + cancel/blank → no run, no notice. Bare without UI → usage. Replace confirm yes/no. Default→auto switch and its policy fallback. Auto/yolo untouched. |
| `prompt-block.test.ts` | Renders only while a run is active. Rule 6 only without a watcher. Stability contract entry. |
| `pull-request.test.ts` | `findRunPullRequest`: open PR at local HEAD and past `startHead` → found. Head equals `startHead` → undefined. Head differs from local HEAD → undefined. Closed PR, lookup error, unsupported remote → undefined, no throw. `startHead: null` → any open PR at local HEAD. `watchFermentPR`: exact URL and grant; target flags checked; watcher missing; grant error; preference not written. |
| `index.test.ts` | No publish → no lookup. Empty lookup keeps `publishSeen`; the next settle retries without another publish. Found → ordered watch/end events and flag cleanup. Natural settle activates pending once; aborted settle discards it. Stop and replacement cover pending. Replacement and shutdown cancel awaited lookups. The lookup runs in the publish command's own `cd`/`git -C` directory, then the session directory; a `cd` in an earlier command is ignored. End events are emitted while the run is still active. Normal shutdown finalizes the run; ordinary resume leaves none; reload restores it. V3's watched URL is not offered again by the later PR Watch handler. |
| `state.test.ts` | Append, replace, end, replay. |

### 9.2 End-to-end with the real binary

**TUI e2e (CI):** `runKimchiSession`, a fake model, a fake `gh` on `PATH`, bare repos from `tests/e2e/tui/support/pr-watch-targets.ts`, and the PR API fakes. One workflow per test, asserting on what the user sees:

| Test | Scenario | Pass when |
| --- | --- | --- |
| `ferment-v3-opens-pr` | The model edits, commits, pushes and runs `gh pr create` | PR URL shown; PR Watch row shows auto-fix, mode all; no harness error line |
| `ferment-v3-asks-first` | The model asks a questionnaire question before editing | The form waits; after an answer the run continues to the PR |
| `ferment-v3-approval-in-prose` | The model ends a turn asking "Shall I open the PR?" | No harness message; the user answers "yes"; the PR opens and is watched |
| `ferment-v3-gh-fails-once` | The fake `gh pr create` fails once, then succeeds | The model retries; one PR watched; no harness error line |
| `ferment-v3-slow-git` | A `git` wrapper on `PATH` that sleeps past the timeout for `rev-parse` | The run starts; no error line |
| `ferment-v3-not-a-repo` | `/ferment` in a plain folder | The run starts; the model's question is shown; no harness error line |
| `ferment-v3-existing-pr` | The branch already has an open PR | Not watched before the push; watched after it; one comment |
| `ferment-v3-busy` | `/ferment` typed while a turn streams | Held until non-aborted settle, then sent once; no "Agent is already processing" |
| `ferment-v3-bare-and-stop` | Bare `/ferment`, type an objective; then bare `/ferment` again; then `/ferment stop` | Editor prompt; the typed text is the user message; the status line; the stop reply; the nudge is gone from the next request |
| `ferment-v3-regular-flow` | Any run | The objective is the user message; the nudge is in the system prompt (`wire-requests.ts`); no Ferment tools in the request |

**ACP e2e (CI):** a plain client sends `/ferment …` and gets one normal turn; a `/ferment` sent while a prompt is in progress is refused like any other prompt; usage and refusals arrive as `agent_message_chunk`; an opted-in client gets the watch started; a plain client gets no watch.

**Live runs (verify stage; not CI):** a real model (`kimi-k3.1-pro`), the real binary and the `kimchi-tmux` skill, against the throwaway repository `mszostok/kimchi-review-rig`. Run each, and save the session file and a screen capture of the end:

1. A small change from a clean default branch.
2. A dirty tree with unrelated changes.
3. A branch that already has an open PR.
4. A large repository (a clone of kimchi itself).
5. The green-theme repeat: a user skill that asks for approval before opening a PR.
6. `/ferment` while the agent is busy.
7. `/ferment Implement ticket: <link to a test issue in the rig>`: the model reads the issue and implements it.
8. A bare `/ferment`, the objective typed at the prompt, then `/ferment stop` mid-run.

Each passes when the PR URL is shown, `/pr-watch status` shows auto-fix with mode all, and the session file has no error notice from `ferment-v3`. A scenario that needed the user's help says what was asked and why.

### 9.3 Review checklist

Reviewers check the diff against §2.1, not only against this spec's wording:

- **Harness messages.** List every `notify`/`notifyUser` call, refusal, thrown error and hidden message in `src/extensions/ferment-v3/`. Each must be one of §5.3's refusals, the usage text, the replace confirmation, the auto-policy note or the PR Watch warning. Anything else is a finding.
- **Guessing.** No code reads the model's text to decide what it means, and no code inspects the working tree.
- **Turns.** No `agent_before_settle` handler, no `continue`, no hidden `custom_message` to the model.
- **Failure paths.** Every git or API call has a test where it throws or times out, and the run continues without a message.
- **Breaker scenarios:**
  - slow git and a huge tree;
  - no repository, no remote, no auth;
  - a pre-existing PR;
  - a `cd` into a worktree;
  - Esc mid-push;
  - a busy agent;
  - replace during a lookup;
  - a plain ACP client;
  - resume mid-run.
- **Evidence.** The verify stage attaches the §9.2 live-run results. A review that didn't run the binary can't approve the merge gate.

## 10. Commands

Do not run the full vitest suite on this machine; use targeted paths.

| Purpose | Command |
| --- | --- |
| V3 unit | `pnpm exec vitest run src/extensions/ferment-v3 src/shared` |
| Prompt contract | `pnpm exec vitest run src/extensions/prompt-construction/system-prompt-stability.contract.test.ts src/extensions/prompt-construction/system-prompt-blocks.test.ts` |
| PR Watch / PR status regression | `pnpm exec vitest run src/extensions/pr-watch src/extensions/pull-request-status` |
| Entry points | `pnpm exec vitest run src/extensions/permissions/index.test.ts src/extensions/onboarding src/components/logo.test.ts src/resources src/cli-args.test.ts src/extensions/telemetry` |
| ACP unit | `pnpm exec vitest run src/modes/acp/commands.test.ts src/modes/acp/transcript-replay.test.ts src/modes/acp/acp-ui-context.test.ts` |
| Types, lint, wire | `pnpm run typecheck`, `pnpm run lint`, `pnpm run check:acp-wire` |
| TUI e2e, V3 files | `pnpm run build:binary && node scripts/run-tui-e2e.js ferment-v3` |
| ACP e2e, targeted | `pnpm run build:binary && pnpm exec vitest run --config tests/e2e/acp/vitest.config.ts tests/e2e/acp/ferment-v3.test.ts tests/e2e/acp/pr-watch-capabilities.test.ts` |
| Full e2e before merge | `pnpm run test:e2e:tui`, `pnpm run test:e2e:acp` (CI) |
| One-shot smoke (V1 kept) | `pnpm run test:smoke` (existing `ferment-oneshot-exit`) |

V1 TUI scenarios that change with the swap (`ferment-*`, `todo-widget-ferment`, `org-policy-ferment-gate`, `plan-to-ferment-promo`, `plan-review-*`, `tool-surface`, `hidden-tool-guidance`, `oneshot-bypasses-dropdown`, `timings.json`, and others found by `grep -l ferment tests/e2e/tui`): delete those that test V1's `/ferment`, keep those that drive `--ferment-oneshot`, and update Plan review and onboarding scenarios to V3.

## 11. Delivery order

1. **PR 1, swap** (kimchi): everything in §5. Gate: §9.1 and §9.2 tests, the §10 commands, both e2e suites in CI, the §9.2 live runs, and the §9.3 checklist.
2. **PR 2, telemetry ingestion** (ai-optimizer): map the four `ferment_v3.*` events, then run `verify-posthog-events`. It can land before or with PR 1; events are best effort.
3. **Optional, recommended answers** (kimchi): §6, only if unanswered questions turn out to stall runs in practice.
4. **Optional, review-thread replies** (kimchi, PR Watch): let review repairs post one reply per thread with what changed or why it was declined. Applies to all PR Watch users.
5. **Later, V1 deletion:** after Terminal-Bench moves off `--ferment-oneshot`. Remove `src/extensions/ferment/`, `src/ferment/` and the flags.

## 12. Known gaps to document

- **A run without a PR stays active.** The nudge stays in the system prompt until a PR is verified, the user runs `/ferment stop`, a new `/ferment` replaces the run, or the session ends. Ordinary resume has no active run; `/reload` preserves continuity.
- **Simple publish observation.** An empty lookup retries once at each later settle while pending. The lookup tries the directory the publish command ran in (its own `cd <dir>` or `git -C <dir>`; a publish without one keeps the previous publish's directory), then the session directory; wrappers, heredocs, and continuations are not added to publish detection. Use `/pr-watch` manually when that misses a PR.
- **No nudge to finish.** If the model stops before opening the PR, nothing reminds it; the user asks it to. Revisit only if live runs show this happens.
- **Questions wait.** A question the user doesn't answer waits, as in any session.
- **Unsupported remotes:** the model may open the PR, but Kimchi can't verify it or start PR Watch.
- **Merge conflicts:** PR Watch doesn't repair them; the user resolves them.
- **Review comments:** fixed automatically, without a reply on the thread. Bot nitpicks count toward the 3-repair limit.
- **Restart:** fixes need a re-grant after a restart unless automatic PR watching is enabled globally.
- **Auto mode stays on:** `/ferment` switches default mode to auto and doesn't switch it back.
- **Worktrees:** a new worktree has no installed dependencies or ignored files (`.env`, caches); setup takes time.
- **V1 runs:** `.kimchi/ferments/` runs can't be resumed with the new `/ferment`.

## 13. To verify during implementation

- **V1. Pre-authorization wording.** Nudge rule 4 tells the model not to ask for approval before pushing and opening the PR. Check, in the green-theme live run, that it overrides a user skill that asks first. If it doesn't, report it; don't add harness logic.
- **V2. Publish directory.** Reuse `observedCommandDirectory` from `pull-request-status` on the publish command; any checkout is accepted, not only linked worktrees of the session's repository.
- **V3. Mode switch in the TUI.** Keep PR 2019's `initiatedBy` choice that doesn't persist the user's default.
- **V4. Handler order.** Confirm V3's `agent_settled` handler still runs before `pr-watch`'s offer.
- **V5. Telemetry.** Confirm the attribute names against the ingestion allowlist conventions when writing PR 2.

## 14. Sources

- Repository, at the snapshot commit: every relative link above.
- Upstream, installed 1.6.0 package, read-only: `dist/core/extensions/types.d.ts`, `dist/core/extensions/runner.js`, `dist/core/agent-session.js`, `dist/core/session-manager.d.ts`, `dist/modes/interactive/interactive-mode.js`, `dist/modes/interactive/components/extension-selector.js`, `docs/extensions.md`.
- ACP: [prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn), [tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls), [session setup](https://agentclientprotocol.com/protocol/v1/session-setup), [extensibility](https://agentclientprotocol.com/protocol/v1/extensibility), as cited in [acp-compat.md](../acp-compat.md).
