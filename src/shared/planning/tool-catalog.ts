/** Tool catalog shared by ordinary sessions and adhoc Plan mode. */

import { FERMENT_V2_TOOL_NAMES } from "../../extensions/ferment-v2/constants.js"

export type ToolProfile = "idle" | "worker" | "planning-adhoc"
export type ToolMode = "shared" | "adhoc"
export type ToolRouting = "interactive" | "n/a"

export interface ToolEntry {
	name: string
	modes: ToolMode[]
	routing?: ToolRouting
}

/** Discovery and session-control tools available in ordinary sessions. */
export const SHARED_CORE_TOOLS: ToolEntry[] = [
	{ name: "read", modes: ["shared"] },
	{ name: "grep", modes: ["shared"] },
	{ name: "find", modes: ["shared"] },
	{ name: "ls", modes: ["shared"] },
	{ name: "skill", modes: ["shared"] },
	{ name: "web_fetch", modes: ["shared"] },
	{ name: "web_search", modes: ["shared"] },
	{ name: "pr_watch", modes: ["shared"] },
	{ name: "list_agents", modes: ["shared"] },
	{ name: "message_agent", modes: ["shared"] },
	{ name: "watch_session", modes: ["shared"] },
	{ name: "list_past_sessions", modes: ["shared"] },
	{ name: "read_session", modes: ["shared"] },
	{ name: "workflow_submit_result", modes: ["shared"] },
	{ name: "workflow_submit_questions", modes: ["shared"] },
	{ name: "mcp", modes: ["shared"] },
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
	{ name: "create_todos", modes: ["shared"] },
	{ name: "update_todos", modes: ["shared"] },
	{ name: "add_todo", modes: ["shared"] },
	{ name: "mark_todo", modes: ["shared"] },
	{ name: "clear_todos", modes: ["shared"] },
	{ name: "confirm_todos", modes: ["shared"] },
	...FERMENT_V2_TOOL_NAMES.map<ToolEntry>((name) => ({ name, modes: ["shared"] })),
]

/** Tools gated behind adhoc Plan mode. */
export const ADHOC_MODE_TOOLS: ToolEntry[] = [{ name: "questionnaire", modes: ["adhoc"], routing: "interactive" }]

export const SUBMIT_PLAN_TOOL_NAME = "submit_plan"
export const WORKFLOW_SUBMIT_RESULT_TOOL_NAME = "workflow_submit_result"
export const WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME = "workflow_submit_questions"

/** Tools that hand the turn over for user or orchestrator review. */
export const REVIEW_HANDOFF_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBMIT_PLAN_TOOL_NAME,
	WORKFLOW_SUBMIT_RESULT_TOOL_NAME,
	WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME,
])

/** Results that transcript folding must always leave visible. */
export const USER_DECISION_TOOL_NAMES: ReadonlySet<string> = new Set([
	SUBMIT_PLAN_TOOL_NAME,
	WORKFLOW_SUBMIT_QUESTIONS_TOOL_NAME,
	WORKFLOW_SUBMIT_RESULT_TOOL_NAME,
	"questionnaire",
])

export function isUserDecisionTool(name: string): boolean {
	return USER_DECISION_TOOL_NAMES.has(name.toLowerCase())
}

export const SHARED_PLANNING_TOOLS: ToolEntry[] = [{ name: SUBMIT_PLAN_TOOL_NAME, modes: ["adhoc"] }]
export const WRITE_TOOLS: ToolEntry[] = [
	{ name: "bash", modes: ["adhoc"] },
	{ name: "bash_control", modes: ["adhoc"] },
]

const PLANNING_CORE_TOOLS = SHARED_CORE_TOOLS.filter((tool) => tool.name !== "mcp")

export function getToolsForProfile(profile: ToolProfile): ToolEntry[] {
	switch (profile) {
		case "idle":
			return [...SHARED_CORE_TOOLS]
		case "worker":
			return []
		case "planning-adhoc":
			return [...PLANNING_CORE_TOOLS, ...ADHOC_MODE_TOOLS, ...SHARED_PLANNING_TOOLS, ...WRITE_TOOLS]
	}
}
