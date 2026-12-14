import { describe, expect, it } from "vitest"
import {
	ADHOC_MODE_TOOLS,
	getToolsForProfile,
	isUserDecisionTool,
	SHARED_CORE_TOOLS,
	type ToolEntry,
	type ToolProfile,
	WRITE_TOOLS,
} from "./tool-catalog.js"

const namesOf = (entries: ToolEntry[]): string[] => entries.map((tool) => tool.name)
const TODO_TOOL_NAMES = ["create_todos", "update_todos", "add_todo", "mark_todo", "clear_todos", "confirm_todos"]
const WORKFLOW_OUTPUT_TOOL_NAMES = ["workflow_submit_result", "workflow_submit_questions"]
const FERMENT_V2_TOOL_NAMES = ["get_ferment_v2", "update_ferment_v2", "respond_to_ferment_v2_finding"]
const DAP_TOOL_NAMES = [
	"debug_launch",
	"debug_set_breakpoint",
	"debug_continue",
	"debug_locals",
	"debug_eval",
	"debug_backtrace",
	"debug_terminate",
	"step_in",
	"step_over",
	"step_out",
	"debug_state_at",
	"debug_last_error",
	"debug_trace_calls",
	"debug_watch_change",
	"debug_set_variable",
	"debug_restart",
]
const SHARED_NAMES = [
	"read",
	"grep",
	"find",
	"ls",
	"skill",
	"web_fetch",
	"web_search",
	"pr_watch",
	"list_agents",
	"message_agent",
	"watch_session",
	"list_past_sessions",
	"read_session",
	...WORKFLOW_OUTPUT_TOOL_NAMES,
	"mcp",
	...DAP_TOOL_NAMES,
	...TODO_TOOL_NAMES,
	...FERMENT_V2_TOOL_NAMES,
]
describe("SHARED_CORE_TOOLS", () => {
	it("contains discovery, workflow, MCP, debug, Todo, and V2 tools", () => {
		expect(namesOf(SHARED_CORE_TOOLS)).toEqual(SHARED_NAMES)
	})
})

describe("ADHOC_MODE_TOOLS", () => {
	it("contains the interactive Plan questionnaire only", () => {
		expect(ADHOC_MODE_TOOLS).toEqual([{ name: "questionnaire", modes: ["adhoc"], routing: "interactive" }])
	})
})

describe("WRITE_TOOLS", () => {
	it("contains only Plan's read-only-gated bash pair", () => {
		expect(WRITE_TOOLS).toEqual([
			{ name: "bash", modes: ["adhoc"] },
			{ name: "bash_control", modes: ["adhoc"] },
		])
	})
})

describe("getToolsForProfile", () => {
	it("idle returns only the shared core", () => {
		expect(namesOf(getToolsForProfile("idle"))).toEqual(SHARED_NAMES)
	})

	it("worker leaves tool management to the Agent manager", () => {
		expect(getToolsForProfile("worker")).toEqual([])
	})

	it("planning-adhoc keeps read-only tools, V2 tools, submit_plan, and bash control", () => {
		const names = namesOf(getToolsForProfile("planning-adhoc"))
		for (const name of SHARED_NAMES.filter((name) => name !== "mcp")) expect(names).toContain(name)
		for (const name of ["questionnaire", "submit_plan", "bash", "bash_control"]) expect(names).toContain(name)
		expect(names).not.toContain("mcp")
	})

	it("planning-adhoc does not expose write or agent-management tools", () => {
		const names = namesOf(getToolsForProfile("planning-adhoc"))
		for (const name of ["edit", "write", "Agent", "get_subagent_result"]) {
			expect(names).not.toContain(name)
		}
	})
})

describe("routing metadata", () => {
	it("marks only questionnaire as interactive", () => {
		const profiles: ToolProfile[] = ["idle", "worker", "planning-adhoc"]
		for (const profile of profiles) {
			for (const tool of getToolsForProfile(profile)) {
				expect(tool.routing).toBe(tool.name === "questionnaire" ? "interactive" : undefined)
			}
		}
	})
})

describe("user decision tools", () => {
	it("keeps Plan and workflow answers visible", () => {
		for (const name of ["submit_plan", "questionnaire", "workflow_submit_questions", "workflow_submit_result"]) {
			expect(isUserDecisionTool(name)).toBe(true)
		}
		expect(isUserDecisionTool("Submit_Plan")).toBe(true)
	})

	it("does not classify ordinary reads or empty names as user decisions", () => {
		for (const name of ["read", ""]) {
			expect(isUserDecisionTool(name)).toBe(false)
		}
	})
})
