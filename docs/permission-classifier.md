# Permission classifier — what happens when it fails

The permission classifier is a small LLM call that answers one question about a
tool call: is it `safe` to run, or does it `requires-confirmation`? It is the
last step of the permission gate — cheaper checks (mode gates, allow/deny rules,
read-only detection) run first — and it only runs when needed:

| Context | Classifier used? |
| --- | --- |
| Interactive session in `default` mode | No — the user is prompted directly. |
| Interactive session (TUI or IDE) in `auto` mode | Yes. `safe` and low-risk answers run; anything else prompts. |
| Subagent in `default` or `auto` mode | Yes — the classifier runs first. `safe` and low-risk answers run; a failure or a `requires-confirmation` that still asks goes to the main session when possible, otherwise blocks. |
| `yolo` or `plan` mode | No. |

A `requires-confirmation` answer carries a risk score: `low`, `medium` or
`high`. A low score runs like `safe`, without a prompt. A medium or high score,
or an answer with no score, still asks. Wherever this page says
`requires-confirmation` asks, escalates or blocks, it means such an answer.

It tries three models in order (8 s per attempt, 25 s for the whole ladder by
default). It has no "deny" verdict: it can only let a call run or hand it to a
human.

The models are found by exact id, in this order: `minimax-m3.1-flash`,
`ergo-1.0`, `glm-5.3-flash`. The models hosted by Kimchi (provider
`kimchi-dev`) are used first. Only when none of them is in the catalog, the same
ids are searched under the other Kimchi providers, for example
`kimchi-dev/custom` or `kimchi-dev/bedrock`. Each id is used at most once: the
first match in catalog order. The user's own providers, `kimchi-dev/openai-codex`
and `kimchi-experimental` are never used. Customers choose the names of `custom`
models, and Kimchi does not verify which model runs behind such a name.

When the first model does not answer and a later one does, or when one of the
three hosted models is missing from the catalog, the call is classified as usual and
nothing is shown to the user. The `permissions:classifier_degraded` event is
still emitted for such a call.

## Observation

With usage reporting enabled, `permission_classifier_call.completed` records one
completed classifier invocation. It carries `success` for a valid verdict
(both `safe` and `requires-confirmation`), bounded `outcome`/`failure_code`,
selected `classifier_model`, `duration_ms`, `permission_mode`, `tool_use_id`,
and `invocation_kind` (`primary` / `second_check`). `from_breaker=true` marks
the stored-failure outcome. Ordinary interactive default-mode prompts are not
classifier calls. Count records for invocation rates: two real checks can use
one tool id. The OTEL buffer is best-effort; reporting cannot change a
permission decision or wait on network I/O.

An actual user decision downstream of a failed classification also has
`classifier_failure_code`. It distinguishes a failure fallback prompt from a
normal prompt after successful classification. Valid safe/confirmation verdicts
and no-UI blocks do not claim that this code describes a user prompt. The
bounded code only records why the classifier was unavailable (including any
full-ladder or breaker outcome). No prompt text, command, file path, tool
input, model reason, missing catalog refs, or provider error text is exported.

A decision that follows a successful classification carries `classifier_verdict` on
`claude_code.tool_decision`, plus `classifier_risk_score` when the classifier
supplied a valid score: both the decisions the
classifier made without a prompt (`source_detail` `classifier`, `user_approval` or
`classifier_no_ui`) and the interactive prompt outcomes a `requires-confirmation`
verdict opened (`allow_once`, `allow_remember`, `allow_remember_wildcard`, `deny`,
`deny_with_feedback`, `denied_by_client`, `abort`, `another_session`) — so a
medium-risk prompt the user allowed or rejected stays analyzable. An unprompted
`accept` whose `classifier_verdict` is `requires-confirmation` ran because its
score was low; a user-accepted prompt outcome may carry `medium` or `high`.
Classifier-failure prompts never gain these attributes: they keep only
`classifier_failure_code`, and facts are never inferred from prompt text.

## What happens on a failure

A failed classification (timeout, provider error, unparseable output) is not a
verdict — it never approves a call. The gate **never fails open**: an outage
cannot turn `auto` mode into unrestricted running.

- **Someone can be asked** (interactive session): the regular permission prompt appears, and it says the
  classifier is unavailable. Approve or reject as usual. (The subtitle line shows in the terminal; IDE
  permission cards currently do not carry it.)
- **Nobody can be asked** (print mode, a headless host, a missing or stale
  parent surface): the call is blocked. The model receives a fixed reason
  explaining that the classifier is temporarily unavailable, that it should not
  retry in a loop, and — for subagents — that it should report the block to the
  main agent, which can run the step with the user's confirmation. The user is
  warned on every blocked call: as a toast in interactive sessions (a
  subagent's warning is forwarded to its parent session), and on stderr in
  headless runs. A subagent with an interactive parent uses the escalation route
  below before this fallback is reached.

When no supported model is in the catalog (`no_candidates`), the call is handled
the same way, but the text names this cause and the next step:

- **Someone can be asked**: one notice per session says that auto mode cannot
  check tool calls, lists the three model ids, and says to ask a Kimchi admin to
  enable one of them or to add an allow rule. Each prompt also says that auto
  mode has no model to check the call. IDE permission cards do not show that
  line, so the notice carries the full explanation.
  A subagent's call that is approved in the main session does not trigger this
  notice.
- **Nobody can be asked**: each blocked call gets a notice with the same cause
  and next step. The model is told not to retry, and to tell the user what a
  Kimchi admin must do.

All of this wording is fixed. The model ids come from Kimchi's own list. Provider error text never reaches the prompt, the
model, or the user.

## Circuit breaker

During an outage, repeated calls should not each pay the 25 s ladder. After one
full ladder ends in a transport-class failure (timeout, provider error, auth
lookup failure, budget exhaustion), a circuit breaker opens for **60 seconds**:

- Calls that need the classifier get the stored failure immediately — the gate
  asks or blocks as above, with no wait.
- After the window, the next call runs a probe — a normal classification with
  the usual budget, so a probe succeeds exactly when a normal call would.
  Success closes the breaker and, in ACP sessions, shows a one-time
  "classifier is back" notice; a transport-class failure re-opens it for another window, while a
  non-outage answer (unparseable output, missing configuration) closes it
  without the notice.
- Failures that look specific to one input (unparseable output) or static
  (no API key, no candidate models) do not trip the breaker, and a block
  reason matching the cause is used: an outage says the classifier is
  temporarily unavailable, a missing API key points at the configuration, a
  missing model points at the Kimchi admin, and an unparseable answer allows one retry.

Worst case during an outage: one 25 s wait, then instant outcomes, then at
most one normal-length probe (up to 25 s) per minute until the classifier
recovers.

## Getting unblocked

| Way out | Works for | Notes |
| --- | --- | --- |
| Approve the prompt | Interactive session in `auto` mode | A failed classification becomes a prompt. |
| Answer the escalated prompt | Subagents in an interactive session | A failed classification or `requires-confirmation` opens a permission prompt **in the main session** that names the subagent and task; see below. |
| Add an allow rule | Everything, including subagents and headless | Rules are matched **before** the classifier. `/permissions allow <rule>` is session-only and is shared live with workers. `/permissions save project` writes it to the project's `permissions.json`. A "for this subagent" answer lives only in that child, separately from parent rules. |
| Enable a supported model | No supported model in the catalog | A Kimchi admin enables one of the three models. It works once the CLI has reloaded its model list. A restart always does this. |
| Switch to `yolo` | Everything | Broad: skips the classifier for all calls. Workers read the parent's current mode before every tool call. |
| Wait | Everything | The breaker probes every 60 s; ACP sessions announce recovery. |

Telling the agent "I authorize it" in chat does nothing — the permission gate
does not read the conversation.

## Subagent approval in the main session

A subagent has no prompt surface of its own. In `default` and `auto` mode the
classifier runs first for an otherwise unapproved non-read-only call. A `safe`
answer runs without a prompt. When the classifier fails (including timeouts,
provider errors, invalid output, missing models, or missing API keys) or returns
`requires-confirmation`, the decision escalates: **the permission prompt opens
in the main session**. User-aborted classification is not treated as an outage.

The prompt identifies the asking subagent and its task (`Subagent <persona> —
<description> wants to run:` in the TUI). Failure prompts use fixed unavailable
copy; a `requires-confirmation` prompt uses the classifier's reason and risk
score. Compound bash commands get one prompt for the whole call.

The TUI selector keeps the same choice order as the main session. It waits for
an empty editor, a quiet keyboard, and no active tracked dialog instead of
stealing focus. While it is held back, a line above the status line names the
waiting subagent and stays until the prompt opens. Input already on its
way is ignored for 500 ms after the selector opens.

Coverage includes the editor, dialogs that claim raw input (including
questionnaires), and other agent-driven dialogs announced through `withBlocked`.
When one takes the editor slot, the old selector's wait is withdrawn locally
without aborting it. The foreground dialog stays usable, and a fresh selector is
opened after it closes. If such a dialog arrives while the feedback text box
after "No" is open, the decision is already made: the request settles at once as
a denial without text. Permission prompts are not tracked dialogs for each
other: they share one queue, so the main session's own prompt waits behind a
subagent's prompt that is on screen. A subagent's prompt that is held back is
not in the queue: the main session's own prompt opens at once, and the held-back
prompt opens later, when the input is free again. Menus opened directly by
the user, such as `/agents` and the model picker, have only the usual one-second
quiet-input protection; they do not have the same tracked-dialog coverage.

The remembered rule is written to the child's own session memory, not the
parent's, and survives `session_shutdown` and `session_start` when that same
child is resumed. It is not shared with other children. Deny-with-feedback is
returned to the child's model so it can change course.

Behavioral rules:

- Sequential prompts are serialized behind one queue — the main session's own
  prompts and escalated subagent asks interleave one at a time.
- If nobody answers within 5 minutes after the prompt is shown, or the parent
  surface is missing, stale, cancelled, or errors, the route fails closed,
  never to an allow. That limit covers the selector and its feedback input, and
  it starts again when a selector is reopened after giving way to another
  dialog. Time spent held back does not count: a prompt that waits for an
  empty input stays pending until it can be shown, the mode changes, or its
  subagent is stopped. Classifier failures retain the fixed outage block; a working
  non-`safe` verdict retains the ordinary `Classifier: <reason> Do not retry…`
  worker block.
- The subagent's inactivity watchdog, wall-clock cap, and remaining bash
  timeout are paused while its permission request is queued or visible, so
  the time you take to decide does not consume its budget.
- Changing the parent's permission mode withdraws queued, visible, and
  deferred prompts and decides each affected call again under the new mode. A
  stopped worker returns an explicit block rather than a mode-flap warning.
- TUI and ACP use the same parent route. ACP sends a normal permission card for
  a parent-allocated tool-call ID and names the subagent in the title and
  `_meta`. The answer settles the approval only; the card's status follows the
  call itself, reported by the subagent's gate. An allowed call is sent as
  `in_progress` when it starts and as `completed` or `failed` when its result
  is in. A call that is refused, cancelled, unanswered or blocked is sent as
  `failed`. A request that a mode change withdrew gets no status: the call is
  decided again, and the same card is asked about again, or it moves to
  `in_progress` or `failed` once the new mode has decided. Each card gets
  exactly one final status. Print mode and headless ACP hosts retain the
  fail-closed block. Remote sandbox agents and the separate curator subprocess
  do not use this in-process route.

## Configuration

Two keys in `permissions.json` (user, project `.kimchi/`, or local
`.kimchi/permissions.local.json`) control the classifier's time budget:

| Key | Default | Effect |
| --- | --- | --- |
| `classifierTimeoutMs` | `8000` | Deadline for one classification attempt. |
| `classifierMaxTotalMs` | `25000` | Budget for the whole model ladder. |

`allow` / `deny` rule lists and `defaultMode` are documented by the
`/permissions` command. The breaker window and the model list are not
configurable.
