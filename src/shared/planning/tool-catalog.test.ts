import { describe, expect, it } from "vitest"
import {
	ADHOC_MODE_TOOLS,
	FERMENT_MODE_TOOLS,
	getToolsForProfile,
	isUserDecisionTool,
	SHARED_CORE_TOOLS,
	type ToolEntry,
	type ToolProfile,
	USER_DECISION_TOOL_NAMES,
	WRITE_TOOLS,
} from "./tool-catalog.js"

const namesOf = (entries: ToolEntry[]): string[] => entries.map((t) => t.name)

const TODO_TOOL_NAMES = ["create_todos", "update_todos", "add_todo", "mark_todo", "clear_todos", "confirm_todos"]
const WORKFLOW_OUTPUT_TOOL_NAMES = ["workflow_submit_result", "workflow_submit_questions", "submit_agent_report"]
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

const TOOL_NAMES = {
	sharedCore: [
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
	],
	adhocOnly: ["questionnaire"],
	fermentPlanningTools: [
		"propose_ferment_scoping",
		"scope_ferment",
		"update_ferment_scope_field",
		"confirm_ferment_completion_criteria",
		"ask_user",
		"activate_ferment_phase",
		"list_ferments",
	],
	fermentImplementationTools: [
		"refine_ferment_phase",
		"complete_ferment_phase",
		"skip_ferment_phase",
		"fail_ferment_phase",
		"start_ferment_step",
		"complete_ferment_step",
		"verify_ferment_step",
		"skip_ferment_step",
		"fail_ferment_step",
		"add_ferment_decision",
		"add_ferment_memory",
		"complete_ferment",
	],
}

describe("SHARED_CORE_TOOLS", () => {
	it("contains read-only discovery, workflow output, MCP, debug, and todo tools", () => {
		expect(SHARED_CORE_TOOLS).toHaveLength(TOOL_NAMES.sharedCore.length)
		for (const name of TOOL_NAMES.sharedCore) {
			expect(SHARED_CORE_TOOLS).toContainEqual(expect.objectContaining({ name }))
		}
	})
})

describe("ADHOC_MODE_TOOLS", () => {
	it("contains --plan-only tools", () => {
		expect(ADHOC_MODE_TOOLS).toHaveLength(1)
		for (const name of TOOL_NAMES.adhocOnly) {
			expect(ADHOC_MODE_TOOLS).toContainEqual(expect.objectContaining({ name }))
		}
	})

	it("does not contain ferment-mode tools", () => {
		const fermentTools = ["ask_user", "confirm_ferment_completion_criteria", "activate_ferment_phase"]
		for (const name of fermentTools) {
			expect(namesOf(ADHOC_MODE_TOOLS)).not.toContain(name)
		}
	})
})

describe("FERMENT_MODE_TOOLS", () => {
	const allNames = namesOf(FERMENT_MODE_TOOLS)

	const expectedPlanningTools = [
		"propose_ferment_scoping",
		"scope_ferment",
		"update_ferment_scope_field",
		"confirm_ferment_completion_criteria",
		"list_ferments",
		"ask_user",
		"activate_ferment_phase",
	]

	const expectedImplementationTools = [
		"refine_ferment_phase",
		"complete_ferment_phase",
		"skip_ferment_phase",
		"fail_ferment_phase",
		"start_ferment_step",
		"complete_ferment_step",
		"verify_ferment_step",
		"skip_ferment_step",
		"fail_ferment_step",
		"add_ferment_decision",
		"add_ferment_memory",
		"complete_ferment",
	]

	it("contains the ferment lifecycle tools", () => {
		for (const name of [...expectedPlanningTools, ...expectedImplementationTools]) {
			expect(allNames).toContain(name)
		}
	})

	it("does not contain adhoc-mode tools", () => {
		for (const name of TOOL_NAMES.adhocOnly) {
			expect(allNames).not.toContain(name)
		}
	})

	it("annotates planning-only vs implementation-only tools", () => {
		const byName = (name: string): ToolEntry => {
			const found = FERMENT_MODE_TOOLS.find((t) => t.name === name)
			if (!found) throw new Error(`Tool ${name} not found in FERMENT_MODE_TOOLS`)
			return found
		}

		// planning-only
		expect(byName("propose_ferment_scoping").phases).toEqual(["planning"])
		expect(byName("confirm_ferment_completion_criteria").phases).toEqual(["planning"])
		expect(byName("activate_ferment_phase").phases).toEqual(["planning"])

		// implementation-only
		expect(byName("refine_ferment_phase").phases).toEqual(["implementation"])
		expect(byName("start_ferment_step").phases).toEqual(["implementation"])
		expect(byName("complete_ferment").phases).toEqual(["implementation"])

		// both phases (ask_user)
		expect(byName("ask_user").phases).toEqual(["planning", "implementation"])

		// no phases field — available in both
		expect(byName("list_ferments").phases).toBeUndefined()
	})
})

describe("WRITE_TOOLS", () => {
	it("includes bash shared between adhoc and ferment", () => {
		const bash = WRITE_TOOLS.find((t) => t.name === "bash")
		expect(bash).toBeDefined()
		expect(bash?.modes).toContain("adhoc")
		expect(bash?.modes).toContain("ferment")
	})

	it("excludes edit/write/Agent/get_subagent_result from adhoc", () => {
		const fermentOnly = ["edit", "write", "Agent", "get_subagent_result"]
		for (const name of fermentOnly) {
			const tool = WRITE_TOOLS.find((t) => t.name === name)
			expect(tool).toBeDefined()
			expect(tool?.modes).not.toContain("adhoc")
		}
	})
})

describe("getToolsForProfile", () => {
	describe("idle", () => {
		it("returns only shared core tools", () => {
			const result = getToolsForProfile("idle")
			expect(result).toHaveLength(TOOL_NAMES.sharedCore.length)
			expect(namesOf(result)).toEqual(TOOL_NAMES.sharedCore)
		})

		it("does NOT include questionnaire, ask_user, bash, edit, write, Agent", () => {
			const result = getToolsForProfile("idle")
			const names = namesOf(result)
			const excluded = ["questionnaire", "ask_user", "bash", "edit", "write", "Agent"]
			expect(names).toContain("mcp")
			for (const name of excluded) {
				expect(namesOf(result)).not.toContain(name)
			}
		})
	})

	describe("worker", () => {
		it("returns empty", () => {
			expect(getToolsForProfile("worker")).toHaveLength(0)
		})
	})

	describe("planning-adhoc", () => {
		const result = getToolsForProfile("planning-adhoc")
		const names = namesOf(result)

		it("includes shared core tools other than MCP", () => {
			for (const name of TOOL_NAMES.sharedCore.filter((name) => name !== "mcp")) {
				expect(names).toContain(name)
			}
		})

		it("includes all ADHOC_MODE_TOOLS", () => {
			for (const name of TOOL_NAMES.adhocOnly) {
				expect(names).toContain(name)
			}
		})

		it("includes bash", () => {
			expect(names).toContain("bash")
		})

		it("keeps PR watch controls visible without exposing file writes", () => {
			expect(names).toContain("pr_watch")
			expect(names).not.toContain("edit")
			expect(names).not.toContain("write")
		})

		it("includes bash_control wherever bash is (the pair moves together)", () => {
			expect(names).toContain("bash_control")
			// The ferment implementation profile keeps the pair too.
			expect(namesOf(getToolsForProfile("implementation-ferment"))).toContain("bash_control")
			// Planning-ferment has neither member.
			const planningFerment = namesOf(getToolsForProfile("planning-ferment"))
			expect(planningFerment).not.toContain("bash")
			expect(planningFerment).not.toContain("bash_control")
		})

		it("does NOT include the mcp gateway", () => {
			expect(names).not.toContain("mcp")
		})

		it("includes Ferment V2 state tools but not legacy Ferment lifecycle or write tools", () => {
			for (const name of FERMENT_V2_TOOL_NAMES) {
				expect(names).toContain(name)
			}
			for (const name of ["propose_ferment_scoping", "start_ferment_step", "edit", "write"]) {
				expect(names).not.toContain(name)
			}
		})

		it("does NOT include ferment-only tools", () => {
			const fermentOnly = [
				"ask_user",
				"confirm_ferment_completion_criteria",
				"propose_ferment_scoping",
				"scope_ferment",
				"activate_ferment_phase",
			]
			for (const name of fermentOnly) {
				expect(names).not.toContain(name)
			}
		})

		it("does NOT include write tools other than bash", () => {
			const writeTools = ["edit", "write", "Agent", "get_subagent_result"]
			for (const name of writeTools) {
				expect(names).not.toContain(name)
			}
		})
	})

	describe("planning-ferment", () => {
		const result = getToolsForProfile("planning-ferment")
		const names = namesOf(result)

		it("includes shared core tools other than MCP", () => {
			for (const name of TOOL_NAMES.sharedCore.filter((name) => name !== "mcp")) {
				expect(names).toContain(name)
			}
		})

		it("does NOT include the mcp gateway", () => {
			expect(names).not.toContain("mcp")
		})

		it("includes ferment tools visible in planning", () => {
			for (const name of TOOL_NAMES.fermentPlanningTools) {
				expect(names).toContain(name)
			}
		})

		it("includes todo lifecycle tools (shared core)", () => {
			for (const name of TODO_TOOL_NAMES) {
				expect(names).toContain(name)
			}
		})

		it("does NOT include adhoc-only tools", () => {
			for (const name of TOOL_NAMES.adhocOnly) {
				expect(names).not.toContain(name)
			}
		})

		it("does NOT include write tools", () => {
			const writeTools = ["edit", "write", "Agent", "get_subagent_result", "bash"]
			for (const name of writeTools) {
				expect(names).not.toContain(name)
			}
		})

		it("does NOT include implementation-only ferment tools", () => {
			for (const name of TOOL_NAMES.fermentImplementationTools) {
				expect(names).not.toContain(name)
			}
		})
	})

	describe("implementation-ferment", () => {
		const result = getToolsForProfile("implementation-ferment")
		const names = namesOf(result)

		it("includes all SHARED_CORE_TOOLS", () => {
			for (const name of TOOL_NAMES.sharedCore) {
				expect(names).toContain(name)
			}
		})

		it("includes all FERMENT_MODE_TOOLS", () => {
			for (const name of [...TOOL_NAMES.fermentPlanningTools, ...TOOL_NAMES.fermentImplementationTools]) {
				expect(names).toContain(name)
			}
		})

		it("includes todo lifecycle tools (shared core)", () => {
			for (const name of TODO_TOOL_NAMES) {
				expect(names).toContain(name)
			}
		})

		it("includes write tools", () => {
			const writeTools = ["bash", "edit", "write", "Agent", "get_subagent_result"]
			for (const name of writeTools) {
				expect(names).toContain(name)
			}
		})

		it("does NOT include adhoc-only tools", () => {
			for (const name of TOOL_NAMES.adhocOnly) {
				expect(names).not.toContain(name)
			}
		})
	})
})

describe("routing metadata", () => {
	it("questionnaire is interactive", () => {
		const result = getToolsForProfile("planning-adhoc")
		const tool = result.find((t) => t.name === "questionnaire")
		expect(tool).toBeDefined()
		expect(tool?.routing).toBe("interactive")
	})

	it("ask_user is interactive", () => {
		const result = getToolsForProfile("planning-ferment")
		const tool = result.find((t) => t.name === "ask_user")
		expect(tool).toBeDefined()
		expect(tool?.routing).toBe("interactive")
	})

	it("confirm_ferment_completion_criteria is interactive", () => {
		const result = getToolsForProfile("planning-ferment")
		const tool = result.find((t) => t.name === "confirm_ferment_completion_criteria")
		expect(tool).toBeDefined()
		expect(tool?.routing).toBe("interactive")
	})

	it("non-interactive tools do not have routing set", () => {
		const profiles: ToolProfile[] = ["idle", "planning-adhoc", "planning-ferment", "implementation-ferment"]
		const nonInteractiveNames = ["read", "grep", "update_todos", "edit", "write"]
		for (const profile of profiles) {
			const result = getToolsForProfile(profile)
			for (const name of nonInteractiveNames) {
				const tool = result.find((t) => t.name === name)
				if (tool) {
					expect(tool.routing).toBeUndefined()
				}
			}
		}
	})
})

describe("user-decision tools", () => {
	it("pins the user-decision tool set", () => {
		expect([...USER_DECISION_TOOL_NAMES].sort()).toEqual([
			"ask_user",
			"confirm_ferment_completion_criteria",
			"propose_ferment_scoping",
			"questionnaire",
			"submit_plan",
			"workflow_submit_questions",
			"workflow_submit_result",
		])
	})
	it("recognises workflow submissions, which the user must read", () => {
		expect(isUserDecisionTool("workflow_submit_questions")).toBe(true)
		expect(isUserDecisionTool("workflow_submit_result")).toBe(true)
	})
	it("recognises decision tools by name", () => {
		expect(isUserDecisionTool("submit_plan")).toBe(true)
		expect(isUserDecisionTool("questionnaire")).toBe(true)
		expect(isUserDecisionTool("read")).toBe(false)
		expect(isUserDecisionTool("")).toBe(false)
	})
	it("ignores case, like the hidden tool block check", () => {
		expect(isUserDecisionTool("Submit_Plan")).toBe(true)
		expect(isUserDecisionTool("QUESTIONNAIRE")).toBe(true)
	})
})
