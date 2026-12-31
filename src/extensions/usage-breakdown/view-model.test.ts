import { describe, expect, it } from "vitest"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyEntry,
	type ContextAssemblyToolSurface,
} from "../context-assembly.js"
import type { UsageBreakdownEntry, UsageBreakdownOutputRow, UsageBreakdownRow, UsageCategory } from "./attribution.js"
import type { PriceList } from "./prices.js"
import type { SubagentTotals } from "./subagents.js"
import {
	type BuildUsageViewInput,
	buildUsageView,
	type UsageGroup,
	type UsageViewNode,
	type UsageViewRow,
} from "./view-model.js"

const PRICES: PriceList = new Map([
	["priced-model", { input: 0.000002, cachedInput: 0.0000005, output: 0.000004 }],
	["Other-Priced-Model", { input: 0.001, cachedInput: 0.0005, output: 0.002 }],
])

function row(category: UsageCategory, input: number, name?: string): UsageBreakdownRow {
	return { category, chars: input * 4, input, ...(name === undefined ? {} : { name }) }
}

function output(kind: UsageBreakdownOutputRow["kind"], tokens: number, name?: string): UsageBreakdownOutputRow {
	return { kind, chars: tokens * 4, tokens, ...(name === undefined ? {} : { name }) }
}

function makeEntry(overrides?: Partial<UsageBreakdownEntry>): UsageBreakdownEntry {
	return {
		schemaVersion: 1,
		model: "test-model",
		provider: "test",
		timestamp: 1,
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		measured: true,
		charsPerToken: 4,
		input: [],
		output: [],
		...overrides,
	}
}

function wrapped(data: unknown): unknown {
	return { type: "custom", customType: "usage_breakdown", data }
}

function wrappedContextAssembly(data: ContextAssemblyEntry): unknown {
	return { type: "custom", customType: CONTEXT_ASSEMBLY_ENTRY_TYPE, data }
}

function compositionEntry(overrides: Partial<ContextAssemblyEntry> = {}): ContextAssemblyEntry {
	return {
		schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
		reason: "composition",
		promptHash: "prompt",
		systemPrompt: { chars: 300, tokensEstimated: 75 },
		sections: [
			{ name: "(intro)", chars: 40, tokensEstimated: 10 },
			{ name: "## Guidelines", chars: 60, tokensEstimated: 15 },
			{ name: "## Project Guidelines", chars: 100, tokensEstimated: 25 },
			{ name: "## Skills", chars: 100, tokensEstimated: 25 },
		],
		components: [
			{ kind: "contextFile", name: "/workspace/repo/AGENTS.md", chars: 20, tokensEstimated: 5 },
			{ kind: "skill", name: "alpha", chars: 30, tokensEstimated: 8 },
			{ kind: "skill", name: "beta", chars: 70, tokensEstimated: 18 },
		],
		...overrides,
	}
}

function toolSurface(name: string, descriptionChars = 0, schemaChars = 0): ContextAssemblyToolSurface {
	return {
		name,
		descriptionChars,
		schemaChars,
		tokensEstimated: Math.ceil((name.length + descriptionChars + schemaChars) / 4),
	}
}

function toolChars(tool: ContextAssemblyToolSurface): number {
	return tool.name.length + tool.descriptionChars + tool.schemaChars
}

function prefixChangeEntry(tools: ContextAssemblyToolSurface[]): ContextAssemblyEntry {
	return {
		schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
		reason: "prefix-change",
		promptHash: "prompt",
		prefixHash: "prefix",
		systemPrompt: { chars: 300, tokensEstimated: 75 },
		tools,
	}
}

function child(node: UsageViewNode, label: string): UsageViewNode {
	const result = node.children.find((candidate) => candidate.label === label)
	if (!result) throw new Error(`Missing ${label} child of ${node.label}`)
	return result
}

function build(entries: unknown[], input?: Partial<BuildUsageViewInput>, branch = entries) {
	return buildUsageView({
		sessionEntries: entries,
		branchEntries: branch,
		contextUsage: undefined,
		model: "test-model",
		modelContextWindow: 100_000,
		...input,
	})
}

function group(rows: UsageViewRow[], name: UsageGroup): UsageViewRow {
	const result = rows.find((candidate) => candidate.group === name)
	if (!result) throw new Error(`Missing ${name} row`)
	return result
}

describe("buildUsageView", () => {
	it("returns six empty rows when there are no entries", () => {
		const view = build([])

		expect(view.hasData).toBe(false)
		expect(view.rows.map((row) => row.group)).toEqual([
			"systemPrompt",
			"systemTools",
			"mcpTools",
			"rules",
			"skills",
			"messages",
		])
		expect(view.used).toBe(0)
		expect(view.stale).toBe(false)
		expect(view.output).toEqual([])
		expect(view.rows.every((row) => row.now === 0 && row.session === 0 && row.cached === 0)).toBe(true)
		expect(Object.values(view.session).every((value) => value === 0)).toBe(true)
		expect(view.directMcpTools).toEqual([])
	})

	it("uses recorded direct MCP names for both the current group split and group totals", () => {
		const read = toolSurface("read", 36)
		const stock = toolSurface("warehouse_get_stock", 81)
		const entry = makeEntry({
			input: [
				{ ...row("toolDefinitions", 10), chars: toolChars(read) },
				{ ...row("mcpTools", 20), chars: toolChars(stock) },
			],
			directMcpTools: [{ name: "warehouse_get_stock", server: "warehouse" }],
		})
		const { directMcpTools: _directMcpTools, ...withoutField } = entry
		const context = wrappedContextAssembly(prefixChangeEntry([read, stock]))

		const view = build([context, wrapped(entry)])
		const plain = build([context, wrapped(withoutField)])
		const systemTools = group(view.rows, "systemTools")
		const mcpTools = group(view.rows, "mcpTools")

		expect(systemTools.children).toMatchObject([{ label: "read", now: 10, session: 10 }])
		expect(child(child(mcpTools, "warehouse"), "warehouse_get_stock")).toMatchObject({ now: 20, session: 20 })
		for (const name of ["systemTools", "mcpTools"] as const) {
			const attributed = group(view.rows, name)
			const original = group(plain.rows, name)
			expect({ now: attributed.now, session: attributed.session, cached: attributed.cached }).toEqual({
				now: original.now,
				session: original.session,
				cached: original.cached,
			})
		}
	})

	it("keeps earlier direct MCP definitions on the MCP side after a later call removes them", () => {
		const read = toolSurface("read", 36)
		const stock = toolSurface("warehouse_get_stock", 81)
		const firstContext = wrappedContextAssembly(prefixChangeEntry([read, stock]))
		const first = wrapped(
			makeEntry({
				input: [
					{ ...row("toolDefinitions", 10), chars: toolChars(read) },
					{ ...row("mcpTools", 20), chars: toolChars(stock) },
				],
				directMcpTools: [{ name: "warehouse_get_stock", server: "warehouse" }],
			}),
		)
		const secondContext = wrappedContextAssembly(prefixChangeEntry([read]))
		const second = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 10), chars: toolChars(read) }] }))

		const view = build([firstContext, first, secondContext, second])

		expect(child(group(view.rows, "systemTools"), "read")).toMatchObject({ now: 10, session: 20 })
		expect(child(child(group(view.rows, "mcpTools"), "warehouse"), "warehouse_get_stock")).toMatchObject({
			now: 0,
			session: 20,
		})
	})

	it("collects cleaned direct MCP tool names once in first-appearance order", () => {
		const first = wrapped(
			makeEntry({
				directMcpTools: [{ name: "\x1b[31mwarehouse_get_stock\x1b[0m" }, { name: "audit\nlist" }],
			}),
		)
		const second = wrapped(
			makeEntry({
				directMcpTools: [{ name: "warehouse_get_stock" }, { name: "warehouse_list_stock" }],
			}),
		)

		expect(build([first, second]).directMcpTools).toEqual(["warehouse_get_stock", "audit list", "warehouse_list_stock"])
	})

	it("maps every category into its group and named message child", () => {
		const entry = makeEntry({
			input: [
				row("systemPrompt", 1),
				row("toolDefinitions", 2),
				row("mcpTools", 3),
				row("rules", 4, "projectGuidelines"),
				row("rules", 5, "agents-rule"),
				row("rules", 6, "behaviour"),
				row("skills", 7, "catalogue"),
				row("skills", 8, "skill_autoload"),
				row("userPrompt", 9),
				row("assistantText", 10),
				row("assistantThinking", 11),
				row("assistantToolCall", 12, "read"),
				row("toolResult", 13, "read"),
				row("guidance", 14, "reminder"),
				row("compactionSummary", 15),
				row("branchSummary", 16),
				row("userBash", 17),
			],
		})

		const view = build([wrapped(entry)])

		expect(group(view.rows, "systemPrompt").now).toBe(1)
		expect(group(view.rows, "systemTools").now).toBe(2)
		expect(group(view.rows, "mcpTools").now).toBe(3)
		expect(group(view.rows, "rules").children.map((child) => child.label)).toEqual([
			"Behaviours",
			"Agent rules",
			"Project guidelines",
		])
		expect(group(view.rows, "skills").children.map((child) => child.label)).toEqual(["Loaded skills", "Skill list"])
		const messages = group(view.rows, "messages")
		expect(messages.children.map((child) => child.label)).toEqual([
			"User prompts",
			"Assistant text",
			"Assistant thinking",
			"Tool calls",
			"Tool results",
			"Guidance",
			"Summaries",
			"Shell commands",
		])
		expect(messages.children.find((child) => child.label === "Tool calls")?.children[0]?.label).toBe("read")
		expect(messages.children.find((child) => child.label === "Summaries")?.now).toBe(31)
		for (const parent of view.rows.filter((row) => row.children.length > 0)) {
			expect(parent.now).toBe(parent.children.reduce((sum, child) => sum + child.now, 0))
			expect(parent.session).toBe(parent.children.reduce((sum, child) => sum + child.session, 0))
			expect(parent.cached).toBe(parent.children.reduce((sum, child) => sum + child.cached, 0))
		}
	})

	it("sums session and cached figures but takes now from the last entry only", () => {
		const first = makeEntry({
			usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			input: [{ ...row("systemPrompt", 10), cacheRead: 4, cacheWrite: 2 }],
			output: [output("text", 100)],
		})
		const second = makeEntry({
			usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 },
			input: [{ ...row("systemPrompt", 20), cacheRead: 6, cacheWrite: 3 }],
			output: [output("text", 1)],
		})

		const view = build([wrapped(first), wrapped(second)])
		const system = group(view.rows, "systemPrompt")

		expect(system.now).toBe(29)
		expect(system.session).toBe(45)
		expect(system.cached).toBe(10)
		expect(view.session).toMatchObject({ calls: 2, input: 6, cacheRead: 10, cacheWrite: 12, output: 8 })
		expect(view.output).toEqual([{ label: "Text", tokens: 101, cost: 0 }])
	})

	it("adds the last response's output to the current message context", () => {
		const entry = makeEntry({
			output: [output("text", 3), output("thinking", 4), output("toolCall", 5, "bash")],
		})

		const messages = group(build([wrapped(entry)]).rows, "messages")

		expect(messages.children.find((child) => child.label === "Assistant text")?.now).toBe(3)
		expect(messages.children.find((child) => child.label === "Assistant thinking")?.now).toBe(4)
		expect(messages.children.find((child) => child.label === "Tool calls")?.children).toMatchObject([
			{ label: "bash", now: 5 },
		])
	})

	it.each([
		{ tokens: 25, expected: 10 },
		{ tokens: 15, expected: 0 },
		{ tokens: 10, expected: 0 },
	])("accounts for context added after the last call at $tokens tokens", ({ tokens, expected }) => {
		const entry = makeEntry({ input: [row("systemPrompt", 10)], output: [output("text", 5)] })
		const view = build([wrapped(entry)], { contextUsage: { tokens, contextWindow: 100 } })
		const since = group(view.rows, "messages").children.find((child) => child.label === "Since the last model call")

		expect(since?.now ?? 0).toBe(expected)
	})

	it.each([
		{ tokens: null, expected: true },
		{ tokens: 97, expected: true },
		{ tokens: 99, expected: false },
		{ tokens: 100, expected: false },
	])("marks figures stale as $expected with a context estimate of $tokens", ({ tokens, expected }) => {
		const entry = makeEntry({ usage: { input: 80, cacheRead: 10, cacheWrite: 5, output: 5 } })
		const view = build([wrapped(entry)], { contextUsage: { tokens, contextWindow: 1000 } })

		expect(view.stale).toBe(expected)
	})

	it("reports an unknown context size after compaction when the branch has no entry", () => {
		const view = build([], { contextUsage: { tokens: null, contextWindow: 100 }, modelContextWindow: 1000 })

		expect(view).toMatchObject({
			contextUnknown: true,
			contextWindow: 100,
			used: 0,
			free: undefined,
			stale: false,
		})
	})

	it("keeps calls from a left branch in session figures but not current figures", () => {
		const first = makeEntry({ input: [row("systemPrompt", 10)] })
		const second = makeEntry({ input: [row("systemPrompt", 20)] })

		const view = build([wrapped(first), wrapped(second)], {}, [wrapped(first)])

		expect(view.session.calls).toBe(2)
		expect(group(view.rows, "systemPrompt").session).toBe(30)
		expect(group(view.rows, "systemPrompt").now).toBe(10)
	})

	it("uses the reported window, then the model window, then no window", () => {
		const entry = wrapped(makeEntry({ input: [row("systemPrompt", 10)] }))
		const reported = build([entry], { contextUsage: { tokens: 10, contextWindow: 500 }, modelContextWindow: 1000 })
		const model = build([entry], { contextUsage: { tokens: 10, contextWindow: 0 }, modelContextWindow: 1000 })
		const unknown = build([entry], { modelContextWindow: undefined, contextUsage: undefined })

		expect(reported).toMatchObject({ contextWindow: 500, free: 490 })
		expect(model).toMatchObject({ contextWindow: 1000, free: 990 })
		expect(unknown).toMatchObject({ contextWindow: undefined, free: undefined })
	})

	it("clamps free space when the current context exceeds the window", () => {
		const view = build([wrapped(makeEntry({ input: [row("systemPrompt", 30)] }))], { modelContextWindow: 20 })

		expect(view.used).toBe(30)
		expect(view.free).toBe(0)
	})

	it("counts only assistant messages that have usage", () => {
		const assistant = (usage: unknown) => ({ type: "message", message: { role: "assistant", usage } })
		const entries = [
			assistant({ input: 1 }),
			assistant(undefined),
			assistant(null),
			{ ...assistant({ input: 1 }), message: { role: "user", usage: { input: 1 } } },
		]

		expect(build(entries).session.assistantMessages).toBe(1)
	})

	it("cleans tool, guidance, and model names from the session log", () => {
		const unsafe = "name\x1b]52;c;AAAA\x07\x1b[31m\nnext"
		const entry = makeEntry({
			input: [row("assistantToolCall", 1, unsafe), row("guidance", 1, unsafe)],
			output: [output("toolCall", 1, unsafe)],
		})
		const view = build([wrapped(entry)], { model: unsafe })
		const labels = [
			...group(view.rows, "messages").children.flatMap((child) => child.children.map((grandchild) => grandchild.label)),
			view.model ?? "",
		]

		for (const label of labels) {
			expect(label).not.toContain("\x1b")
			expect(label).not.toContain("\x07")
			expect(label).not.toContain("\n")
		}

		const controlsOnly = "\x1b]52;c;AAAA\x07\x1b[31m\n"
		const other = build([wrapped(makeEntry({ input: [row("assistantToolCall", 1, controlsOnly)] }))])
		const toolCalls = group(other.rows, "messages").children.find((child) => child.label === "Tool calls")
		expect(toolCalls?.children[0]?.label).toBe("Other")
		expect(build([], { model: controlsOnly }).model).toBeUndefined()
	})

	it.each([
		{ category: "assistantToolCall" as const, childLabel: "Tool calls" },
		{ category: "toolResult" as const, childLabel: "Tool results" },
	])("keeps a real Other name separate from unnamed $category rows", ({ category, childLabel }) => {
		const entry = makeEntry({ input: [row(category, 60, "Other"), row(category, 40)] })
		const messages = group(build([wrapped(entry)]).rows, "messages")
		const namedRows = messages.children.find((child) => child.label === childLabel)

		expect(namedRows?.children).toMatchObject([
			{ label: '"Other"', now: 60, session: 60 },
			{ label: "Other", now: 40, session: 40 },
		])
	})

	it("attributes the reported context when the current branch has no entry", () => {
		const entry = wrapped(makeEntry({ input: [row("userPrompt", 10)] }))
		const view = build([entry], { contextUsage: { tokens: 50, contextWindow: 100 } }, [])
		const messages = group(view.rows, "messages")

		expect(messages.now).toBe(0)
		expect(messages.children.some((child) => child.label === "Since the last model call")).toBe(false)
		expect(group(view.rows, "unattributed").now).toBe(50)
		expect(view.used).toBe(50)
	})

	it("shows reported context without any recorded entries", () => {
		const view = build([], { contextUsage: { tokens: 80, contextWindow: 100 } })

		expect(view.hasData).toBe(false)
		expect(view.used).toBe(80)
		expect(group(view.rows, "unattributed").now).toBe(80)
	})

	it("treats negative token figures as zero", () => {
		const entry = makeEntry({
			input: [row("systemPrompt", -100), { ...row("toolDefinitions", 0), cacheRead: -5 }],
		})
		const view = build([wrapped(entry)], { modelContextWindow: 100 })

		expect(view.used).toBe(0)
		expect(view.used).toBeGreaterThanOrEqual(0)
		expect(view.free).toBe(100)
		expect(view.free).toBeLessThanOrEqual(100)
	})

	it("treats token counts above the maximum safe integer as zero", () => {
		const view = build([wrapped(makeEntry({ input: [row("systemPrompt", 1e308)] }))])
		const pending: unknown[] = [view]

		expect(group(view.rows, "systemPrompt")).toMatchObject({ now: 0, session: 0, cached: 0 })
		while (pending.length > 0) {
			const value = pending.pop()
			if (typeof value === "number") expect(Number.isFinite(value)).toBe(true)
			else if (typeof value === "object" && value !== null) pending.push(...Object.values(value))
		}
	})

	it("counts only assistant messages that would have an attribution entry", () => {
		const assistant = (usage: unknown, stopReason = "stop") => ({
			type: "message",
			message: { role: "assistant", stopReason, usage },
		})
		const entries = [
			assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }),
			assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, "error"),
			assistant({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
			assistant(undefined),
		]

		expect(build(entries).session.assistantMessages).toBe(1)
	})

	it("sorts grandchildren by session tokens and then by label", () => {
		const entry = makeEntry({
			input: [
				row("assistantToolCall", 10, "z-equal"),
				row("assistantToolCall", 5, "middle"),
				row("assistantToolCall", 10, "a-equal"),
			],
		})
		const messages = group(build([wrapped(entry)]).rows, "messages")
		const toolCalls = messages.children.find((child) => child.label === "Tool calls")

		expect(toolCalls?.children.map((child) => child.label)).toEqual(["a-equal", "z-equal", "middle"])
	})

	it("keeps Other last when it has more session tokens than every named skill", () => {
		const first = wrapped(makeEntry({ input: [{ ...row("skills", 30, "catalogue"), chars: 100 }] }))
		const context = wrappedContextAssembly(
			compositionEntry({
				components: [
					{ kind: "skill", name: "alpha", chars: 50, tokensEstimated: 12 },
					{ kind: "skill", name: "beta", chars: 50, tokensEstimated: 13 },
				],
			}),
		)
		const second = wrapped(makeEntry({ input: [{ ...row("skills", 20, "catalogue"), chars: 100 }] }))

		const view = build([first, context, second], {}, [context, second])
		const skills = child(group(view.rows, "skills"), "Skill list").children

		expect(skills.map((node) => node.label)).toEqual(["alpha", "beta", "Other"])
		expect(skills.map((node) => node.session)).toEqual([10, 10, 30])
	})

	it("passes subagent totals through without including them in session figures", () => {
		const entry = wrapped(
			makeEntry({
				model: "priced-model",
				provider: KIMCHI_PROVIDER_ID,
				usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
				input: [row("systemPrompt", 10)],
			}),
		)
		const withoutSubagents = build([entry], { prices: PRICES })
		const subagents: SubagentTotals = {
			runs: [
				{
					id: "a",
					label: "Reviewer",
					description: undefined,
					status: "completed",
					readable: true,
					nestedUnreadable: 0,
					calls: 2,
					input: 500,
					cacheRead: 100,
					output: 50,
					models: [],
					cost: 0.12,
					unpricedCalls: 0,
					unpricedModels: [],
					cacheWritesAsInput: false,
				},
			],
			calls: 2,
			input: 500,
			cacheRead: 100,
			output: 50,
			cost: 0.12,
			unpricedCalls: 0,
			unpricedModels: [],
			cacheWritesAsInput: false,
			unreadable: 0,
		}

		const view = build([entry], { prices: PRICES, subagents })

		expect(view.subagents).toBe(subagents)
		expect({ ...view, subagents: undefined }).toEqual(withoutSubagents)
	})

	it("omits a messages child whose current and session figures are both zero", () => {
		const entry = makeEntry({ output: [output("text", 0)] })
		const messages = group(build([wrapped(entry)]).rows, "messages")

		expect(messages.children.some((child) => child.label === "Assistant text")).toBe(false)
	})

	it("shows an unattributed row only for non-zero data and accepts unknown categories", () => {
		const unknown = makeEntry({
			input: [{ category: "futureCategory", chars: 4, input: 9 } as unknown as UsageBreakdownRow],
		})
		const view = build([wrapped(unknown)])
		const empty = build([wrapped(makeEntry({ input: [row("systemPrompt", 1)] }))])

		expect(group(view.rows, "unattributed")).toMatchObject({ now: 9, session: 9 })
		expect(empty.rows.some((row) => row.group === "unattributed")).toBe(false)
	})

	it("splits five input rows into named rows without changing group totals", () => {
		const read = toolSurface("read", 36)
		const bash = toolSurface("bash", 36)
		const createIssue = toolSurface("mcp__github__create_issue", 10)
		const listIssues = toolSurface("mcp__github__list_issues", 10)
		const input = [
			{ ...row("systemPrompt", 20), chars: 100, cacheRead: 4 },
			{ ...row("toolDefinitions", 20), chars: toolChars(read) + toolChars(bash), cacheRead: 4 },
			{ ...row("mcpTools", 20), chars: toolChars(createIssue) + toolChars(listIssues), cacheRead: 4 },
			{ ...row("rules", 20, "projectGuidelines"), chars: 100, cacheRead: 4 },
			{ ...row("skills", 20, "catalogue"), chars: 100, cacheRead: 4 },
		]
		const usage = wrapped(makeEntry({ input }))
		const contextEntries = [
			wrappedContextAssembly(compositionEntry()),
			wrappedContextAssembly(prefixChangeEntry([read, bash, createIssue, listIssues])),
		]

		const namedView = build([...contextEntries, usage])
		const plainView = build([usage])

		const systemPrompt = group(namedView.rows, "systemPrompt")
		expect(systemPrompt.children.map((node) => node.label)).toEqual(["Guidelines", "Intro"])
		const systemTools = group(namedView.rows, "systemTools")
		expect(systemTools.children.map((node) => node.label)).toEqual(["bash", "read"])
		const mcpTools = group(namedView.rows, "mcpTools")
		expect(mcpTools.children.map((node) => node.label)).toEqual(["github"])
		expect(mcpTools.children[0].children.map((node) => node.label)).toEqual(["create_issue", "list_issues"])
		const projectGuidelines = child(group(namedView.rows, "rules"), "Project guidelines")
		expect(projectGuidelines.children.map((node) => node.label)).toEqual(["repo/AGENTS.md", "Other"])
		const skillList = child(group(namedView.rows, "skills"), "Skill list")
		expect(skillList.children.map((node) => node.label)).toEqual(["beta", "alpha"])

		for (const name of ["systemPrompt", "systemTools", "mcpTools", "rules", "skills"] as const) {
			const named = group(namedView.rows, name)
			const plain = group(plainView.rows, name)
			expect({ now: named.now, session: named.session, cached: named.cached }).toEqual({
				now: plain.now,
				session: plain.session,
				cached: plain.cached,
			})
			for (const field of ["now", "session", "cached"] as const) {
				expect(named.children.reduce((sum, node) => sum + node[field], 0)).toBe(named[field])
			}
		}
	})

	it("combines tools whose cleaned labels are equal", () => {
		const plain = toolSurface("read")
		const coloured = toolSurface("\x1b[31mread\x1b[0m")
		const usage = wrapped(
			makeEntry({ input: [{ ...row("toolDefinitions", 30), chars: toolChars(plain) + toolChars(coloured) }] }),
		)
		const view = build([wrappedContextAssembly(prefixChangeEntry([plain, coloured])), usage])
		const tools = group(view.rows, "systemTools")

		expect(tools.children).toHaveLength(1)
		expect(child(tools, "read")).toMatchObject({ now: 30, session: 30 })
	})

	it("keeps a real MCP server named Other separate from unnamed figures", () => {
		const one = toolSurface("mcp__Other__one")
		const two = toolSurface("mcp__Other__two")
		const first = wrapped(makeEntry({ input: [{ ...row("mcpTools", 10), chars: toolChars(one) }] }))
		const second = wrapped(makeEntry({ input: [{ ...row("mcpTools", 30), chars: toolChars(one) + toolChars(two) }] }))
		const namedView = build([first, wrappedContextAssembly(prefixChangeEntry([one, two])), second])
		const plainView = build([first, second])
		const mcpTools = group(namedView.rows, "mcpTools")
		const server = child(mcpTools, '"Other"')

		expect(server).toMatchObject({ now: 30, session: 30 })
		expect(server.children.map((node) => node.label)).toEqual(["one", "two"])
		expect(child(mcpTools, "Other")).toMatchObject({ now: 0, session: 10 })
		expect(mcpTools.children).toHaveLength(2)
		for (const named of namedView.rows) {
			const plain = group(plainView.rows, named.group)
			expect({ now: named.now, session: named.session, cached: named.cached }).toEqual({
				now: plain.now,
				session: plain.session,
				cached: plain.cached,
			})
		}
	})

	it("puts figures from calls before any known names under Other", () => {
		const read = toolSurface("read")
		const createIssue = toolSurface("mcp__github__create_issue")
		const inputRows = (input: number, cached: number): UsageBreakdownRow[] => [
			{ ...row("systemPrompt", input - cached), chars: 100, cacheRead: cached },
			{ ...row("toolDefinitions", input - cached), chars: toolChars(read), cacheRead: cached },
			{ ...row("mcpTools", input - cached), chars: toolChars(createIssue), cacheRead: cached },
			{
				...row("rules", input - cached, "projectGuidelines"),
				chars: 100,
				cacheRead: cached,
			},
			{ ...row("skills", input - cached, "catalogue"), chars: 100, cacheRead: cached },
		]
		const fullCoverage = compositionEntry({
			components: [
				{ kind: "contextFile", name: "/workspace/repo/AGENTS.md", chars: 100, tokensEstimated: 25 },
				{ kind: "skill", name: "alpha", chars: 100, tokensEstimated: 25 },
			],
		})
		const first = wrapped(makeEntry({ input: inputRows(10, 2) }))
		const second = wrapped(makeEntry({ input: inputRows(20, 4) }))

		const view = build([
			first,
			wrappedContextAssembly(fullCoverage),
			wrappedContextAssembly(prefixChangeEntry([read, createIssue])),
			second,
		])

		const splitNodes = [
			group(view.rows, "systemPrompt"),
			group(view.rows, "systemTools"),
			group(view.rows, "mcpTools"),
			child(group(view.rows, "rules"), "Project guidelines"),
			child(group(view.rows, "skills"), "Skill list"),
		]
		for (const node of splitNodes) expect(child(node, "Other")).toMatchObject({ now: 0, session: 10, cached: 2 })
		for (const name of ["systemPrompt", "systemTools", "mcpTools", "rules", "skills"] as const) {
			expect(group(view.rows, name)).toMatchObject({ now: 20, session: 30, cached: 6 })
		}
	})

	it("puts figures under Other when names are cleared between calls", () => {
		const read = toolSurface("read")
		const first = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 10), chars: toolChars(read) }] }))
		const second = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 20), chars: toolChars(read) }] }))
		const view = build([
			wrappedContextAssembly(prefixChangeEntry([read])),
			first,
			wrappedContextAssembly(prefixChangeEntry([])),
			second,
		])
		const tools = group(view.rows, "systemTools")

		expect(child(tools, "read")).toMatchObject({ now: 0, session: 10 })
		expect(child(tools, "Other")).toMatchObject({ now: 20, session: 20 })
		expect(tools).toMatchObject({ now: 20, session: 30 })
	})

	it("uses the tool list in force at each call when a tool is added", () => {
		const read = toolSurface("read")
		const bash = toolSurface("bash")
		const first = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 10), chars: toolChars(read) }] }))
		const second = wrapped(
			makeEntry({ input: [{ ...row("toolDefinitions", 20), chars: toolChars(read) + toolChars(bash) }] }),
		)
		const view = build([
			wrappedContextAssembly(prefixChangeEntry([read])),
			first,
			wrappedContextAssembly(prefixChangeEntry([read, bash])),
			second,
		])
		const tools = group(view.rows, "systemTools")

		expect(child(tools, "read")).toMatchObject({ now: 10, session: 20 })
		expect(child(tools, "bash")).toMatchObject({ now: 10, session: 10 })
	})

	it("keeps session tokens for a tool removed between calls", () => {
		const read = toolSurface("read")
		const bash = toolSurface("bash")
		const first = wrapped(
			makeEntry({ input: [{ ...row("toolDefinitions", 20), chars: toolChars(read) + toolChars(bash) }] }),
		)
		const second = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 10), chars: toolChars(read) }] }))
		const view = build([
			wrappedContextAssembly(prefixChangeEntry([read, bash])),
			first,
			wrappedContextAssembly(prefixChangeEntry([read])),
			second,
		])
		const tools = group(view.rows, "systemTools")

		expect(child(tools, "read")).toMatchObject({ now: 10, session: 20 })
		expect(child(tools, "bash")).toMatchObject({ now: 0, session: 10 })
	})

	it("uses names from the last branch entry for current figures", () => {
		const read = toolSurface("read")
		const bash = toolSurface("bash")
		const firstContext = wrappedContextAssembly(prefixChangeEntry([read]))
		const first = wrapped(makeEntry({ input: [{ ...row("toolDefinitions", 10), chars: toolChars(read) }] }))
		const second = wrapped(
			makeEntry({ input: [{ ...row("toolDefinitions", 20), chars: toolChars(read) + toolChars(bash) }] }),
		)
		const branch = [firstContext, first]
		const view = build(
			[firstContext, first, wrappedContextAssembly(prefixChangeEntry([read, bash])), second],
			{},
			branch,
		)
		const tools = group(view.rows, "systemTools")

		expect(child(tools, "bash")).toMatchObject({ now: 0, session: 10 })
		expect(tools).toMatchObject({ now: 10, session: 30 })
	})

	it("has no data or named rows for context assembly entries without usage entries", () => {
		const entries = [
			wrappedContextAssembly(compositionEntry()),
			wrappedContextAssembly(prefixChangeEntry([toolSurface("read")])),
		]
		let view: ReturnType<typeof build> | undefined

		expect(() => {
			view = build(entries)
		}).not.toThrow()
		expect(view?.hasData).toBe(false)
		expect(view?.rows.every((row) => row.children.length === 0)).toBe(true)
	})

	it("keeps the previous tree for logs without context assembly entries", () => {
		const entry = wrapped(
			makeEntry({
				input: [
					row("systemPrompt", 1),
					row("toolDefinitions", 2),
					row("mcpTools", 3),
					row("rules", 4, "projectGuidelines"),
					row("skills", 5, "catalogue"),
				],
			}),
		)
		const view = build([entry])

		for (const name of ["systemPrompt", "systemTools", "mcpTools"] as const) {
			expect(group(view.rows, name).children).toEqual([])
		}
		expect(child(group(view.rows, "rules"), "Project guidelines").children).toEqual([])
		expect(child(group(view.rows, "skills"), "Skill list").children).toEqual([])
	})

	it("does not throw on malformed entries and rows", () => {
		const malformed = wrapped({
			schemaVersion: 1,
			usage: {},
			input: [null, 42, { category: "userPrompt" }, { category: "systemPrompt", input: "many" }],
			output: [null, { kind: "text" }],
		})

		expect(() => build([malformed])).not.toThrow()
		expect(build([malformed])).toMatchObject({ hasData: true, used: 0 })
	})
})

describe("buildUsageView costs", () => {
	it("prices uncached, cached, cache-write, and output tokens", () => {
		const entry = makeEntry({
			model: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 1000, cacheRead: 2000, cacheWrite: 500, output: 100 },
			input: [{ category: "systemPrompt", chars: 14_000, input: 1000, cacheRead: 2000, cacheWrite: 500 }],
			output: [output("text", 100)],
		})

		const view = build([wrapped(entry)], { prices: PRICES })

		expect(group(view.rows, "systemPrompt").cost).toBeCloseTo(0.004, 12)
		expect(view.cost).toMatchObject({
			input: 0.004,
			unpricedCalls: 0,
			unpricedModels: [],
			cacheWritesAsInput: true,
		})
		expect(view.cost?.output).toBeCloseTo(0.0004, 12)
		expect(view.cost?.total).toBeCloseTo(0.0044, 12)
		expect(view.output[0].cost).toBeCloseTo(0.0004, 12)
	})

	it("prices a routed call by the model that served it", () => {
		const entry = makeEntry({
			model: "auto",
			responseModel: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 },
			input: [row("systemPrompt", 10)],
			output: [output("text", 2)],
		})

		const view = build([wrapped(entry)], { prices: PRICES })

		expect(view.cost?.input).toBeCloseTo(0.00002, 12)
		expect(view.cost?.output).toBeCloseTo(0.000008, 12)
		expect(view.cost?.unpricedCalls).toBe(0)
	})

	it("falls back to the chosen model when the serving spelling is unlisted", () => {
		const prices: PriceList = new Map([["alpha", { input: 0.002, cachedInput: 0.001, output: 0.004 }]])
		const entry = makeEntry({
			model: "alpha",
			responseModel: "alpha-2026-01-01",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 },
			input: [row("systemPrompt", 10)],
			output: [output("text", 2)],
		})

		const view = build([wrapped(entry)], { prices })

		expect(view.cost?.input).toBeCloseTo(0.02, 12)
		expect(view.cost?.output).toBeCloseTo(0.008, 12)
		expect(view.cost?.unpricedCalls).toBe(0)
	})

	it("uses the serving model price when both spellings are listed", () => {
		const prices: PriceList = new Map([
			["alpha", { input: 0.002, cachedInput: 0.001, output: 0.004 }],
			["alpha-2026-01-01", { input: 0.003, cachedInput: 0.0015, output: 0.006 }],
		])
		const entry = makeEntry({
			model: "alpha",
			responseModel: "alpha-2026-01-01",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 },
			input: [row("systemPrompt", 10)],
			output: [output("text", 2)],
		})

		const view = build([wrapped(entry)], { prices })

		expect(view.cost?.input).toBeCloseTo(0.03, 12)
		expect(view.cost?.output).toBeCloseTo(0.012, 12)
		expect(view.cost?.unpricedCalls).toBe(0)
	})

	it("names the serving model when a routed call has no list price", () => {
		const entry = makeEntry({
			model: "alpha",
			responseModel: "alpha-2026-01-01",
			provider: KIMCHI_PROVIDER_ID,
			input: [row("systemPrompt", 10)],
		})

		expect(build([wrapped(entry)], { prices: PRICES }).cost).toMatchObject({
			unpricedCalls: 1,
			unpricedModels: ["alpha-2026-01-01"],
		})
	})

	it("uses the chosen model for an entry without a response model", () => {
		const entry = makeEntry({
			model: "auto",
			provider: KIMCHI_PROVIDER_ID,
			input: [row("systemPrompt", 10)],
		})

		expect(build([wrapped(entry)], { prices: PRICES }).cost).toMatchObject({
			unpricedCalls: 1,
			unpricedModels: ["auto"],
		})
	})

	it("counts and names unpriced calls without removing their token figures", () => {
		const priced = makeEntry({
			model: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 2 },
			input: [row("systemPrompt", 10)],
			output: [output("text", 2)],
		})
		const unpriced = makeEntry({
			model: "unlisted-model",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 3 },
			input: [row("systemPrompt", 20)],
			output: [output("text", 3)],
		})

		const view = build([wrapped(priced), wrapped(unpriced)], { prices: PRICES })

		expect(view.session).toMatchObject({ calls: 2, input: 30, output: 5 })
		expect(group(view.rows, "systemPrompt")).toMatchObject({ session: 30 })
		expect(view.cost).toMatchObject({ unpricedCalls: 1, unpricedModels: ["unlisted-model"] })
		expect(view.cost?.input).toBeCloseTo(0.00002, 12)
	})

	it("prices all input-side tokens in an unattributed unmeasured entry", () => {
		const entry = makeEntry({
			model: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			measured: false,
			charsPerToken: null,
			usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 0 },
			input: [{ category: "unattributed", chars: 0, input: 100, cacheRead: 20, cacheWrite: 5 }],
		})

		const view = build([wrapped(entry)], { prices: PRICES })

		expect(view.cost?.input).toBeCloseTo(0.00022, 12)
		expect(view.cost?.unpricedCalls).toBe(0)
	})

	it("does not price another provider that uses a listed model id", () => {
		const entry = makeEntry({
			model: "priced-model",
			provider: "other",
			usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
			input: [row("systemPrompt", 1000)],
		})

		const view = build([wrapped(entry)], { prices: PRICES })

		expect(view.cost).toMatchObject({ input: 0, output: 0, total: 0, unpricedCalls: 1 })
	})

	it("leaves all costs at zero without a price list", () => {
		const entry = makeEntry({
			model: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			input: [row("systemPrompt", 1000), row("assistantToolCall", 10, "read")],
		})

		const view = build([wrapped(entry)])
		const nodes = (node: UsageViewNode): UsageViewNode[] => [node, ...node.children.flatMap(nodes)]

		expect(view.cost).toBeUndefined()
		expect(view.rows.flatMap(nodes).every((node) => node.cost === 0)).toBe(true)
		expect(view.output.every((item) => item.cost === 0)).toBe(true)
	})

	it("derives divided-row costs from each node's tokens without costing empty nodes", () => {
		const tools = [toolSurface("read", 36), toolSurface("bash", 40), toolSurface("test", 36)]
		const chars = tools.reduce((sum, tool) => sum + toolChars(tool), 0)
		const usage = wrapped(
			makeEntry({
				model: "Other-Priced-Model",
				provider: KIMCHI_PROVIDER_ID,
				usage: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
				input: [{ ...row("toolDefinitions", 2), chars }],
			}),
		)
		const context = wrappedContextAssembly(prefixChangeEntry(tools))
		const divided = build([context, usage], { prices: PRICES })
		const undivided = build([usage], { prices: PRICES })
		const nodes = (node: UsageViewNode): UsageViewNode[] => [node, ...node.children.flatMap(nodes)]

		expect(group(divided.rows, "systemTools").children.reduce((sum, node) => sum + node.cost, 0)).toBeCloseTo(
			group(undivided.rows, "systemTools").cost,
			9,
		)
		expect(divided.rows.flatMap(nodes).every((node) => node.session > 0 || node.cost === 0)).toBe(true)
	})

	it("treats gateway sub-providers as unpriced because the list covers only gateway models", () => {
		const entry = makeEntry({
			model: "priced-model",
			provider: `${KIMCHI_PROVIDER_ID}/something`,
			usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
			input: [row("systemPrompt", 1000)],
		})

		expect(build([wrapped(entry)], { prices: PRICES }).cost).toMatchObject({ total: 0, unpricedCalls: 1 })
	})

	it.each([
		undefined,
		null,
		42,
		{ id: "priced-model" },
	])("continues pricing other entries when a main-session model is %j", (model) => {
		const priced = makeEntry({
			model: "priced-model",
			provider: KIMCHI_PROVIDER_ID,
			usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
			input: [row("systemPrompt", 10)],
		})
		const damaged = {
			...makeEntry({
				provider: KIMCHI_PROVIDER_ID,
				usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 0 },
				input: [row("systemPrompt", 20)],
			}),
			model,
		}

		const view = build([wrapped(damaged), wrapped(priced)], { prices: PRICES })

		expect(view.cost).toMatchObject({ unpricedCalls: 1 })
		expect(view.cost?.input).toBeCloseTo(0.00002, 12)
		expect(group(view.rows, "systemPrompt").session).toBe(30)
	})

	it("splits named costs like their tokens, including an Other rest", () => {
		const read = toolSurface("read", 36)
		const bash = toolSurface("bash", 36)
		const usage = wrapped(
			makeEntry({
				model: "Other-Priced-Model",
				provider: KIMCHI_PROVIDER_ID,
				input: [
					{ ...row("toolDefinitions", 20), chars: toolChars(read) + toolChars(bash) },
					{ ...row("rules", 100, "projectGuidelines"), chars: 100 },
				],
			}),
		)
		const context = wrappedContextAssembly(
			compositionEntry({
				components: [{ kind: "contextFile", name: "/workspace/repo/AGENTS.md", chars: 20, tokensEstimated: 5 }],
			}),
		)
		const tools = wrappedContextAssembly(prefixChangeEntry([read, bash]))

		const view = build([context, tools, usage], { prices: PRICES })
		const systemTools = group(view.rows, "systemTools")
		const guidelines = child(group(view.rows, "rules"), "Project guidelines")

		expect(systemTools.children.reduce((sum, node) => sum + node.cost, 0)).toBeCloseTo(systemTools.cost, 9)
		expect(guidelines.children.map((node) => node.label)).toContain("Other")
		expect(guidelines.children.reduce((sum, node) => sum + node.cost, 0)).toBeCloseTo(guidelines.cost, 9)
	})

	it("does not change group token figures when prices are present", () => {
		const entry = wrapped(
			makeEntry({
				model: "priced-model",
				provider: KIMCHI_PROVIDER_ID,
				input: [row("systemPrompt", 10), row("userPrompt", 20)],
			}),
		)

		const unpriced = build([entry])
		const priced = build([entry], { prices: PRICES })

		expect(priced.rows.map(({ now, session, cached, group: name }) => ({ now, session, cached, group: name }))).toEqual(
			unpriced.rows.map(({ now, session, cached, group: name }) => ({ now, session, cached, group: name })),
		)
	})
})
