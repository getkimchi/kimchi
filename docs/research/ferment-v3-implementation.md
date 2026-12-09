# Ferment V3: replace `/ferment` with the regular Kimchi flow

**Summary:** `/ferment <objective>` becomes an ordinary user message with three additions. First, a system-prompt nudge asks for a research gate and a scope statement. Second, when the run completes, Kimchi adds one hidden turn: the agent reviews its own diff and opens the PR, following a new built-in `open-pr` skill. Third, Kimchi starts PR Watch on that exact PR, fixing CI failures and review comments. For the run, default permission mode switches to auto. V3 works in the terminal UI and in IDE (ACP) clients. V1 stops being loaded, except behind `--ferment-oneshot`. A follow-up PR adds recommended answers: during a `/ferment` run, a question that goes unanswered for 5 minutes takes the model's recommended answer.

Research snapshot: 2026-12-09. Kimchi `32a1de5de853fdc43282b03b560d5a5b53ea40cd` (branch `feat/ferment-v3-research`), pinned `@earendil-works/pi-coding-agent` **1.6.0** with `patches/@earendil-works__pi-coding-agent@1.6.0.patch`. Upstream source was read from the main checkout's installed 1.6.0 package (its patch file is byte-identical to this worktree's). No code, tests, dependencies, Jira items, PRs or PR Watch settings were changed, and no test suite was run (this worktree has no `node_modules`). Decisions in §2 were made by the project owner on 2026-12-09.

This document merges two parallel research notes written the same day. How to read it:

- §1 gives the requirements and the history of the previous swap.
- §2 records the decisions, and §3 defines the terms.
- §4 lists the **verified facts** the design rests on.
- §5 and §6 are the **specification**: the swap PR and the follow-up PR.
- §7–§10 cover IDE (ACP) compatibility, edge cases, the mapping from criteria to tests, and the test commands.
- §11 gives the delivery order, §12 the known gaps to document, and §13 the items to verify during implementation.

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

AC5 and AC6 are delivered by the follow-up PR (§6). §2 records how "default answer" was refined into "recommended answer".

### 1.2 The previous swap

An earlier effort, "Complete the Ferment v2 → Ferment transition", planned to make `/ferment` run V2 and move V1 to `/ferment-legacy`. Git history:

| Commit | What happened |
| --- | --- |
| `383680fec` (#1902) | "make Ferment V2 the main /ferment, move V1 to /ferment-legacy". 139 files, +5024/−990. It added a legacy resource, a hint for bare V1 words, gating of Plan review "Start as ferment" and the V1 tips, an ACP palette entry for `/ferment`, and a way for a command's reply to reach plain ACP clients. |
| `080a77131` (#1968, tag `v1.46.0`) | Full revert: "After v1.44.0, /ferment prints "Error: Agent is already processing" and starts late, and /ferment-legacy does not run." |

The checked-out source reflects the revert: `/ferment` is V1, and V2 is the experimental `/ferment-v2`. Upstream throws exactly that error when a prompt is started while the agent is streaming without `streamingBehavior` (upstream `dist/core/agent-session.js` L1727-L1736, L1776-L1778). V3 therefore queues its message when the agent is busy (§5.3).

## 2. Decisions

| # | Area | Decision |
| --- | --- | --- |
| D1 | Rollout | Swap `/ferment` to V3 directly, with no interim experimental command. Recommended answers come in a follow-up PR. Delete V1 later (see D3). |
| D2 | V1 | V1 is no longer loaded for `/ferment`, and there is no `/ferment-legacy`. Existing `.kimchi/ferments/` runs stay on disk and can't be resumed; the release notes say so. |
| D3 | V1 flags | V1 stays available behind `--ferment-oneshot` and `--init-git`, which the Terminal-Bench adapter uses. Consequence: V1 can't be deleted until Terminal-Bench moves off `--ferment-oneshot`. |
| D4 | Surfaces | V3 runs in the terminal UI and in IDE (ACP) clients. Print and JSON mode refuse `/ferment`. It stays off the ACP command palette (as today). |
| D5 | Command | The only form is `/ferment <objective>`. A bare `/ferment` asks what to ferment in an input box (V1's title and placeholder); cancelling or typing nothing starts no run and shows no error. Only the terminal UI prompts; ACP and other clients keep the usage text. Old V1 words (`list`, `pause`, …) count as part of the objective. |
| D6 | Second run | A `/ferment` while a run is active replaces that run after a confirmation. |
| D7 | Busy agent | `/ferment` typed while the agent is mid-turn is queued as a follow-up. |
| D8 | Refusals | Refused in Plan mode ("Leave Plan mode to start a /ferment run"). Git never refuses a run (owner decision): without a readable checkout the run starts with no baseline and the model asks the user what to do. |
| D9 | Permission mode | Default mode switches to auto for the run and is never switched back. Auto and yolo are left unchanged. If org policy disallows auto, the session stays in default mode and Kimchi says so. |
| D10 | Esc | Esc stops the current turn, as in any session. The run stays active, and the next completion opens the PR. |
| D11 | Nudge | Research gate, then a **scope statement**. The agent continues without waiting and asks the user only when something material is unclear. |
| D12 | Authorization | `/ferment` authorizes pushing a feature branch and opening its PR. It does not authorize force-pushing, merging or pushing to the default branch. Worktrees are encouraged when useful (unrelated uncommitted changes, or to keep working while the PR is watched) and documented, not required. |
| D13 | PR creation | The extension decides when to open the PR (one hidden turn, then it verifies the PR exists and starts PR Watch). A new built-in `open-pr` skill defines how. |
| D14 | Completion | A **completed run** ended normally, isn't waiting on the user, and changed files. A run that changed nothing ends with "Finished without changes; no PR opened". |
| D15 | Branch | On a non-default branch that relates to the scope, work there. Otherwise create a feature branch from the up-to-date default branch, or a worktree when there are unrelated uncommitted changes. Never push the default branch. |
| D16 | Before the PR | One self-review pass over the agent's own diff; no `/review`. No proof of verification is required in the PR body. The PR opens ready for review, not as a draft. |
| D17 | Existing PR | Push to it, keep its title and body, and add one comment summarizing the run. |
| D18 | PR Watch | `mode: "all"` (CI failures plus trusted review comments) with `autoFix: true`, and no flag to change it. Typing `/ferment` counts as the explicit request that review fixes require. The limit stays at 3 repairs per grant, shared between CI and review repairs. Repair rules are unchanged, so repairs still don't reply on review threads (replies are a later PR). Merge conflicts are a documented gap. After a restart, PR Watch keeps its current rule, which is documented. |
| D19 | Telemetry | New events in the swap PR: `ferment.run.started`, `ferment.run.pr_opened`, `ferment.run.pr_watch_started`, `ferment.run.ended` (§5.10). This contract change was approved; ai-optimizer ingestion must map them. |
| D20 | Entry points | Plan review "Start as ferment" starts V3, with the approved plan as the objective, in every client. Onboarding "Try a /ferment workflow" asks for an objective and starts V3. |
| D21 | Docs | Rewrite `docs/ferment.md` for V3. Delete the V1 docs except a short note on `--ferment-oneshot`. Update the README and the AGENTS.md doc list. |
| D22 | Recommended answers (follow-up) | Only during `/ferment` runs, and only in the terminal UI. IDE clients are unchanged. |
| D23 | Schema (approved contract) | `single`/`multi`: `recommended: true` on options (at most one for `single`). `confirm`: `recommended: "yes" \| "no"` on the question. `text`: `recommended: "<text>"` on the question. An invalid value is a tool error. |
| D24 | Answer origin (approved contract) | Each answer carries `origin: "user" \| "auto-selected"`. |
| D25 | Timeout (approved contract) | 5 minutes per question, reset by any key press, with a visible countdown. The setting is `ferment.autoAnswerTimeoutSeconds` (default 300, `0` turns it off), also settable with `kimchi config set`. |
| D26 | Partial recommendations | A form auto-submits only when every required unanswered question has a recommendation. Otherwise it waits as today. |
| D27 | Timeout wording | The result tells the model the answer was auto-selected and to stop before destructive or hard-to-reverse steps. If the agent stops, no PR is opened. |
| D28 | Decision log | Auto-selected decisions are listed in the run's final message only. The yolo-mode gap (§12) is documented. |

## 3. Terms

**Ferment run**: The span from `/ferment <objective>` until the run ends (PR handed to PR Watch, finished without changes, or replaced), during which the nudge is active and completion opens a PR.
_Avoid_: ferment (as a stored object), objective, V1 phase/step

**Research gate**: The agent's short, targeted look at the code, docs and tests a task touches before it edits anything.
_Avoid_: scoping flow, survey

**Scope statement**: The agent's one- or two-sentence "doing X, not Y, done when Z", written after the research gate and before edits.
_Avoid_: scope approval, plan

**Completed run**: A ferment run whose last turn ended normally, isn't waiting on the user, and changed files since the run started.
_Avoid_: done, finished (unqualified)

**PR turn**: The single hidden-instruction turn Kimchi adds to a completed run, in which the agent self-reviews and opens or updates the PR.
_Avoid_: finalizer, continuation

**Recommended answer**: The option or value the model marks as its own pick when it asks a question.
_Avoid_: default answer, suggested answer

**Auto-selected answer**: A recommended answer Kimchi chose because nobody answered within the timeout.
_Avoid_: AFK mode, default, user answer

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
- No Kimchi code uses `agent_before_settle` today; V3 is its first user.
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
| `src/extensions/ferment-v3/index.ts` | Factory: command, prompt block, `agent_before_settle` / `agent_settled` handlers, PR-observation subscription, replay of the run entry on `session_start` / `session_tree`. Inactive in agent workers (`isAgentWorker()`). |
| `src/extensions/ferment-v3/command.ts` | Parse `/ferment`, apply the guards, start or replace a run. |
| `src/extensions/ferment-v3/state.ts` | Run record as a `custom` session entry (never model context). |
| `src/extensions/ferment-v3/prompt-block.ts` | The nudge (dynamic block). |
| `src/extensions/ferment-v3/completion.ts` | Pure completion decision plus a small git probe. |
| `src/extensions/ferment-v3/pull-request.ts` | PR-turn instruction, PR verification, PR Watch start. |
| `src/extensions/ferment-v3/telemetry.ts` | The four `ferment.run.*` emits. |
| `resources/skills/open-pr/SKILL.md` | How to branch, commit, self-review, push, and open or update a PR (§5.7). |
| `src/cli.ts` | Bind `extensions.ferment` to V3. Load V1 only when argv has `--ferment-oneshot` or `--init-git` (§5.9). |
| `src/extensions/permissions/index.ts`, `src/extensions/onboarding/session-mode-startup.ts` | Point "Start as ferment" and onboarding at V3 (§5.8). |
| `src/components/logo.ts`, `src/extensions/slash-commands.ts`, help | V3 wording. |
| `src/extensions/telemetry/session-type.ts` | Return `"ferment"` while a V3 run is active. |
| `src/extensions/prompt-construction/system-prompt-stability.contract.test.ts` | Register the V3 block as `dynamic`. |
| `docs/ferment.md`, `README.md`, `AGENTS.md` | V3 docs (§5.11). |

### 5.2 Interfaces (names illustrative)

```ts
// state.ts
export const FERMENT_RUN_ENTRY = "kimchi_ferment_run"
export type FermentRunPhase = "working" | "opening_pr" | "ended"
export type FermentRunOutcome = "pr_opened" | "no_changes" | "no_repository" | "pr_failed" | "replaced" | "session_ended"
export interface FermentRun {
	id: string
	objective: string
	trigger: "command" | "plan_review" | "onboarding"
	startedAt: string
	baseline: { head: string; branch: string | null; root: string } | null // null: the checkout could not be read at start (D8); old files also carry a `fingerprint`, ignored
	phase: FermentRunPhase
	switchedToAuto: boolean
	pullRequestUrl?: string
	outcome?: FermentRunOutcome
}
export function latestFermentRun(entries: readonly SessionEntry[]): FermentRun | undefined
export function isFermentRunActive(sessionId: string): boolean // used by the prompt block and telemetry

// command.ts — shared by /ferment, Plan review and onboarding
export function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
): Promise<{ started: true } | { started: false; reason: string }>

// completion.ts
export type CompletionDecision =
	| { kind: "complete" }
	| { kind: "no_changes" }
	| { kind: "skip"; reason: "not_completed" | "awaiting_user" | "pending_input" | "plan_mode" }
export function decideCompletion(input: {
	outcome: "completed" | "aborted" | "error"
	lastAssistant: AssistantMessage | undefined
	planMode: boolean
	pendingInput: boolean
	hasWork: boolean // from readPublishState
}): CompletionDecision
export function readPublishState(cwd: string, baseline: FermentRun["baseline"], signal: AbortSignal): Promise<PublishState> // publish | nothing | no_repository | status_timeout | unreadable

// pull-request.ts
export function buildPrTurnInstruction(run: FermentRun, opts: { prWatchAvailable: boolean }): string
export function watchFermentPR(
	run: FermentRun,
	pr: { url: string; cwd: string },
	deps: { watcher: Pick<PRWatcher, "add"> | undefined; ctx: ExtensionContext; signal: AbortSignal },
): Promise<{ ok: true } | { ok: false; reason: string }>
```

### 5.3 Command (`/ferment <objective>`)

The guards run in this order:

1. **Agent worker:** no-op.
2. **Print or JSON mode:** refuse with "Ferment runs in the interactive terminal UI or an IDE client." It goes to stderr in print mode.
3. **Empty objective:** after the worker, print/json, Plan mode and org-policy checks, in the terminal UI, ask "🍺  What would you like to ferment?" in the editor and continue as if the text had followed `/ferment`; cancel or blank start nothing and stay silent. In ACP clients (which may not support dialogs, and the extension cannot tell), without an editor, or for a caller other than the user's command, show "Usage: /ferment <what to build or fix>".
4. **Plan mode:** refuse with "Leave Plan mode to start a /ferment run."
5. **Org policy, `!isFermentRunnable()`:** refuse with the policy message.
6. **No readable git checkout** (not a repository, no commits yet, a timeout, any other git error): not a refusal. The run starts with `baseline: null` and the prompt block adds a rule telling the model to ask the user (initialize a repository, switch directory, or carry on without a PR).
7. **A run is `working` or `opening_pr`:** ask "Replace the active /ferment run?" with `ctx.ui.confirm` (ACP maps it to a permission card). On yes, end the old run with outcome `replaced`. On no, stop.

Every refusal and the usage text must reach the user in every client. In TUI, `ctx.ui.notify`. In ACP, the command runs inside `withCommandReplyScope`, and `acp-ui-context.ts` mirrors command-owned notifications to the standard `agent_message_chunk` update for plain clients while retaining the existing `pi_notify`. This adds no capability or wire surface.

Then:

1. Capture the baseline from `git rev-parse --show-toplevel`, `git rev-parse HEAD` and `git symbolic-ref --short -q HEAD`, with the normal short git timeout: `{ head, branch, root }`. There is no working-tree snapshot, no `git status` and no untracked-file hashing at start, so a large checkout cannot make the start fail. If any call fails the baseline is `null` and the run starts anyway. **Accepted limitation (owner decision):** changes that were uncommitted before the run count as work, so a run started in a dirty tree may reach the open-pr turn even if the agent changed nothing. Rule 3 of the prompt block (use a worktree when the tree has unrelated changes) and the open-pr self-review are the guard.
2. Permission mode: if the current mode is `default` and `isModeAllowed("auto")`, call `setPermissionMode(sessionId, { mode: "auto", initiatedBy: <non-user>, source: "runtime" })`. Use a non-user initiator so the user's saved default isn't rewritten; check the exact field values against [mode.ts](../../src/extensions/permissions/mode.ts). Record `switchedToAuto`. If auto isn't allowed, say "Your organization's policy doesn't allow auto mode; /ferment will ask before pushing." Never touch `auto`, `yolo` or `plan`. Never restore afterwards (D9).
3. Append the run entry with `phase: "working"`, and emit `ferment.run.started`.
4. `pi.sendUserMessage(objective, ctx.isIdle() ? undefined : { deliverAs: "followUp" })`. This is the fix for the #1902 regression.

The text after `/ferment` is the objective verbatim. V1 words have no special meaning (D5).

### 5.4 Nudge (AC2)

A block with owner `ferment-v3`, id `ferment-run`, rendered only while the session's run is `working`, and registered as `dynamic` in `KNOWN_REGISTRARS`. Draft, about 90 words:

> ## /ferment run
> The user started this task with /ferment and may not be watching.
> 1. Research gate: before editing, read the code, docs and tests this task touches with a few targeted reads, not a survey.
> 2. Scope statement: write "Doing X, not Y, done when Z" in one or two sentences, then start. Ask with the questionnaire tool only when something material is unclear.
> 3. Work on a feature branch. If the current non-default branch is unrelated to this task, branch from the up-to-date default branch. Use a git worktree when the tree has unrelated uncommitted changes.
> (Only when the baseline is `null`, a new rule 4: "If this folder isn't a git repository, or the repository can't be used, ask the user with the questionnaire tool what to do: initialize a repository here, switch to the right directory, or carry on without a PR." The handoff below then becomes rule 5.)
> 4. When the work is done, stop: write no final summary or wrap-up, and send no Inbox message or other notification. Kimchi will ask you to open the PR next, and that reply carries the PR URL.

The follow-up PR adds a sentence about marking recommended answers (§6).

### 5.5 Completion and the PR turn (AC3)

In `agent_before_settle`, only for a `working` run:

1. Run `readPublishState` for every run, from the anchored cwd. Not a repository or no commits → `no_repository`. Otherwise there is work when any of these holds, checked cheapest first and stopping at the first hit: (a) the baseline exists and HEAD moved; (b) the current branch is not the default branch and has commits ahead of it (`rev-list --count <default>..HEAD`); (c) `git status --porcelain` is non-empty (run only when a and b are false, limited to 10 s). A hit on (a) or (b) opens the PR turn even if (c) would time out. If (c) times out with nothing else found, or a cheap git call fails, the result is `status_timeout` or `unreadable`. `no_repository` is never used for a timeout.
2. Run `decideCompletion`:
   - `outcome !== "completed"` → skip. This covers error; aborts don't reach this hook.
   - The last assistant message doesn't have `stopReason: "stop"`, or it matches `isAwaitingUserAnswer` → skip (`awaiting_user`).
   - Pending queued input → skip.
   - Plan mode → skip.
   - No work → `no_changes`.
   - Otherwise → `complete`.
3. `no_changes`: end the run with outcome `no_changes`, or `no_repository` when there is no repository. The settled handler emits `ferment.run.ended` and one notice: the plain "no changes" one, "No git repository, so /ferment didn't open a PR.", "/ferment couldn't check for uncommitted changes, so it didn't open a PR." (`status_timeout`) or "/ferment couldn't read the git repository, so it didn't open a PR." (`unreadable`; both of these end as `no_changes`).
4. `complete`: return `{ entries: [...event.entries, runEntry({ phase: "opening_pr" }), prTurnMessage], continue: true }`. `prTurnMessage` is a hidden `custom_message` (`display: false`) with the text from `buildPrTurnInstruction`.

`prWatchAvailable` is `getPRWatcher(ctx.sessionManager) !== undefined`. Draft instruction:

> The /ferment task is complete. Use the `open-pr` skill now: review your own diff once and fix obvious problems, then commit, push this feature branch and open a pull request ready for review (or, if this branch already has an open PR, push to it and add one comment summarizing this run). Never push the default branch, force-push or merge. Reply with the PR URL. {If !prWatchAvailable: "Tell the user that PR Watch isn't available in this client, so CI and review fixes won't start automatically."}

The continuation runs inside the same run, so the ACP prompt stays open until it finishes (§4.8).

### 5.6 Verifying the PR and starting PR Watch (AC4)

**Detection.**
- While the run is `opening_pr`, V3 listens for `BRANCH_PR_OBSERVED_EVENT` filtered to its session id. The event follows a `cd` into a worktree (§4.4), so it covers worktree runs. A session-cwd lookup would not.
- On `agent_settled` for an `opening_pr` run with no observation yet, V3 calls `lookupBranchPullRequest` once for the tracked anchor cwd. Use the anchor `pull-request-status` keeps, not `ctx.cwd` (§13, V2).
- The first open PR found wins.

**Watch.**
- `watchFermentPR` calls `watcher.add([{ url, cwd }], { autoFix: true, mode: "all", instructions: "" }, ctx, signal)`.
- Success requires the returned target to be `enabled && autoFix && mode === "all"`. Read `state.message` for per-target errors.
- It never calls `start()`, never writes the global PR Watch preference, and never uses `--pr-watch`.
- V3's handler runs before `pr-watch`'s, so the "Enable automatic PR watching?" offer skips this URL (§4.5).

**Outcome.**

| Situation | Run outcome | `ferment.run.pr_watch_started` | What the user sees |
| --- | --- | --- | --- |
| PR found, watch ok | `pr_opened` | `ok: true` | The agent's reply (PR URL) plus the PR Watch row |
| PR found, watcher missing or failed (untrusted checkout, ACP without opt-in) | `pr_opened` | `ok: false, reason` | For ACP without opt-in, the reply already says so (§5.5). Otherwise a notice with the reason, plus "/pr-watch to retry". |
| No PR found, aborted | Back to `working` | — | Nothing. The next completion asks again. |
| No PR found, the agent waits on the user (`isAwaitingUserAnswer`) | Stay `opening_pr`; check again at the next settle | — | The agent's question |
| PR turn ended waiting on the user (V3 awaiting-answer check) | stays `opening_pr` | — | No notice; the PR is looked up again after the next turn. |
| No PR found otherwise | `pr_failed` | — | A notice naming the real cause: unsupported remote, failed lookup, push left no remote branch with the commits, or pushed but no open PR (quotes the first line of the agent's last message), plus "open the PR yourself, then /pr-watch". |

Emit `ferment.run.pr_opened` when the PR is first found, and `ferment.run.ended` when the run ends. The nudge stops rendering once the run leaves `working`.

### 5.7 The `open-pr` skill

`resources/skills/open-pr/SKILL.md`, usable by any session ("open a PR for this"). Contents:

- **Branch.** Same rule as the nudge. Never commit to the default branch.
- **Self-review.** Read `git diff` against the merge base once. Fix obvious mistakes, debug leftovers and unrelated changes.
- **Commit.** Conventional message, matching the repo's history.
- **Push.** `git push -u origin <branch>`. No force-push.
- **Provider.** `gh pr create` for GitHub, `glab mr create` for GitLab. Base is the default branch. Ready for review, not a draft.
- **Title and body.** Follow the repo's PR template when one exists (`.github/pull_request_template.md` or similar), plus repo-documented labels (for example the AGENTS.md label table). Summarize what changed and why.
- **Existing PR.** If the branch has an open PR, push and add one comment summarizing the change, without editing its title or body.
- **Never.** Merge, enable auto-merge, or request reviewers unless the repo's docs say to.

### 5.8 Other entry points

- **Plan review "Start as ferment"** ([permissions/index.ts L1617-L1636](../../src/extensions/permissions/index.ts#L1617-L1636), [L1804-L1880](../../src/extensions/permissions/index.ts#L1804-L1880)). Replace the V1 calls (`createFerment`, `defaultFermentRuntime`, tool-profile swap) with `releaseFromPlanForApproval` followed by `startFermentRun(pi, ctx, planObjective, "plan_review")`. The objective is the approved plan text or a pointer to the saved plan file. This applies in all clients. Keep the `isFermentRunnable()` gate.
- **Onboarding.** "Try a /ferment workflow" opens `ctx.ui.editor` for the objective, then calls `startFermentRun(..., "onboarding")`.
- **Logo tips, slash hint, help.** Describe V3 (`/ferment <objective>`) and remove `/ferment exit`.

### 5.9 V1 behind its flags (D3)

In `cli.ts`, check raw argv (the existing `hasFermentOneshotArg` scan, extended to `--init-git`). When either flag is present, bind `extensions.ferment` to the V1 factory, as today. Otherwise bind it to V3. The two are never loaded together. The existing org-policy refusal for one-shot stays. Terminal-Bench keeps working unchanged.

### 5.10 Telemetry (D19, approved contract)

| Event | Attributes |
| --- | --- |
| `ferment.run.started` | `run_id`, `trigger` (`command`/`plan_review`/`onboarding`), `switched_to_auto` (bool), `replaced_previous` (bool) |
| `ferment.run.pr_opened` | `run_id`, `provider` (`github`/`gitlab`), `reused_existing` (bool) |
| `ferment.run.pr_watch_started` | `run_id`, `ok` (bool), `reason` (string, when not ok) |
| `ferment.run.ended` | `run_id`, `outcome` (`pr_opened`/`no_changes`/`no_repository`/`pr_failed`/`replaced`/`session_ended`; `no_repository` is additive: the run ended with no repository or no commits), `duration_ms` |

- Common attributes apply. `getSessionType` returns `"ferment"` while `isFermentRunActive`.
- Emit through the telemetry extension's existing emitter.
- Add the events to the ai-optimizer PostHog mapping using the `telemetry-event` skill, and check them end to end with `verify-posthog-events`.
- V1's `ferment.*` events keep their meaning; they are still emitted under `--ferment-oneshot`.

### 5.11 Docs (D21)

`docs/ferment.md` is rewritten for V3:

- what `/ferment` does;
- research gate and scope statement;
- the auto-mode switch;
- branches and worktrees (when a worktree helps; that a new worktree needs dependency setup);
- PR creation and the `open-pr` skill;
- PR Watch `mode: "all"`, with the 3-repair limit and no thread replies;
- IDE clients;
- the known gaps (§12);
- a short note that `--ferment-oneshot` still runs the legacy V1.

Delete `docs/ferment-storage-schema.md` and the V1-only sections, and update `README.md` (V1 section around L158-L251) and the AGENTS.md doc list. Release notes: `/ferment` changed, V1 runs aren't resumable, and V3 switches default mode to auto.

## 6. Specification: the follow-up PR (recommended answers, AC5/AC6)

### 6.1 Schema (D23, approved contract)

- `single` / `multi` options gain `recommended?: boolean`. `single` allows at most one.
- `confirm` questions gain `recommended?: "yes" | "no"`. `text` questions gain `recommended?: string`.
- Validation errors are tool errors naming the question, for example "single question 'scope' marks 2 options recommended". There is no silent fallback to the first option.
- The form shows "(Recommended)" next to a marked option in every mode.
- The nudge (§5.4) gains: "When you ask, mark the answer you would choose as recommended."

### 6.2 Auto-selection (D22, D25, D26)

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

User answers keep the existing text. Because the agent's stop message waits on the user, the completion check skips and no PR opens (§5.5).

### 6.4 Decision log (D28)

- The V3 run entry records each auto-selected answer: question label, chosen answer, other options, time.
- When the run ends, the notice lists "Decisions made without your answer".
- The PR-turn instruction asks the agent to repeat that list in its final reply.
- Nothing goes into the PR body.

## 7. IDE (ACP) compatibility

The required PR-body statement: *what does a client that opts into nothing see change?*

| Surface | Change for a plain client | Verdict |
| --- | --- | --- |
| Main turn | `/ferment X` sends X as a normal prompt. After completion, one extra turn (the PR turn) happens **inside the same `session/prompt`**, before its `StopReason` (§4.8). | Compatible. No out-of-turn work. |
| Between turns | Nothing. The PR Watch start happens only for clients that opted into `prMonitoring` + `backgroundRuns` (existing contract). | Compatible |
| Mode | Default → auto sends the standard `config_option_update`, the same one a user-initiated mode change sends. | Compatible, visible by design |
| Replay | The V3 run entry (`custom`) and the hidden PR instruction (`custom_message`) are not replayed (§4.8). The agent's visible PR-turn reply replays as ordinary assistant text. | Compatible |
| Tool payloads | Follow-up PR: questionnaire calls may carry `recommended`, as written by the agent (`rawInput`), and answers carry `origin` inside `rawOutput.details`. Auto-selection never happens on ACP. | Compatible (additive, opaque per spec) |
| Plan review | "Start as ferment" stays and starts V3. | Compatible |
| Plan updates | V1 todo scopes (`ferment`, `ferment-step`) no longer appear. | Compatible (content only) |
| Palette | Unchanged (D4). | Compatible |
| Command replies | Refusals and usage go through `ctx.ui.notify` and are invisible to plain clients. | **Open: §13, V1** |

`pnpm run check:acp-wire` must stay green; no wire registry entry is added.

## 8. Edge cases

| Case | Behavior |
| --- | --- |
| `/ferment` while the agent streams | Queued with `deliverAs: "followUp"`. Never a bare `sendUserMessage` (the #1902 regression). |
| Second `/ferment` while a run is active | Confirm, then replace: old run `replaced`, new run starts. Decline → nothing changes. |
| Esc during a run | The turn stops (aborted → no PR turn). The run stays `working`; the next prompt continues it. |
| Turn ends in an error | `outcome: "error"` → no PR turn; the run stays `working`. |
| The agent stops to ask in prose | `isAwaitingUserAnswer` → no PR turn. It's a heuristic: a final summary containing `?` delays the PR to a later settle (§13, V4). |
| Finished without changes | Run ends `no_changes` with a notice. |
| Plan mode | Refused at start. If the user enters Plan mode mid-run, completion is skipped until they leave it. |
| Not a git repository, or an unreadable checkout | Runs with no baseline; completion re-checks the repository (see above). |
| Dirty tree before the run | Counts as work (accepted limitation, §5.3 step 1). A no-op run may reach the open-pr turn; the worktree rule and the open-pr self-review are the guard. |
| Started on an unrelated non-default branch | The agent branches from the up-to-date default branch (nudge + skill). |
| Unrelated uncommitted changes | The agent uses a worktree. PR detection follows the `cd` (§5.6). The new worktree may need a dependency install under normal permissions. |
| Default branch or detached HEAD at PR time | The skill creates a branch. If the agent doesn't, the lookup finds nothing → `pr_failed` with a notice. |
| Branch already has an open PR | Push plus one summary comment. The lookup finds it, and it's watched (`reused_existing: true`). |
| Push or PR creation fails (rejected, `gh` error, no auth) | No PR found → `pr_failed` with the reason. No retry loop. |
| Unsupported remote (none, Bitbucket, unknown host) | `repositoryIdentity` → `unsupported` → `pr_failed`, with a notice naming the remote problem. |
| Permission prompts during the PR turn | Default mode was switched to auto, so the classifier decides. In `auto`, anything it doesn't rate `safe` prompts as usual. Permission prompts never auto-answer. |
| Org policy disallows auto | Stays in default. Push and `gh pr create` prompt as usual. |
| PR Watch disabled, or ACP without opt-in | PR opened, `pr_watch_started ok:false`. On ACP the agent's reply says so. |
| Untrusted checkout | `grant` throws → `ok:false` with a notice. |
| Plan mode when the watch starts | The grant is recorded; repairs wait for Plan mode to end. |
| Review bot nitpicks | Count against the 3-repair limit; then fixes pause until re-granted. |
| Merge conflicts on the PR | Not repaired (documented gap). |
| Restart / resume | The run entry replays. PR Watch re-watches, but fixes need a re-grant unless the global preference is on (documented). |
| Session shutdown mid-run | `ferment.run.ended` with `session_ended`, best effort. |
| Follow-up PR: question without a recommendation | Waits as today. |
| Follow-up PR: user answers at expiry | One settled guard; whichever lands first wins. |
| Follow-up PR: abort vs timer | Abort wins; it is checked again before returning auto-selected answers. |
| Follow-up PR: several queued prompts | Each starts its own countdown when shown. Permission prompts never count down. |

## 9. Acceptance criteria → implementation → tests

| AC | Implementation | Unit tests (co-located) | E2E |
| --- | --- | --- | --- |
| AC1 | `command.ts`: objective sent as a plain user message; no tools or tool profile | `command.test.ts`: idle → `sendUserMessage(objective)`; streaming → `deliverAs: "followUp"`; print refused; Plan mode and policy refused; non-git, no commits and timeout start a run with `baseline: null`; bare with UI → prompt, typed text is the objective; bare with UI + cancel/blank → no run, no notice; bare without UI → usage; Plan mode or policy refusal → no prompt opened; replace confirm yes/no; default→auto switch and its policy fallback; auto/yolo untouched | TUI `ferment-v3-regular-flow`: the objective appears as the user message and no Ferment tools appear in the request. ACP `ferment-v3.test.ts`: a plain client sends `/ferment …` and gets one normal turn. |
| AC2 | `prompt-block.ts` | `prompt-block.test.ts` (renders only while `working`); stability contract entry | TUI: `wire-requests.ts` shows the nudge in the system prompt after `/ferment`, and not in a normal prompt |
| AC3 | `agent_before_settle` → `decideCompletion` → PR turn; `open-pr` skill | `completion.test.ts` decision table; `index.test.ts`: continuation requested once, run → `opening_pr`, `no_changes` ends the run | TUI `ferment-v3-opens-pr`: scripted edit, hidden PR turn, fake `gh pr create`, PR found via fixture. ACP: the PR turn arrives before the prompt's `StopReason`. |
| AC4 | `watchFermentPR` with `{ autoFix: true, mode: "all" }` | `pull-request.test.ts`: exact URL and grant; target flags checked; existing PR; watcher missing; grant error; preference not written; offer not shown | TUI: the PR Watch row shows auto-fix for all. ACP opted in: watch starts. ACP plain: no watch, and the reply says so. |
| AC5 | §6 (follow-up PR) | `questionnaire.test.ts` with fake timers: expiry → auto-selected with `origin`; key resets; answer, Esc and abort win; queued prompt counts only once shown; validation errors | TUI `ferment-v3-recommended-answer`: 1 s timeout setting, run continues with the recommendation |
| AC6 | §6.2 arming conditions | No recommendation, partial recommendations, outside a run, ACP → no timer; result text unchanged | TUI `ferment-v3-no-recommendation`: form still open after the timeout |

## 10. Commands

Do not run the full vitest suite on this machine; use targeted paths. Install dependencies only in the implementation worktree.

| Purpose | Command |
| --- | --- |
| V3 unit | `pnpm exec vitest run src/extensions/ferment-v3` |
| Questionnaire unit (follow-up) | `pnpm exec vitest run src/extensions/questionnaire` |
| Prompt contract | `pnpm exec vitest run src/extensions/prompt-construction/system-prompt-stability.contract.test.ts src/extensions/prompt-construction/system-prompt-blocks.test.ts` |
| PR Watch / PR status regression | `pnpm exec vitest run src/extensions/pr-watch src/extensions/pull-request-status` |
| Entry points | `pnpm exec vitest run src/extensions/permissions/index.test.ts src/extensions/onboarding src/components/logo.test.ts src/resources src/cli-args.test.ts src/extensions/telemetry` |
| ACP unit | `pnpm exec vitest run src/modes/acp/commands.test.ts src/modes/acp/transcript-replay.test.ts` |
| Types, lint, wire | `pnpm run typecheck`, `pnpm run lint`, `pnpm run check:acp-wire` |
| TUI e2e, one file | `pnpm run build:binary && node scripts/run-tui-e2e.js ferment-v3-opens-pr` |
| ACP e2e, targeted | `pnpm run build:binary && pnpm exec vitest run --config tests/e2e/acp/vitest.config.ts tests/e2e/acp/ferment-v3.test.ts tests/e2e/acp/pr-watch-capabilities.test.ts` |
| Full e2e before merge | `pnpm run test:e2e:tui`, `pnpm run test:e2e:acp` |
| One-shot smoke (V1 kept) | `pnpm run test:smoke` (existing `ferment-oneshot-exit`) |

Fixtures to reuse:
- PR API fakes: `tests/e2e/fixtures/pr-watch-github-api.js` and `pr-watch-gitlab-api.js`, plus bare repos from `tests/e2e/tui/support/pr-watch-targets.ts` ([pr-watch.test.ts L15-L60](../../tests/e2e/tui/pr-watch.test.ts#L15-L60)).
- A fake `gh` on `PATH` ([review-command.test.ts L33-L48](../../tests/e2e/acp/review-command.test.ts#L33-L48)).
- `wire-requests.ts`.
- `src/extensions/__mocks__/` for `ctx` and `pi`.

V1 TUI scenarios that change with the swap (`ferment-*`, `todo-widget-ferment`, `org-policy-ferment-gate`, `plan-to-ferment-promo`, `plan-review-*`, `tool-surface`, `hidden-tool-guidance`, `oneshot-bypasses-dropdown`, `timings.json`, and others found by `grep -l ferment tests/e2e/tui`): delete those that test V1's `/ferment`, keep those that drive `--ferment-oneshot`, and update Plan review and onboarding scenarios to V3.

**Manual smoke**, using the `kimchi-tmux` skill. Run it only in a throwaway GitHub repository, with the owner's approval, because it pushes, opens a PR and starts PR Watch:
1. `pnpm run build:binary`; set `KIMCHI_BINARY`.
2. Start in default mode.
3. Run `/ferment <small change>`.
4. Check the research gate, the scope statement and the switch to auto.
5. Check the PR turn: self-review, then the PR opens ready for review.
6. Check `/pr-watch status` shows auto-fix with mode all.
7. Push a failing test to see a CI repair.
8. Repeat `/ferment` while the agent is busy: it's queued, with no "already processing" error.
9. Repeat on a branch that already has a PR: push plus one comment.

## 11. Delivery order

1. **PR 1, swap** (kimchi): everything in §5. Gate: §9 AC1–AC4 tests, the §10 commands, both e2e suites, the manual smoke, and the regression check for #1902 (idle and busy `/ferment`, TUI and ACP).
2. **PR 2, telemetry ingestion** (ai-optimizer): map the four `ferment.run.*` events, then run `verify-posthog-events`. It can land before or with PR 1; events are best-effort.
3. **PR 3, recommended answers** (kimchi): §6. Gate: AC5/AC6 tests, ACP `elicitation-dialogs` e2e unchanged, `check:acp-wire`.
4. **PR 4, review-thread replies** (kimchi, PR Watch): let review repairs post one reply per thread with what changed or why it was declined. Never resolve threads. Applies to all PR Watch users.
5. **Later, V1 deletion:** after Terminal-Bench moves off `--ferment-oneshot`. Remove `src/extensions/ferment/`, `src/ferment/` and the flags.

## 12. Known gaps to document

- **Merge conflicts:** PR Watch doesn't repair them; the user resolves them.
- **Review comments:** fixed automatically, without a reply on the thread (until PR 4). Bot nitpicks count toward the 3-repair limit.
- **Restart:** fixes need a re-grant after a restart unless automatic PR watching is enabled globally.
- **Yolo mode:** the classifier doesn't run in yolo, so nothing but the model stops a harmful step after an auto-selected answer. The timeout result text (§6.3) is the only guard. A future option: re-enable the classifier for the rest of a run after an auto-selected answer.
- **Auto mode stays on:** `/ferment` switches default mode to auto and doesn't switch it back.
- **Worktrees:** a new worktree has no installed dependencies or ignored files (`.env`, caches); setup takes time.
- **V1 runs:** `.kimchi/ferments/` runs can't be resumed with the new `/ferment`.

## 13. To verify during implementation

- **V1. Command replies on ACP.** No generic way was found for a slash command's text to reach plain ACP clients; #1902 had one, which was reverted. Find or add one for V3's refusals and usage text, reviewed against [acp-compat.md](../acp-compat.md) rule 1. If it needs a new wire surface, stop for approval.
- **V2. PR lookup cwd.** Confirm the anchor `pull-request-status` keeps (after `cd <worktree>`) can be read or passed to `lookupBranchPullRequest` for the settle fallback.
- **V3. Mode switch in the TUI.** `setPermissionMode` notifies the controller that `permissions/index.ts` subscribes to. Confirm a controller exists in TUI sessions at that point, and pick the `initiatedBy` value that doesn't persist the user's default.
- **V4. `isAwaitingUserAnswer` false positives.** Confirm that a final summary ending in a question mark doesn't block the PR turn indefinitely. If it does, add a single retry at the next settle with a note.
- **V5. Telemetry.** Confirm the attribute names against the ingestion allowlist conventions when writing PR 2.

## 14. Sources

- Repository, at the snapshot commit: every relative link above.
- Upstream, installed 1.6.0 package, read-only: `dist/core/extensions/types.d.ts`, `dist/core/extensions/runner.js`, `dist/core/agent-session.js`, `dist/core/session-manager.d.ts`, `dist/modes/interactive/interactive-mode.js`, `dist/modes/interactive/components/extension-selector.js`, `docs/extensions.md`.
- ACP: [prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn), [tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls), [session setup](https://agentclientprotocol.com/protocol/v1/session-setup), [extensibility](https://agentclientprotocol.com/protocol/v1/extensibility), as cited in [acp-compat.md](../acp-compat.md).
