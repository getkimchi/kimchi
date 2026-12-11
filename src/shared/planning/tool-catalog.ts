/**
 * # Unified Tool Catalog
 *
 * This module consolidates three previously inline tool catalogs:
 * - `PLAN_MODE_TOOLS` — {@link https://github.com/castai/kimchi-dev/blob/master/src/extensions/permissions/index.ts | src/extensions/permissions/index.ts:82–93}
 * - `PLANNING_TOOL_NAMES` — {@link https://github.com/castai/kimchi-dev/blob/master/src/extensions/ferment/tool-scope.ts | src/extensions/ferment/tool-scope.ts:18–48}
 * - `IMPLEMENTATION_TOOL_NAMES` — {@link https://github.com/castai/kimchi-dev/blob/master/src/extensions/ferment/tool-scope.ts | src/extensions/ferment/tool-scope.ts:50–84}
 *
 * ## Mode flavours
 *
 * The catalog uses two orthogonal axes:
 * - **Mode** (`'adhoc'` | `'ferment'`): controls which mode-specific tools are visible.
 * - **Profile** (`'idle'` | `'worker'` | `'planning-adhoc'` | `'planning-ferment'` |
 *   `'implementation-ferment'`): controls which phase / activation context applies.
 *
 * `modes: ['ferment']` on a tool means the tool is usable in BOTH interactive
 * ferment (TUI-driven) and oneshot ferment (judge-model-driven).  The runtime
 * differentiates routing — `ask_user` and `confirm_ferment_completion_criteria`
 * use interactive routing when a TUI is attached; the judge layer overrides to
 * non-interactive routing in the oneshot path (see
 * `src/extensions/ferment/ask-user.ts`).  The catalog records the default;
 * runtime wiring performs the override.
 *
 * ## `routing` field
 *
 * `routing?: 'interactive' | 'judge' | 'n/a'` on a `ToolEntry` encodes the
 * default routing for that tool in the flavour where it appears.
 * - `routing: 'interactive'` — model calls the tool; host executes it and
 *   streams results back through the TUI (or equivalent UI attachment).
 * - `routing: 'judge'` — model calls the tool; judge model evaluates the call
 *   and injects a synthetic result before the host sees it.
 * - `routing: 'n/a'` — tool does not use the cooperative visibility / routing
 *   layer (no default routing needed).
 *
 * The three tools annotated with `routing: 'interactive'` are:
 * - `questionnaire` (adhoc mode, planning phase)
 * - `ask_user` (ferment mode, planning phase)
 * - `confirm_ferment_completion_criteria` (ferment mode, planning phase)
 *
 * ## `phases` field
 *
 * `phases?: ('planning' | 'implementation')[]` on a ferment-mode `ToolEntry`
 * restricts visibility of the tool to a subset of the ferment lifecycle.
 * Omitting the field means the tool is available in both phases.
 *
 * ## Consumer contract
 *
 * This catalog is the **authoritative reference** for tool visibility.  Consumers
 * — `applyPlanModeTools` (permissions), `FermentToolScope.applyProfile`
 * (ferment) — MUST read from it via `getToolsForProfile(profile)` rather than
 * duplicating the set logic inline.
 */

import { FERMENT_TOOLS } from "../../extensions/ferment/tool-names.js"
import { FERMENT_V2_TOOL_NAMES } from "../../extensions/ferment-v2/constants.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Discriminating label baked into the profile name (mode + phase). */
export type ToolProfile = "idle" | "worker" | "planning-adhoc" | "planning-ferment" | "implementation-ferment"

/** Which execution mode gates this tool's availability. */
export type ToolMode = "shared" | "adhoc" | "ferment"

/**
 * Cooperative routing layer target for this tool.
 * - `'interactive'`: TUI / UI attachment — model calls, host executes, result streams back.
 * - `'judge'`: judge model intercepts the call and injects a synthetic result.
 * - `'n/a'`: does not use the routing layer (no default routing applied).
 */
export type ToolRouting = "interactive" | "judge" | "n/a"

/**
 * Entry in the unified tool catalog.
 * `modes` is required; `phases` is optional and only meaningful for ferment-mode tools.
 */
export interface ToolEntry {
	/** Stable tool name as registered with the agent runtime. */
	name: string
	/** Modes in which this tool appears. `'shared'` means all modes. */
	modes: ToolMode[]
	/** Which ferment lifecycle phases this tool is active in. Ferment-mode tools only. */
	phases?: ("planning" | "implementation")[]
	/** Default routing target when this tool is available. Optional; omit to leave routing to the runtime. */
	routing?: ToolRouting
}

// ---------------------------------------------------------------------------
// Catalog arrays
// ---------------------------------------------------------------------------

/** Discovery and session-control tools available in every mode. */
export const SHARED_CORE_TOOLS: ToolEntry[] = [
	{ name: "read", modes: ["shared"] },
	{ name: "grep", modes: ["shared"] },
	{ name: "find", modes: ["shared"] },
	{ name: "ls", modes: ["shared"] },
	// claude-code-skills `Skill` loader — readFileSync on a skill file only, no
	// writes. Read-only discovery tool, available in every mode/profile.
	{ name: "skill", modes: ["shared"] },
	{ name: "web_fetch", modes: ["shared"] },
	{ name: "web_search", modes: ["shared"] },
	// Watching stays available in Plan mode; the watcher itself blocks repairs there.
	{ name: "pr_watch", modes: ["shared"] },
	// Cross-session messages (session-messages extension). Safe in Plan mode:
	// a receiver in another permission mode holds the message for its user.
	{ name: "list_agents", modes: ["shared"] },
	{ name: "message_agent", modes: ["shared"] },
	{ name: "watch_session", modes: ["shared"] },
	// Read-only recall of closed local sessions (past-sessions extension).
	{ name: "list_past_sessions", modes: ["shared"] },
	{ name: "read_session", modes: ["shared"] },
	// Framework-owned workflow control-plane tools. They are registered only
	// while a reporting/asking step is active, but must survive restrictive
	// planning profiles so the step can return its result or questions.
	{ name: "workflow_submit_result", modes: ["shared"] },
	{ name: "workflow_submit_questions", modes: ["shared"] },
	// Ferment-linked workers must always be able to return their final report.
	{ name: "submit_agent_report", modes: ["shared"] },
	// MCP gateway — discovery + proxy for MCP server tools. Available in normal
	// and implementation modes, but filtered out of both planning profiles
	// (arbitrary server calls). Read-only-qualified MCP direct tools are
	// admitted to planning profiles by the profile manager via
	// registerReadOnlyToolProvider (see src/extensions/mcp/read-only.ts).
	{ name: "mcp", modes: ["shared"] },
	// DAP debugger tools — always available in every mode/profile so the agent
	// can inspect runtime state at any time. Registered by the dap extension.
	{ name: "debug_launch", modes: ["shared"] },
	{ name: "debug_set_breakpoint", modes: ["shared"] },
	{ name: "debug_continue", modes: ["shared"] },
	{ name: "debug_locals", modes: ["shared"] },
	{ name: "debug_eval", modes: ["shared"] },
	{ name: "debug_backtrace", modes: ["shared"] },
	{ name: "debug_terminate", modes: ["shared"] },
	{ name: "step_in", modes: ["shared"] },
	{ name: "step_over", modes: ["shared"] },
	{ name: "step_out", modes: ["shared"] },
	{ name: "debug_state_at", modes: ["shared"] },
	{ name: "debug_last_error", modes: ["shared"] },
	{ name: "debug_trace_calls", modes: ["shared"] },
	{ name: "debug_watch_change", modes: ["shared"] },
	{ name: "debug_set_variable", modes: ["shared"] },
	{ name: "debug_restart", modes: ["shared"] },
	// Todo lifecycle tools — must mirror TODO_TOOL_NAMES in src/extensions/todos/tool.ts
	// These are general-purpose session tools used in all modes (adhoc chat,
	// ferment planning, and ferment implementation). The system prompt,
	// the ferment todo-sync bridge, and BUILTIN_ALLOW_TOOL_NAMES all treat
	// them as universally available. Cataloging them as `shared` ensures
	// every profile derived from getToolsForProfile includes them.
	{ name: "create_todos", modes: ["shared"] },
	{ name: "update_todos", modes: ["shared"] },
	{ name: "add_todo", modes: ["shared"] },
	{ name: "mark_todo", modes: ["shared"] },
	{ name: "clear_todos", modes: ["shared"] },
	// Read-back/reconciliation control plane, registered beside the write aliases.
	{ name: "confirm_todos", modes: ["shared"] },
	...FERMENT_V2_TOOL_NAMES.map<ToolEntry>((name) => ({ name, modes: ["shared"] })),
]

/** Tools gated behind `--plan` (adhoc planning mode). */
export const ADHOC_MODE_TOOLS: ToolEntry[] = [
	// interactive — model collects structured input from the user
	{ name: "questionnaire", modes: ["adhoc"], routing: "interactive" },
]

const ADHOC_ONLY_TOOL_NAMES = new Set(ADHOC_MODE_TOOLS.map((t) => t.name))

/**
 * True when the tool is declared adhoc-only in the catalog (e.g.
 * `questionnaire`), meaning it must NOT be re-surfaced by ferment profiles
 * whose base is `getAllTools()`. The ferment interactive-question surface is
 * `ask_user`; both being visible would give the model two competing ways to
 * ask the user.
 */
export function isAdhocOnlyToolName(name: string): boolean {
	return ADHOC_ONLY_TOOL_NAMES.has(name)
}

/**
 * Plan-submission tool available in both adhoc plan mode and ferment
 * planning phase. The model calls it when the plan is ready for user
 * review. Visible only in planning profiles — hidden in idle, worker,
 * and implementation-ferment. This is the only "write-like" tool visible
 * during planning (edit, write, bash-write are all suppressed).
 */
/** Tool name of the plan-review submission tool (registered by the
 *  permissions extension). Single source of truth for surfaces that need
 *  to recognize the plan handoff (e.g. the todos check-in boundary). */
export const SUBMIT_PLAN_TOOL_NAME = "submit_plan"

/** Framework-owned workflow control-plane tools that hand the turn over to
 *  user/orchestrator review, like submit_plan. */
export const WORKFLOW_SUBMIT_RESULT_TOOL_NAME = "workflow_submit_result"
export const WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME = "workflow_submit_questions"

/** Tools whose success ends the turn for user/orchestrator review. The
 *  check-in gate blocks these deliberately (like every other non-read-only
 *  tool): the handoff must carry reconciled todos, so a stale list cannot be
 *  frozen into the review boundary. The permissions taxonomy classifies the
 *  workflow submissions as read-only (they mutate nothing) — permission
 *  concern is mutation, gate concern is the handoff — so the gate names them
 *  explicitly instead of trusting the read-only exemption. */
export const REVIEW_HANDOFF_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBMIT_PLAN_TOOL_NAME,
	WORKFLOW_SUBMIT_RESULT_TOOL_NAME,
	WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME,
])

/** Tools whose result the user must read: a plan, a question, a
 *  confirmation, or a workflow answer. Transcript folding must never hide
 *  them. A workflow_submit_result call can end a background turn with no
 *  assistant text, so its result is the only answer the user gets. */
export const USER_DECISION_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBMIT_PLAN_TOOL_NAME,
	WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME,
	WORKFLOW_SUBMIT_RESULT_TOOL_NAME,
	"questionnaire",
	FERMENT_TOOLS.ASK_USER,
	FERMENT_TOOLS.CONFIRM_COMPLETION_CRITERIA,
	FERMENT_TOOLS.PROPOSE_SCOPING,
])

/** Case-insensitive, like `isHiddenToolBlockName`, so both checks agree on a name. */
export function isUserDecisionTool(name: string): boolean {
	return USER_DECISION_TOOL_NAMES.has(name.toLowerCase())
}

export const SHARED_PLANNING_TOOLS: ToolEntry[] = [{ name: SUBMIT_PLAN_TOOL_NAME, modes: ["adhoc"] }]

const PLANNING_CORE_TOOLS = SHARED_CORE_TOOLS.filter((tool) => tool.name !== "mcp")

/**
 * Tools gated behind the ferment lifecycle.
 *
 * `phases: ['planning']` — only visible before the first phase is activated.
 * `phases: ['implementation']` — only visible after at least one phase is activated.
 * `phases` omitted — visible in both phases.
 *
 * `routing: 'interactive'` marks the two user-facing tools; the judge model
 * overrides this in the oneshot path via the cooperative visibility layer
 * (`src/extensions/ferment/ask-user.ts`).
 */
export const FERMENT_MODE_TOOLS: ToolEntry[] = [
	// -- planning phase (before any phase is activated) --

	// Phase tracker injected by the ferment planner supplement

	// Draft scoping surface
	{ name: "propose_ferment_scoping", modes: ["ferment"], phases: ["planning"] },
	{ name: "scope_ferment", modes: ["ferment"], phases: ["planning"] },
	{ name: "update_ferment_scope_field", modes: ["ferment"], phases: ["planning"] },

	// User-facing: TUI confirmation of completion criteria
	{
		name: "confirm_ferment_completion_criteria",
		modes: ["ferment"],
		phases: ["planning"],
		routing: "interactive",
	},

	// Always-both: discovery — visible in both phases and also in idle
	{ name: "list_ferments", modes: ["ferment"] },

	// User-facing: inline clarification question
	// Included in planning phase because the planner may need to ask the user
	// for clarification before activating.  Also available in implementation
	// (phases omitted) so the implementer can ask follow-up questions.
	{
		name: "ask_user",
		modes: ["ferment"],
		phases: ["planning", "implementation"],
		routing: "interactive",
	},

	// Fires the planning → implementation transition.
	// Listed in planning even though it activates a phase; without it the
	// planner has no way to signal "start implementing".
	{ name: "activate_ferment_phase", modes: ["ferment"], phases: ["planning"] },

	// -- implementation phase (after at least one phase is activated) --

	{ name: "refine_ferment_phase", modes: ["ferment"], phases: ["implementation"] },
	{ name: "complete_ferment_phase", modes: ["ferment"], phases: ["implementation"] },
	{ name: "skip_ferment_phase", modes: ["ferment"], phases: ["implementation"] },
	{ name: "fail_ferment_phase", modes: ["ferment"], phases: ["implementation"] },
	{ name: "start_ferment_step", modes: ["ferment"], phases: ["implementation"] },
	{ name: "complete_ferment_step", modes: ["ferment"], phases: ["implementation"] },
	{ name: "verify_ferment_step", modes: ["ferment"], phases: ["implementation"] },
	{ name: "skip_ferment_step", modes: ["ferment"], phases: ["implementation"] },
	{ name: "fail_ferment_step", modes: ["ferment"], phases: ["implementation"] },
	{ name: "add_ferment_decision", modes: ["ferment"], phases: ["implementation"] },
	{ name: "add_ferment_memory", modes: ["ferment"], phases: ["implementation"] },
	{ name: "complete_ferment", modes: ["ferment"], phases: ["implementation"] },
]

/**
 * Execution / write tools.
 * `bash` and `bash_control` are shared between adhoc and ferment; the
 * remaining tools are ferment-only. The control tool is part of the bash
 * tool — it moves with `bash` in every profile, so a session that can run
 * commands can always stop, inspect, or wait on them (plan mode included;
 * bash itself is still gated per-command there by the read-only gate at
 * permissions/index.ts).
 */
export const WRITE_TOOLS: ToolEntry[] = [
	// Shared: available in both adhoc and ferment.
	// In adhoc planning mode the runtime enforces read-only on a per-call basis.
	{ name: "bash", modes: ["adhoc", "ferment"] },
	// The bash companion: admitted wherever bash is (PLAN_MODE_TOOL_SET derives
	// from this catalog, so plan mode admits its calls as well).
	{ name: "bash_control", modes: ["adhoc", "ferment"] },
	// Ferment implementation only
	{ name: "edit", modes: ["ferment"] },
	{ name: "write", modes: ["ferment"] },
	{ name: "Agent", modes: ["ferment"] },
	{ name: "resume_subagent", modes: ["ferment"] },
	{ name: "get_subagent_result", modes: ["ferment"] },
]

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

/**
 * Returns the tool entries active for the given profile.
 *
 * Profile encoding:
 * - `'idle'`                     → SHARED_CORE_TOOLS only (no write; no ferment tools)
 * - `'worker'`                   → [] (managed externally by the agents manager)
 * - `'planning-adhoc'`           → SHARED_CORE_TOOLS minus MCP + ADHOC_MODE_TOOLS + bash
 * - `'planning-ferment'`         → SHARED_CORE_TOOLS minus MCP + ferment tools visible in planning
 * - `'implementation-ferment'`   → SHARED_CORE_TOOLS + all ferment tools + all write tools
 *
 * TODO: Consider accepting a predicate/context (e.g.
 * `(entry: ToolEntry, ctx: { phase, routing, interactionMode }) => boolean`)
 * instead of only a static profile string. That would let the same tool be
 * available in interactive ferment but hidden in one-shot ferment without
 * forcing every case into static catalog buckets. For now, the combination
 * of static profiles + cooperative `disableToolName` (tool-visibility.ts)
 * handles the interactive vs. one-shot distinction adequately.
 */
export function getToolsForProfile(profile: ToolProfile): ToolEntry[] {
	switch (profile) {
		case "idle":
			return [...SHARED_CORE_TOOLS]

		case "worker":
			return []

		case "planning-adhoc":
			return [
				...PLANNING_CORE_TOOLS,
				...ADHOC_MODE_TOOLS,
				...SHARED_PLANNING_TOOLS,
				// bash (read-only gated per command) and its control tool are
				// the only write tools in adhoc planning mode
				...WRITE_TOOLS.filter((t) => t.modes.includes("adhoc")),
			]

		case "planning-ferment": {
			const ferment = FERMENT_MODE_TOOLS.filter((t) => t.phases === undefined || t.phases.includes("planning"))
			return [...PLANNING_CORE_TOOLS, ...ferment]
		}

		case "implementation-ferment":
			return [
				...SHARED_CORE_TOOLS,
				...FERMENT_MODE_TOOLS,
				// All write tools in ferment implementation mode
				...WRITE_TOOLS.filter((t) => t.modes.includes("ferment")),
			]
	}
}
