# Ferment — Autonomous Project Execution

> **Legacy notice.** This document describes Ferment V1. V1 is legacy under `extensions.ferment-legacy` and `/ferment-legacy`. It is off by default, and it will be removed. `/ferment` now runs Ferment V2. For V2, see [ferment-v2.md](ferment-v2.md). If your organization locks `extensions.ferment` off, the legacy Ferment is locked off too, unless the organization sets its own policy for `extensions.ferment-legacy`. Legacy Ferment does not load over ACP.

Ferment is Kimchi's multi-session project mode. Give it a goal, it breaks the work into phases and steps, executes them using subagent workers, grades the results, and resumes automatically across sessions until the project is complete.

## The core idea

> "The plan IS the state."

Every ferment is a single JSON file in `.kimchi/ferments/<uuid>.json`. The harness reads this file at session start, a deterministic engine decides what to do next, and every action — activating a phase, completing a step, recording a decision — updates the file immediately. If the process crashes or the session ends, the next session resumes from exactly where it left off.

---

## Concepts

```
Ferment  ← the project ("Build Tetris")
│
├── Scoping answers (goal, criteria, constraints)
├── Decisions  ← architectural choices that shaped the work
├── Memories   ← conventions, gotchas, patterns discovered
│
└── Phases  ← milestones (1–7 recommended)
    │
    └── Steps  ← concrete tasks (3–6 per phase)
        ├── description
        ├── verification  ← optional bash command (exit 0 = pass)
        └── worker_model  ← minimax-m2.7 (code) or kimi-k2.5 (vision)
```

### Lifecycles

**Ferment status:**
```
draft → planned → running
          ↑          │
          └──────────┘ complete/skip/fail phase when no active phase remains

planned/running → complete   (explicit complete_ferment)
planned/running ⇄ paused     (internal user-intervention/session state)
draft/planned/running/paused/complete → abandoned
```

| Status | Meaning |
|--------|---------|
| `draft` | Created, scoping in progress |
| `planned` | Scoping confirmed, phases ready to execute |
| `running` | At least one phase is active |
| `paused` | Internal user-intervention/session state; ferment tools are blocked until resume |
| `complete` | Explicitly finalized after all phases are terminal |
| `abandoned` | Permanently stopped — cannot resume |

**Phase status:** `planned → active → completed / skipped / failed`

**Step status:** `pending → running → done / skipped / verified / failed` (`failed` steps can be recovered by starting them again)

### Tool profiles

Ferment follows pi-mono's run-level tool snapshot model: active tools are chosen
before an agent run starts and stay fixed for that run. Kimchi therefore uses
**session profiles** keyed on ferment lifecycle state rather than swapping tool
visibility after each FSM transition.

| Profile | Active ferment state | Toolset |
|---------|----------------------|---------|
| `idle` | No active ferment | The active tool surface upstream maintains (defaults, `defaultTools`, tools activated at registration) minus ferment-only lifecycle and planning tools — so the model isn't prompted to start a ferment or mutate ferment state during normal chat. "Registered" is not "active": upstream tools marked `defaultActive: false` (e.g. `tool_search`) are NOT activated by the idle profile, while intentionally default-active tools such as codemode are preserved — enabling or disabling ferment changes only ferment's own tools, never unrelated surfaces. |
| `planning` | Ferment exists; all phases in `"planned"` status (no `activate_ferment_phase` yet) | Research set + ferment planning tools: `read`, `grep`, `find`, `ls`, `web_fetch`, `web_search`, `set_phase`, `propose_ferment_scoping`, `scope_ferment`, `update_ferment_scope_field`, `confirm_ferment_completion_criteria`, `list_ferments`, `ask_user` |
| `implementation` | At least one phase activated (status `!== "planned"`) | Full toolset: union of all registered tools with `IMPLEMENTATION_TOOL_NAMES` — adds `bash`, `edit`, `write`, `Agent`, `resume_subagent`, `get_subagent_result` + ferment lifecycle tools (`activate_ferment_phase`, `refine_ferment_phase`, `complete_ferment_phase`, `start_ferment_step`, `complete_ferment_step`, `verify_ferment_step`, `complete_ferment`, etc.) |
| `worker` | Subagent worker context (`KIMCHI_SUBAGENT=1`) | Empty from ferment's perspective — workers get their toolset from the agents manager, including `submit_agent_report` for Ferment-linked workers |

**Transition:** `planning` → `implementation` on the first successful
`activate_ferment_phase` call. Because pi-mono snapshots tools at turn start,
the new toolset unlocks on the NEXT model turn after the activation result.

**Frozen states:** Paused, complete, and abandoned ferments keep the profile
they last had. A paused ferment that was never activated stays in `planning`;
a paused ferment that was running before pause stays in `implementation`.

**One-shot parity:** Normal interactive and one-shot ferments run through the
same `profileForFerment` function. The only difference between the two modes
is the continuation policy (auto vs manual), not the toolset. One-shot
orchestrators have full access to `bash`, `edit`, `write`, and `Agent` once
implementation unlocks — they can run subagent workers directly rather than
delegating via the `Agent` tool.

There is no shell CLI for phase or step transitions. Planners should call the
ferment tools directly and follow each tool result's `Next action:` hint.

---

## Continuation Policy

Continuation policy controls whether the active ferment advances across phase
boundaries.

| Policy | Behavior |
|--------|----------|
| **manual** | Ask before moving to the next phase. Work inside the current phase can continue autonomously. |
| **automated** | Keep going through all stages without asking until the ferment is complete, blocked, or paused. |

Switch continuation policy at any time:
```
/ferment-legacy manual
/ferment-legacy auto
```

Pause, resume, and exit are separate lifecycle controls. `/ferment-legacy pause`
persists the active ferment as `paused` while keeping Ferment mode attached.
`/ferment-legacy resume` continues it using the current policy. `/ferment-legacy exit` leaves
Ferment mode without deleting or abandoning the ferment; planned/running work is
paused first, active Ferment UI/tools are cleared, and later resume requires
choosing the ferment again from `/ferment-legacy list` or `/ferment-legacy switch`.

---

## Quick start (interactive)

### 1. Create a ferment

```
/ferment-legacy new "Build Tetris"
```

Or type `/ferment-legacy` with no arguments for the same guided input prompt used by
the first-run session-mode wizard. Enter a rough goal; the agent turns it into
scoping answers and a phase plan.

What happens next:

- Kimchi asks what you want to ferment.
- The agent drafts the goal, success criteria, constraints, assumptions, and
  1-7 phases grouped by vertical slices/tracer bullets, complexity, or code
  locality.
- If the request is ambiguous, the agent asks focused scoping questions with
  recommended answers.
- Kimchi shows the proposed markdown plan for review.
- Choose Start execution to save the plan and begin work.

Other creation forms:

```
/ferment-legacy list                    # pick from existing ferments
/ferment-legacy new "Build Tetris"      # start with a known name
/ferment-legacy one-shot "task"         # automated one-shot run, no confirmations
```

After you confirm the plan, the agent calls `scope_ferment` and the ferment
transitions to `planned`.

### 2. Execute

In automated policy, the agent runs across phases autonomously:
```
/ferment-legacy auto
```

It activates phases, refines them into steps, spawns subagent workers for each step, grades the results, and moves to the next phase — no input needed until it's done.

In manual policy, you get a dropdown at every phase boundary:
```
┌──────────────────────────────────────┐
│ Phase 1 "Canvas & Grid" complete  A  │
│ Clean grid implementation            │
│                                      │
│ Next: Phase 2 "Piece Definitions"    │
│ Define and render all 7 Tetris pieces│
│                                      │
│ > Proceed to Phase 2                 │
│   Pause here                         │
│   Let me say something               │
└──────────────────────────────────────┘
```

### 3. Monitor progress

The dashboard widget is always visible above the editor:

```
🍺 Build Tetris  [running]
  ✓  Canvas & Grid    3/3  A
  ▶  Piece Definitions  1/3
       ▶  Define I and O pieces as 4-cell arrays…
       ○  Define S, Z, T, L, J pieces…
       ○  Render a preview of each piece…
  ○  Movement & Rotation  0/3
  ○  Scoring  0/3

context: 14 turns
/ferment-legacy progress · /ferment-legacy manual · /ferment-legacy auto · /ferment-legacy pause
```

Run `/ferment-legacy progress` for full phase/step navigation with grades and actions.

### 4. Pause and resume

```
/ferment-legacy pause   ← pause the ferment lifecycle
/ferment-legacy resume  ← resume the ferment lifecycle
/ferment-legacy exit    ← leave Ferment mode without deleting the ferment
/ferment-legacy manual  ← ask before moving to the next phase
/ferment-legacy auto    ← keep going until done or blocked
```

`/ferment-legacy pause` persists the ferment as `paused`. `/ferment-legacy resume` resumes
the lifecycle and continues according to the current continuation policy.
`/ferment-legacy exit` clears the active Ferment from the current session. If the
ferment was `planned` or `running`, exit pauses it before detaching; drafts stay
drafts, paused ferments stay paused, and completed or abandoned ferments are only
detached. Exit does not change manual/automated continuation policy.

Sessions resume automatically. When you close and reopen Kimchi with an active ferment, the agent picks up exactly where it left off.

### Example flow

```
> /ferment-legacy
What would you like to ferment? Add Google OAuth login

[agent drafts goal, criteria, constraints, assumptions, and 4 phases]
[agent asks any needed scoping questions with recommended answers]
[you review the markdown plan and choose Start execution]

[agent runs phase 1 step 1, returns with a summary]
[agent runs phase 1 step 2 ...]

> /ferment-legacy pause
[you check something outside Kimchi]

> /ferment-legacy resume
[agent picks up at the next step with full ferment context]
```

---

## Grading

After every step and phase completes, an autonomous judge (Claude Opus 4.6) evaluates the work and assigns a letter grade.

| Grade | Meaning |
|-------|---------|
| A | Excellent — objective clearly met |
| B | Good — minor gaps |
| C | Acceptable — significant gaps |
| D | Poor — objective barely met |
| F | Failed — objective not met |

Grades are shown in the dashboard widget, `/ferment-legacy progress` overlay, and injected back into the planner's context so later phases can learn from earlier ones.

---

## Decisions & memories

The planner captures knowledge that persists across phases and sessions.

**Decisions** — architectural or design choices:
```
D001: Use Canvas API — better performance than DOM for grid rendering
D002: Single game loop at 60fps — simpler than event-driven approach
```

**Memories** — conventions, gotchas, patterns:
```
M001 [gotcha]: requestAnimationFrame drops frames if loop takes >16ms
M002 [convention]: All piece coordinates are relative to their bounding box
M003 [pattern]: Use Uint8Array for grid — faster collision detection
```

Both are automatically injected into the planner's system prompt and every `activate_ferment_phase` result — so Phase 4 knows what Phase 1 decided without repeating context.

---

## Parallel phases

Phases with the same `parallel_group` number activate and run simultaneously.

When scoping, propose parallel phases:
```
Phase 3: "Backend API"  parallel_group: 1
Phase 4: "Frontend UI"  parallel_group: 1
Phase 5: "Deploy"       (sequential, runs after both complete)
```

The planner activates both group-1 phases at once, spawns subagents for each concurrently, and only moves to Phase 5 once both are done. Parallel phases are marked with `∥` in the dashboard.

---

## Stuck-loop protection

If `start_ferment_step` is called on the same step 3 or more times without a `complete_ferment_step`, the tool blocks further starts and surfaces an explicit recovery prompt to the user:

```
⚠ Stuck loop detected: step 2 "Implement collision detection" has been started
  3 times without completing. Stop and ask the user: should we retry with a
  revised approach, skip this step, or pause the ferment?
```

The block stays active until the step is either completed (`complete_ferment_step`) or skipped (`skip_ferment_step`).

**Plan-first preamble**: On every successful start (1st, 2nd, 3rd attempt), `start_ferment_step` emits a plan-first preamble before the "Step X started" message. The preamble includes an inline plan, references `applyWriteTodos` (the harness todo store at `src/extensions/todos/store.ts`) to generate actionable todo items, and embeds both into the spawned subagent's prompt. This happens on all starts — the stuck-loop guard and plan-first behavior coexist.

---

## Lifecycle obligation guard (automated mode)

In automated mode, the model can end a turn with no tool calls while the
Ferment state still requires a concrete lifecycle transition — for example,
announcing "I'll call `scope_ferment` now" but stopping without actually
calling it. Without recovery, the session silently stalls.

The **lifecycle obligation guard** detects these text-only stops and retries
with a bounded budget. It is automated-only; in interactive mode the user is
present to steer.

**How it works:**

1. When a zero-tool assistant turn ends in automated mode, the guard derives
   the current lifecycle obligation from the Ferment state machine (e.g.
   `scope`, `activate_phase`, `start_step`, `complete_ferment`).
2. If an obligation is outstanding, the guard schedules a retry via `steer`
   delivery, naming the exact tool the model must call.
3. The retry budget is **2 retries per obligation** — the model gets at most
   three total opportunities for one unchanged obligation before the guard
   gives up.
4. The budget is keyed by the obligation identity
   (`fermentId:actionKind:phaseId?:stepId?`), not by Ferment ID. An
   unrelated `read` or `grep` tool call does not reset the budget. Every
   successfully persisted lifecycle transition explicitly clears the previous
   guard episode, so a later recurrence of the same obligation receives a
   fresh budget.
5. When the budget is exhausted, the guard emits one visible warning
   breadcrumb and a `FERMENT_EVENTS.STALLED` telemetry event. No state is
   fabricated or silently skipped.

Recovery actions (`recover_step`, `recover_phase`) are classified as
**choice-oriented** — the guard prompts the model to pick a recovery path
from the contextual guidance, but does not prescribe a single tool.

Provider/transport errors (`stopReason: "error"`) use a separate recovery
path that clears the lifecycle-stop budget before scheduling, so the
unchanged obligation gets a fresh two-retry budget after transport recovers.

## Worker budget tiers

`start_ferment_step` accepts a `budget_tier` parameter that controls the worker's runtime limits. Three explicit tiers — pick by the shape of the work, not by prompt keywords:

| Tier | `max_turns` | `max_duration` | `token_budget` | Cumulative tokens | Use for |
|---|---|---|---|---|---|
| `narrow` | 10 | 180s | 50,000 | 100,000 | Single verification or one small edit |
| `standard` | 25 | 300s | 100,000 | 250,000 | Normal implementation (default) |
| `complex` | 30 | 600s | 150,000 | 375,000 | Multi-file builds, iterative debugging |

The agent manager clamps caller-provided `max_turns`, `max_duration`, and `token_budget` to the tier ceiling. The cumulative token budget accounts for any prior resume calls — total tokens spent across the worker's lifetime must not exceed the tier's cumulative limit.

```typescript
start_ferment_step({
  ferment_id: "abc-123-def",
  phase_id: "phase-1",
  step_id: "step-2",
  budget_tier: "standard"
})
```

If you omit `budget_tier`, the default is `standard`.

## Worker reports

Ferment workers submit a structured JSON report at the end of their run via the `submit_agent_report` tool rather than free-form text. The schema is enforced by the tool and validated on submission:

```typescript
{
  status: "completed" | "partial" | "blocked"   // required
  summary: string                                // required, 1-3 sentences
  steps_completed: string[]                      // required
  remaining_steps: string[]                      // required — must be [] for "completed", non-empty for "partial"
  files_touched?: string[]                       // optional
  verification?: string[]                        // optional, e.g. commands run + results
  blockers?: string[]                            // required (non-empty) for "blocked"
  notes?: string                                 // optional
}
```

The orchestrator reads `status`, `remaining_steps`, and `blockers` to decide the next action:

- **`completed`** — work is done, step is marked complete.
- **`partial`** — work remains; orchestrator can resume the worker via [`resume_subagent`](#resuming-a-subagent) with a continuation prompt.
- **`blocked`** — worker hit a blocker it couldn't resolve; orchestrator surfaces it to the user.

Once a worker submits an accepted `completed` report, the run terminates and the agent record is updated with the report. The orchestrator can force a missing report via `resume_subagent` with `purpose: "finalize_report"` (see below).

## Resuming a subagent

The `resume_subagent` tool continues an existing Agent session without re-spawning the worker. Two purposes:

| Purpose | Use for |
|---|---|
| `"continuation"` | Steer the worker with a follow-up prompt when it stopped early or you need to redirect. You supply `prompt`, `max_turns`, `max_duration`. |
| `"finalize_report"` | Force a structured report submission when the worker finished its work but didn't produce a clean report. The host injects the finalization prompt and limits (2 turns, 30s, 8,192 tokens). Caller prompt and limits are ignored. |

Parameters:

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `agent_id` | string | yes | ID returned by the original `Agent` call. |
| `purpose` | `"continuation"` \| `"finalize_report"` | no, default `"continuation"` | |
| `prompt` | string | required for `continuation`; ignored for `finalize_report` | The follow-up instruction. |
| `max_turns` | integer | required for `continuation`; ignored for `finalize_report` | Fresh turn allowance. |
| `max_duration` | integer | required for `continuation`; ignored for `finalize_report` | Wall-clock limit in seconds. |
| `token_budget` | integer | optional | Output token ceiling for this resume. Clamped to the worker's tier ceiling. |

Examples:

```typescript
// Steer a worker that stopped early
resume_subagent({
  agent_id: "ag-abc123",
  purpose: "continuation",
  prompt: "The lint check is failing on src/auth.ts:42. Fix it and re-run pnpm lint.",
  max_turns: 5,
  max_duration: 120
})

// Force finalization — host controls the limits
resume_subagent({
  agent_id: "ag-abc123",
  purpose: "finalize_report"
})
```

### Block reasons

`resume_subagent` refuses to run and returns a structured error when:

- The `agent_id` doesn't exist or its session has been cleaned up.
- The agent is still `running` or `queued` — steer it or wait instead.
- `purpose: "finalize_report"` is used on a non-Ferment agent.
- The worker has already submitted an accepted `completed` report for the current attempt.
- For a Ferment-linked worker, the resume limit for the chosen purpose is exhausted (2 continuation resumes, 1 finalization).
- For a Ferment-linked worker, the cumulative output token budget for the tier is exhausted.

To revisit completed work, start a new step rather than resuming.

---

## Context budget

The dashboard widget tracks assistant turns in the current session:

| Turns | Indicator |
|-------|-----------|
| < 30 | `14 turns` (dim) |
| 30–49 | `38 turns context growing` (yellow) |
| 50+ | `⚠ 52 turns — consider /compact` (orange) |

At 50+ turns model quality tends to degrade. Use `/compact` to summarise the session before continuing, or finish the current phase and let the next session start fresh.

---

## Headless usage

Ferment works fully without a TUI — useful for CI, scripts, and background runs.

### One-shot task

```
/ferment-legacy one-shot "Add OpenAPI spec export to the REST API"
```

Creates a ferment, scopes it automatically, and begins execution without requiring any interactive input.

### Headless session

Run Kimchi in headless mode with a pre-existing ferment:

```bash
KIMCHI_ACTIVE_FERMENT=<ferment-id> kimchi --headless
```

The session resumes the ferment, injects the next-action nudge, and executes. When execution stops (complete, paused, or error), the process exits. State is always written to disk before exit so the next invocation can continue.

### Environment variables

| Variable | Effect |
|----------|--------|
| `KIMCHI_ACTIVE_FERMENT` | ID of the ferment to resume on session start |
| `KIMCHI_SUBAGENT=1` | Set on worker child processes — skips session_start rehydration to prevent re-entrancy |

### Ferment state file

```
.kimchi/ferments/<uuid>.json
```

The file is the authoritative source of truth. You can inspect it directly, back it up, or copy it between machines. The schema is stable — see `src/ferment/types.ts`.

---

## Commands reference

| Command                           | Description                                                     |
|-----------------------------------|-----------------------------------------------------------------|
| `/ferment-legacy`                 | Interactive picker — create or switch                           |
| `/ferment-legacy new "Name"`      | Create a new ferment                                            |
| `/ferment-legacy list`            | List all ferments                                               |
| `/ferment-legacy switch <id>`     | Switch active ferment by ID prefix or name                      |
| `/ferment-legacy delete <id>`     | Delete a ferment permanently                                    |
| `/ferment-legacy abandon`         | Abandon the active ferment (terminal — cannot resume)           |
| `/ferment-legacy revise goal`     | Revise a scoping field                                          |
| `/ferment-legacy one-shot "task"` | Create and auto-execute a single task ferment                   |
| `/ferment-legacy progress`        | Open phase/step navigator overlay (toggle)                      |
| `/ferment-legacy manual`          | Set manual continuation policy                                  |
| `/ferment-legacy auto`            | Set automated continuation policy                               |
| `/ferment-legacy pause`           | Pause the active ferment lifecycle                              |
| `/ferment-legacy resume`          | Resume the active ferment lifecycle                             |
| `/ferment-legacy exit`            | Leave Ferment mode without deleting the ferment                 |

---

## LLM tools reference

These tools are available to the agent during a ferment session. They are not meant to be called directly by users.

### Lifecycle

| Tool | Description |
|------|-------------|
| `propose_ferment_scoping` | Draft scoping for interactive confirmation |
| `confirm_ferment_completion_criteria` | Confirm completion criteria via one question: Yes/looks good or No + inline text explanation |
| `scope_ferment` | Save confirmed scoping answers → `draft` to `planned` |
| `update_ferment_scope_field` | Update a single scoping field mid-draft |
| `complete_ferment` | Mark the ferment `complete` after all phases are terminal |
| `list_ferments` | List ferments, optionally filtered by status |

### Phase execution

| Tool | Description |
|------|-------------|
| `activate_ferment_phase` | Transition a planned phase to active. Activates all phases in a parallel group simultaneously. |
| `refine_ferment_phase` | Populate a phase with concrete steps. |
| `complete_ferment_phase` | Mark phase as completed after phase gates pass. Leaves the ferment between phases unless another parallel phase remains active. |
| `skip_ferment_phase` | Skip a phase (counts as terminal) |
| `fail_ferment_phase` | Mark a phase as failed with a reason. The engine surfaces recovery before treating failed phases as terminal. |
| recovery | For a failed phase, retry with `activate_ferment_phase`, bypass with `skip_ferment_phase`, or ask the user whether to abandon. |

### Step execution

| Tool | Description |
|------|-------------|
| `start_ferment_step` | Mark step as running. Emits a plan-first preamble (inline plan + `applyWriteTodos` todos from `src/extensions/todos/store.ts` + embed in subagent prompt) on every start. Returns worker prompt context and any parallel siblings for concurrent dispatch. Blocks after 3 consecutive starts without a complete (stuck-loop guard). Accepts `budget_tier` (`narrow`/`standard`/`complex`) for worker runtime limits — see [Worker budget tiers](#worker-budget-tiers). |
| `complete_ferment_step` | Mark step as done. Requires `worker_agent_id` of the linked Ferment worker, which must have outcome `completed` and an accepted `completed` report. Runs the step's verification command automatically if set. |
| `verify_ferment_step` | Run the verification command manually and record the result. |
| `skip_ferment_step` | Skip a step (counts as terminal) |
| `fail_ferment_step` | Mark a step as failed with a reason |

### Knowledge

| Tool | Description |
|------|-------------|
| `add_ferment_decision` | Record an architectural or design decision. Injected into future phase context. |
| `add_ferment_memory` | Record a reusable insight. Categories: `architecture` / `convention` / `gotcha` / `pattern` / `preference`. |

---

## State machine (full)

### Ferment lifecycle

```mermaid
stateDiagram-v2
    direction TB

    [*] --> Draft: create
    Draft --> Planned: scope
    Planned --> Running: activate_ferment_phase
    Running --> Planned: complete_ferment_phase / skip_ferment_phase / fail_ferment_phase

    Running --> Paused: pause
    Planned --> Paused: pause
    Paused --> Running: resume / active phase exists
    Paused --> Planned: resume / no active phase

    Planned --> Complete: complete_ferment
    Running --> Complete: complete_ferment

    Draft --> Abandoned: abandon
    Planned --> Abandoned: abandon
    Running --> Abandoned: abandon
    Paused --> Abandoned: abandon
```

### Phase lifecycle

```mermaid
stateDiagram-v2
    direction TB

    [*] --> Planned
    Planned --> Active: activate_ferment_phase
    Active --> Completed: complete_ferment_phase
    Active --> Skipped: skip_ferment_phase
    Planned --> Skipped: skip_ferment_phase
    Active --> Failed: fail_ferment_phase

    Failed --> Active: activate_ferment_phase / retry
    Failed --> Skipped: skip_ferment_phase / bypass
```

### Step lifecycle

```mermaid
stateDiagram-v2
    direction TB

    [*] --> Pending
    Pending --> Running: start_ferment_step
    Running --> Done: complete_ferment_step
    Running --> Verified: verify_ferment_step

    Pending --> Skipped: skip_ferment_step
    Running --> Skipped: skip_ferment_step

    Pending --> Failed: fail_ferment_step
    Running --> Failed: fail_ferment_step
    Failed --> Running: start_ferment_step / retry
    Failed --> Skipped: skip_ferment_step / bypass
```

---

## Implementation

Ferment is split into three layers:

```
┌──────────────────────────────────────────────────────────────────┐
│ Tool handlers (src/extensions/ferment/tools/*.ts)                │
│ - Validate UI-flow gates (scoping confirmation, stuck-loop)      │
│ - Run side effects (judge calls, nudges, bash verification)      │
│ - Format result text for the LLM                                 │
│        │                                                         │
│        │ build a Command, call applyAndPersist()                 │
│        ▼                                                         │
├──────────────────────────────────────────────────────────────────┤
│ State machine (src/ferment/state-machine.ts)                     │
│ - Pure transition logic: (ferment, command, ctx) → next ferment  │
│ - Enforces structural invariants (status transitions, etc.)      │
│ - Returns typed errors with codes (PHASE_NOT_IN_STATUS, …)       │
│ - No I/O, no time, no randomness — host injects via ctx          │
│        │                                                         │
│        │ next ferment, no side effects                           │
│        ▼                                                         │
├──────────────────────────────────────────────────────────────────┤
│ Storage (src/ferment/store.ts)                                   │
│ - Read/write `.kimchi/ferments/*.json` (atomic, cached)          │
│ - Convenience mutation methods (legacy, for TUI handlers)        │
└──────────────────────────────────────────────────────────────────┘
```

The state machine is pure: same inputs always produce the same outputs, no
hidden state. This makes it exhaustively testable (58 unit tests cover every
command × prerequisite-state combination) and reusable — a future server-side
state service would consume the same module.

| File | Role |
|------|------|
| `src/extensions/ferment/index.ts` | Extension entrypoint — event handlers, slash commands |
| `src/extensions/ferment/events.ts` | `turn_end` / `agent_end` handlers — nudge dispatch, abort/error recovery, lifecycle guard integration |
| `src/extensions/ferment/lifecycle-obligation-guard.ts` | Lifecycle obligation guard — retry budget, obligation keying, exhaustion diagnostics (automated mode) |
| `src/extensions/ferment/stalled-payload.ts` | Shared `FermentStalledPayload` builder for `FERMENT_EVENTS.STALLED` telemetry (used by crash-recovery and the guard) |
| `src/extensions/ferment/nudge.ts` | Tool-using stop nudges, scoping progress/stop nudges, scoping explore turn tracking |
| `src/extensions/ferment/scheduler.ts` | `scheduleNextFermentAction` — builds and delivers continuation nudges via `steer` / `followUp` |
| `src/extensions/ferment/tools/*.ts` | Tool registrations (lifecycle, phases, steps, knowledge) |
| `src/extensions/ferment/tool-scope.ts` | Lifecycle-keyed tool profiles (`planning` / `implementation`) via `pi.setActiveTools()` |
| `src/extensions/ferment/tool-helpers.ts` | `applyAndPersist` bridge + result builders |
| `src/ferment/state-machine.ts` | Pure transitions: (ferment, command) → next ferment |
| `src/ferment/engine.ts` | Forward state machine: ferment → next action (`whatNext`) |
| `src/ferment/store.ts` | Persistence — read/write `.kimchi/ferments/*.json` |
| `src/ferment/types.ts` | TypeScript types for all ferment data |
| `.kimchi/ferments/<uuid>.json` | Persisted ferment state (one file per ferment) |
