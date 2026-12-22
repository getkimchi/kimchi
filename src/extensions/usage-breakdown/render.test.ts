import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { KIMCHI_PROVIDER_ID } from "../../kimchi-provider.js"
import { testTheme } from "../__mocks__/theme.js"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyEntry,
	type ContextAssemblyToolSurface,
} from "../context-assembly.js"
import type { UsageBreakdownEntry, UsageBreakdownRow } from "./attribution.js"
import type { PriceList } from "./prices.js"
import { formatTokenCount, gridCells, renderUsageDetails, renderUsageSummary } from "./render.js"
import type { SubagentUsage } from "./subagents.js"
import { type BuildUsageViewInput, buildUsageView, type UsageView } from "./view-model.js"

function stripAnsi(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
	return text.replace(/\x1b\[[0-9;]*m/g, "")
}

const TEST_PRICES: PriceList = new Map([
	["test-model", { input: 0.001, cachedInput: 0.0005, output: 0.002 }],
	["zero-price", { input: 0, cachedInput: 0, output: 0 }],
])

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

function wrapped(entry: UsageBreakdownEntry): unknown {
	return { type: "custom", customType: "usage_breakdown", data: entry }
}

function wrappedContextAssembly(data: ContextAssemblyEntry): unknown {
	return { type: "custom", customType: CONTEXT_ASSEMBLY_ENTRY_TYPE, data }
}

function toolSurface(name: string): ContextAssemblyToolSurface {
	return { name, descriptionChars: 10, schemaChars: 20, tokensEstimated: Math.ceil((name.length + 30) / 4) }
}

function prefixChangeEntry(tools: ContextAssemblyToolSurface[]): ContextAssemblyEntry {
	return {
		schemaVersion: CONTEXT_ASSEMBLY_SCHEMA_VERSION,
		reason: "prefix-change",
		promptHash: "prompt",
		prefixHash: "prefix",
		systemPrompt: { chars: 0, tokensEstimated: 0 },
		tools,
	}
}

function namedToolsView(count: number, prices?: PriceList): UsageView {
	const tools = Array.from({ length: count }, (_, index) => toolSurface(`tool-${index.toString().padStart(2, "0")}`))
	const chars = tools.reduce((sum, tool) => sum + tool.name.length + tool.descriptionChars + tool.schemaChars, 0)
	const usage = wrapped(
		makeEntry({
			input: [{ category: "toolDefinitions", chars, input: count * 10 }],
			...(prices === undefined ? {} : { provider: KIMCHI_PROVIDER_ID }),
		}),
	)
	return buildUsageView({
		sessionEntries: [wrappedContextAssembly(prefixChangeEntry(tools)), usage],
		branchEntries: [wrappedContextAssembly(prefixChangeEntry(tools)), usage],
		contextUsage: undefined,
		model: "test-model",
		modelContextWindow: 100_000,
		prices,
	})
}

function viewWith(
	rows: UsageBreakdownRow[],
	input?: Partial<BuildUsageViewInput>,
	entryOverrides?: Partial<UsageBreakdownEntry>,
): UsageView {
	const entry = wrapped(makeEntry({ input: rows, ...entryOverrides }))
	return buildUsageView({
		sessionEntries: [entry],
		branchEntries: [entry],
		contextUsage: undefined,
		model: "test-model",
		modelContextWindow: 100_000,
		...input,
	})
}

function pricedView(
	rows: UsageBreakdownRow[] = [{ category: "systemPrompt", chars: 400, input: 100 }],
	entryOverrides: Partial<UsageBreakdownEntry> = {},
	input: Partial<BuildUsageViewInput> = {},
): UsageView {
	return viewWith(rows, { prices: TEST_PRICES, ...input }, { provider: KIMCHI_PROVIDER_ID, ...entryOverrides })
}

function emptyView(contextWindow?: number): UsageView {
	return buildUsageView({
		sessionEntries: [],
		branchEntries: [],
		contextUsage: undefined,
		model: undefined,
		modelContextWindow: contextWindow,
	})
}

function earlierCallsView(): UsageView {
	return buildUsageView({
		sessionEntries: [{ type: "message", message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } }],
		branchEntries: [],
		contextUsage: undefined,
		model: undefined,
		modelContextWindow: undefined,
	})
}

function unknownContextView(model: string | undefined): UsageView {
	return buildUsageView({
		sessionEntries: [],
		branchEntries: [],
		contextUsage: { tokens: null, contextWindow: 100 },
		model,
		modelContextWindow: 1000,
	})
}

function subagentRun(id: string, input: number, cacheRead: number, output: number): SubagentUsage {
	return {
		id,
		label: id,
		description: undefined,
		status: "completed",
		readable: true,
		nestedUnreadable: 0,
		calls: 1,
		input,
		cacheRead,
		output,
		models: [],
		cost: 0,
		unpricedCalls: 0,
		unpricedModels: [],
		cacheWritesAsInput: false,
	}
}

function viewWithSubagents(view: UsageView, runs: readonly SubagentUsage[]): UsageView {
	const readable = runs.filter((run) => run.readable)
	return {
		...view,
		subagents: {
			runs: [...runs],
			calls: readable.reduce((sum, run) => sum + run.calls, 0),
			input: readable.reduce((sum, run) => sum + run.input, 0),
			cacheRead: readable.reduce((sum, run) => sum + run.cacheRead, 0),
			output: readable.reduce((sum, run) => sum + run.output, 0),
			cost: readable.reduce((sum, run) => sum + run.cost, 0),
			unpricedCalls: readable.reduce((sum, run) => sum + run.unpricedCalls, 0),
			unpricedModels: [...new Set(readable.flatMap((run) => run.unpricedModels))],
			cacheWritesAsInput: readable.some((run) => run.cacheWritesAsInput),
			unreadable: runs.length - readable.length + runs.reduce((sum, run) => sum + run.nestedUnreadable, 0),
		},
	}
}

describe("formatTokenCount", () => {
	it.each([
		[0, "0"],
		[847, "847"],
		[999, "999"],
		[1000, "1.0k"],
		[4400, "4.4k"],
		[99949, "99.9k"],
		[116000, "116k"],
		[1200000, "1.2M"],
		[Number.NaN, "0"],
		[-5, "0"],
	])("formats %s as %s", (value, expected) => {
		expect(formatTokenCount(value)).toBe(expected)
	})
})

describe("gridCells", () => {
	it("returns exactly the requested cells and preserves visible non-zero groups", () => {
		const view = viewWith([
			{ category: "systemPrompt", chars: 4, input: 1 },
			{ category: "toolDefinitions", chars: 4, input: 1 },
			{ category: "userPrompt", chars: 4, input: 9998 },
		])
		const cells = gridCells(view, 200)

		expect(cells).toHaveLength(200)
		expect(cells).toContain("systemPrompt")
		expect(cells).toContain("systemTools")
		expect(cells).toContain("messages")
	})

	it("fills an empty view with free cells", () => {
		expect(gridCells(emptyView(100), 20)).toEqual(Array.from({ length: 20 }, () => "free"))
	})

	it("leaves no free cells when usage exceeds the window", () => {
		const view = viewWith([{ category: "systemPrompt", chars: 4, input: 200 }], { modelContextWindow: 100 })

		expect(gridCells(view, 30)).toHaveLength(30)
		expect(gridCells(view, 30)).not.toContain("free")
	})

	it("returns no cells without a context window or a positive cell count", () => {
		expect(gridCells(emptyView(), 20)).toEqual([])
		expect(gridCells(viewWith([{ category: "systemPrompt", chars: 4, input: 1 }]), 0)).toEqual([])
	})

	it("keeps one cell for a tiny visible group in a large window", () => {
		const view = viewWith([{ category: "systemPrompt", chars: 4, input: 1 }], {
			modelContextWindow: 1_000_000,
		})
		const cells = gridCells(view, 10)

		expect(cells).toHaveLength(10)
		expect(cells.filter((cell) => cell === "systemPrompt")).toHaveLength(1)
	})

	it("takes a cell from the later segment when donors tie", () => {
		const view = viewWith(
			[
				{ category: "systemPrompt", chars: 4, input: 1 },
				{ category: "toolDefinitions", chars: 160, input: 40 },
				{ category: "userPrompt", chars: 160, input: 40 },
			],
			{ modelContextWindow: 100 },
		)
		const cells = gridCells(view, 10)

		expect(cells.filter((cell) => cell === "systemPrompt")).toHaveLength(1)
		expect(cells.filter((cell) => cell === "systemTools")).toHaveLength(4)
		expect(cells.filter((cell) => cell === "messages")).toHaveLength(3)
		expect(cells.filter((cell) => cell === "free")).toHaveLength(2)
	})

	it("handles single, fractional, and invalid cell counts", () => {
		expect(gridCells(emptyView(100), 1)).toHaveLength(1)
		expect(() => gridCells(emptyView(100), 2.9)).not.toThrow()
		expect(gridCells(emptyView(100), 2.9)).toHaveLength(2)
		expect(() => gridCells(emptyView(100), Number.NaN)).not.toThrow()
		expect(gridCells(emptyView(100), Number.NaN)).toEqual([])
	})
})

describe("renderUsageSummary", () => {
	const populated = () =>
		viewWith(
			[
				{ category: "systemPrompt", chars: 40, input: 100 },
				{ category: "userPrompt", chars: 40, input: 100 },
			],
			{ contextUsage: { tokens: 200, contextWindow: 1000 } },
			{
				usage: { input: 150, cacheRead: 25, cacheWrite: 25, output: 20 },
				output: [{ kind: "text", chars: 80, tokens: 20 }],
			},
		)

	it("aligns the summary column heads with their values", () => {
		const lines = renderUsageSummary(populated(), testTheme, 120, { grid: false })
		const heading = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const heads = stripAnsi(lines[heading + 1])
		const firstRow = stripAnsi(lines[heading + 2])
		const firstNumber = /\d+(?:\.\d+)?[kM]?/.exec(firstRow)?.[0] ?? ""

		expect(heads).toContain("now")
		expect(heads).toContain("window")
		expect(heads).toContain("session")
		expect(visibleWidth(lines[heading + 1])).toBe(44)
		expect(heads.indexOf("now") + "now".length).toBe(firstRow.indexOf(firstNumber) + firstNumber.length)
	})

	it.each([120, 76, 60, 30, 1])("keeps every line within width %i", (width) => {
		for (const line of renderUsageSummary(populated(), testTheme, width, { grid: true })) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		}
	})

	it.each([
		{ width: 87, layout: "side", cells: 20 },
		{ width: 86, layout: "side", cells: 10 },
		{ width: 67, layout: "side", cells: 10 },
		{ width: 66, layout: "stacked", cells: 20 },
		{ width: 40, layout: "stacked", cells: 20 },
		{ width: 39, layout: "none", cells: 0 },
	])("uses the $layout grid layout at width $width", ({ width, layout, cells }) => {
		const lines = renderUsageSummary(populated(), testTheme, width, { grid: true })
		const table = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const cellCount = (line: string) => stripAnsi(line).match(/[■□]/g)?.length ?? 0

		if (layout === "side") {
			const firstGrid = stripAnsi(lines[table]).split("Estimated tokens by category")[0]
			expect(firstGrid.match(/[■□]/g)).toHaveLength(cells)
			return
		}
		const grid = lines.slice(0, table).filter((line) => cellCount(line) > 1)
		expect(grid).toHaveLength(layout === "stacked" ? 5 : 0)
		for (const line of grid) expect(cellCount(line)).toBe(cells)
	})

	it("places a 20-column grid beside the table at a wide width", () => {
		const lines = renderUsageSummary(populated(), testTheme, 120, { grid: true })
		const table = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const firstGrid = stripAnsi(lines[table]).split("Estimated tokens by category")[0]

		expect(firstGrid.match(/[■□]/g)).toHaveLength(20)
		expect(lines.some((line) => line.includes("■") && line.includes("System prompt"))).toBe(true)
	})

	it("places a 10-column, 10-row grid beside the table at width 76", () => {
		const lines = renderUsageSummary(populated(), testTheme, 76, { grid: true })
		const table = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const grid = lines.slice(table, table + 10)

		expect(grid).toHaveLength(10)
		for (const line of grid) expect(stripAnsi(line).slice(0, 20).match(/[■□]/g)).toHaveLength(10)
		expect(lines.some((line) => line.includes("■") && line.includes("System prompt"))).toBe(true)
	})

	it("places five 20-column grid lines before the table at a medium width", () => {
		const lines = renderUsageSummary(populated(), testTheme, 60, { grid: true })

		const gridStart = lines.findIndex((line) => line.includes("■"))
		const table = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const grid = lines.slice(gridStart, table).filter((line) => line.includes("■") || line.includes("□"))
		expect(gridStart).toBeGreaterThanOrEqual(0)
		expect(table).toBeGreaterThan(gridStart)
		expect(grid).toHaveLength(5)
		for (const line of grid) expect(stripAnsi(line).match(/[■□]/g)).toHaveLength(20)
	})

	it("wraps the session footer instead of cutting it", () => {
		const lines = renderUsageSummary(populated(), testTheme, 76, { grid: true })

		expect(lines.join("\n")).toContain("output tokens")
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(76)
	})

	it("omits the grid at a narrow width", () => {
		expect(renderUsageSummary(populated(), testTheme, 30, { grid: true }).some((line) => line.includes("■ ■"))).toBe(
			false,
		)
	})

	it("renders model, window, and percentage combinations in the header", () => {
		const withoutModel = renderUsageSummary(
			viewWith([{ category: "systemPrompt", chars: 4, input: 100 }], { model: undefined }),
			testTheme,
			100,
			{ grid: false },
		)[0]
		const unknownWindow = renderUsageSummary(
			viewWith([{ category: "systemPrompt", chars: 4, input: 100 }], {
				model: "test-model",
				modelContextWindow: undefined,
			}),
			testTheme,
			100,
			{ grid: false },
		)[0]

		expect(renderUsageSummary(populated(), testTheme, 100, { grid: false })[0]).toContain("220 of 1.0k")
		expect(withoutModel).not.toContain("test-model")
		expect(renderUsageSummary(populated(), testTheme, 100, { grid: false })[0]).toContain("(22%)")
		expect(unknownWindow).toContain("100 tokens in context")
		expect(renderUsageSummary(emptyView(), testTheme, 100, { grid: false })[0]).toBe("0 tokens in context")
	})

	it("renders the aggregate session input, cache, and output figures", () => {
		const entry = wrapped(makeEntry({ usage: { input: 150, cacheRead: 300, cacheWrite: 50, output: 20 } }))
		const view = buildUsageView({
			sessionEntries: [entry, entry],
			branchEntries: [entry],
			contextUsage: undefined,
			model: undefined,
			modelContextWindow: undefined,
		})
		const line = renderUsageSummary(view, testTheme, 200, { grid: false })
			.map(stripAnsi)
			.find((candidate) => candidate.includes("Session so far:"))

		expect(line).toContain("2 model calls")
		expect(line).toContain("1.0k input tokens")
		expect(line).toContain("60% read from cache")
		expect(line).toContain("40 output tokens")
	})

	it("never renders invalid percentages from damaged token figures", () => {
		const view = viewWith([{ category: "systemPrompt", chars: 4, input: -100 }], {
			contextUsage: { tokens: 0, contextWindow: 1000 },
		})
		const renderers = [
			renderUsageSummary(view, testTheme, 100, { grid: true }),
			renderUsageDetails(view, testTheme, 100),
		]

		for (const line of renderers.flat().map(stripAnsi)) {
			expect(line).not.toContain("NaN")
			expect(line).not.toContain("Infinity")
			expect(line).not.toMatch(/-\d+(?:\.\d+)?%/)
		}
	})

	it("ends with the billed-cost line and no subagent note when there are no runs", () => {
		const lines = renderUsageSummary(emptyView(), testTheme, 100, { grid: false }).map(stripAnsi)

		expect(lines[lines.length - 1]).toBe("Billed cost of the session: /session-costs")
		expect(lines.join("\n")).not.toContain("Subagents")
	})

	it("summarizes subagent runs, cache share, output, and unreadable logs", () => {
		const twoRuns = viewWithSubagents(emptyView(), [
			subagentRun("First", 10_000, 5_000, 1_000),
			subagentRun("Second", 2_400, 84, 100),
		])
		const summary = renderUsageSummary(twoRuns, testTheme, 200, { grid: false }).map(stripAnsi).join("\n")

		expect(summary).toContain("Subagents: 2 runs")
		expect(summary).toContain("12.4k input tokens")
		expect(summary).toContain("41% read from cache")
		expect(summary).toContain("1.1k output tokens")
		expect(summary).toContain("Subagent tokens are not in the table above.")

		const oneRun = viewWithSubagents(emptyView(), [subagentRun("Only", 10, 0, 2)])
		expect(renderUsageSummary(oneRun, testTheme, 200, { grid: false }).join("\n")).toContain("Subagents: 1 run")
		const unreadable = viewWithSubagents(emptyView(), [
			{ ...subagentRun("Missing", 0, 0, 0), readable: false, calls: 0 },
		])
		expect(renderUsageSummary(unreadable, testTheme, 200, { grid: false }).join("\n")).toContain(
			" · 1 without a readable log",
		)
	})

	it("renders empty, stale, coverage, and singular-call notes", () => {
		const empty = renderUsageSummary(emptyView(), testTheme, 100, { grid: false }).join("\n")
		const stale = renderUsageSummary(
			viewWith([{ category: "systemPrompt", chars: 4, input: 1 }], {
				contextUsage: { tokens: null, contextWindow: 100 },
			}),
			testTheme,
			200,
			{ grid: false },
		).join("\n")
		const entry = wrapped(makeEntry({ input: [{ category: "systemPrompt", chars: 4, input: 1 }] }))
		const covered = buildUsageView({
			sessionEntries: [
				entry,
				{ type: "message", message: { role: "assistant", usage: { input: 1 } } },
				{ type: "message", message: { role: "assistant", usage: { input: 2 } } },
			],
			branchEntries: [entry],
			contextUsage: undefined,
			model: undefined,
			modelContextWindow: undefined,
		})
		const coveredText = renderUsageSummary(covered, testTheme, 100, { grid: false }).join("\n")

		expect(empty).toContain("No model calls recorded in this session yet.")
		expect(stale).toContain(
			"The context changed after the last model call. The figures below are from before the change and update on the next call.",
		)
		expect(coveredText).toContain("Session so far: 1 model call")
		expect(coveredText).toContain("Covers 1 of 2 model calls; the others have no recorded breakdown.")
		expect(empty).not.toContain("Covers")
		expect(empty).not.toContain("price list")
		expect(empty).not.toContain("List prices")
	})
})

describe("renderUsageDetails", () => {
	it("indents children, combines extra grandchildren, and shows cached and output figures", () => {
		const toolRows: UsageBreakdownRow[] = Array.from({ length: 11 }, (_, index) => ({
			category: "assistantToolCall",
			name: `tool-${index}`,
			chars: 40,
			input: 8,
			cacheRead: 4,
		}))
		const view = viewWith(
			[{ category: "userPrompt", chars: 40, input: 10 }, ...toolRows],
			{},
			{
				usage: { input: 100, cacheRead: 40, cacheWrite: 0, output: 22 },
				output: [
					{ kind: "text", chars: 40, tokens: 10 },
					{ kind: "thinking", chars: 40, tokens: 5 },
					{ kind: "toolCall", name: "bash", chars: 40, tokens: 7 },
				],
			},
		)
		const lines = renderUsageDetails(view, testTheme, 100)
		const text = lines.join("\n")

		expect(text).toContain("  User prompts")
		expect(text).toContain("    tool-0")
		expect(text).toContain("2 more")
		expect(text).toContain("33%")
		expect(text).toContain("Output over the session")
		expect(text).toContain("Session so far:")
		expect(text).toContain("Text")
		expect(text).toContain("Thinking")
		expect(text).toContain("Total")
		expect(text).toContain("22")

		const stripped = lines.map(stripAnsi)
		const heads = stripped.find((line) => line.includes("session") && line.includes("cached")) ?? ""
		const total = stripped.find((line) => line.startsWith("Total")) ?? ""
		expect(total.trimEnd().length).toBe(heads.indexOf("session") + "session".length)
	})

	it.each([120, 100, 76, 60, 30, 20, 1])("keeps every detail line within width %i", (width) => {
		const view = viewWith([{ category: "assistantToolCall", name: "a-long-tool-name", chars: 40, input: 10 }])

		for (const line of renderUsageDetails(view, testTheme, width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})

	it.each([
		{ count: 10, more: undefined },
		{ count: 11, more: "1 more" },
	])("renders exactly $count grandchildren with the correct overflow line", ({ count, more }) => {
		const rows: UsageBreakdownRow[] = Array.from({ length: count }, (_, index) => ({
			category: "assistantToolCall",
			name: `tool-${index}`,
			chars: 40,
			input: 10,
		}))
		const text = renderUsageDetails(viewWith(rows), testTheme, 100).join("\n")

		if (more === undefined) expect(text).not.toContain(" more")
		else expect(text).toContain(more)
	})

	it.each([
		{ count: 10, more: undefined },
		{ count: 12, more: "2 more" },
	])("limits named group children to ten at a total of $count", ({ count, more }) => {
		const lines = renderUsageDetails(namedToolsView(count), testTheme, 100).map(stripAnsi)
		const toolLines = lines.filter((line) => /^ {4}tool-\d{2} /.test(line))

		expect(toolLines).toHaveLength(Math.min(count, 10))
		const moreLine = lines.find((line) => line.includes(" more"))
		if (more === undefined) expect(moreLine).toBeUndefined()
		else expect(moreLine).toMatch(/2 more\s+20\s+20/)
	})

	it("indents named MCP tools under their server", () => {
		const tools = [toolSurface("mcp__github__create_issue"), toolSurface("mcp__github__list_issues")]
		const chars = tools.reduce((sum, tool) => sum + tool.name.length + tool.descriptionChars + tool.schemaChars, 0)
		const usage = wrapped(makeEntry({ input: [{ category: "mcpTools", chars, input: 20 }] }))
		const context = wrappedContextAssembly(prefixChangeEntry(tools))
		const view = buildUsageView({
			sessionEntries: [context, usage],
			branchEntries: [context, usage],
			contextUsage: undefined,
			model: "test-model",
			modelContextWindow: 100_000,
		})
		const lines = renderUsageDetails(view, testTheme, 100).map(stripAnsi)

		expect(lines.some((line) => /^ {4}github /.test(line))).toBe(true)
		expect(lines.some((line) => /^ {6}create_issue /.test(line))).toBe(true)
		expect(lines.some((line) => /^ {6}list_issues /.test(line))).toBe(true)
	})

	it.each([100, 20])("keeps named detail rows within width %i", (width) => {
		for (const line of renderUsageDetails(namedToolsView(12), testTheme, width)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		}
	})

	it("does not split a surrogate pair while fitting a long emoji label", () => {
		const view = viewWith([{ category: "assistantToolCall", name: "😀".repeat(40), chars: 160, input: 10 }])
		const lines = renderUsageDetails(view, testTheme, 45)
		const label = lines.find((line) => line.includes("😀")) ?? ""

		expect(label).not.toBe("")
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(45)
		expect(stripAnsi(label)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
	})

	it("lists subagent runs with aligned figures, descriptions, unreadable logs, and totals", () => {
		const reviewer = { ...subagentRun("Reviewer", 12_000, 5_000, 1_000), description: "Check changes" }
		const helper = { ...subagentRun("Helper", 400, 84, 100), description: "Gather context" }
		const missing = { ...subagentRun("Missing", 0, 0, 0), readable: false, calls: 0 }
		const view = viewWithSubagents(emptyView(), [missing, helper, reviewer])
		const lines = renderUsageDetails(view, testTheme, 100).map(stripAnsi)
		const text = lines.join("\n")
		const heading = lines.findIndex((line) => line.includes("Subagents") && line.includes("input"))

		expect(heading).toBeGreaterThanOrEqual(0)
		expect(lines[heading + 1]).toContain("Reviewer · Check changes")
		expect(lines[heading + 2]).toContain("Helper · Gather context")
		expect(lines[heading + 3]).toContain("Missing")
		expect(lines[heading + 3]).toContain("no readable log")
		expect(lines[heading + 4]).toContain("Total")
		expect(text).toContain("No model calls recorded in this session yet.")
		const total = lines[heading + 4]
		expect(total.indexOf("12.4k") + "12.4k".length).toBe(lines[heading].indexOf("input") + "input".length)
	})

	it.each([
		{ count: 1, message: "1 subagent log could not be read; its tokens are not included." },
		{ count: 2, message: "2 subagent logs could not be read; their tokens are not included." },
	])("prints the unreadable-log explanation for $count logs after Total", ({ count, message }) => {
		const runs = Array.from({ length: count }, (_, index) => ({
			...subagentRun(`Missing-${index}`, 0, 0, 0),
			readable: false,
			calls: 0,
		}))
		const lines = renderUsageDetails(viewWithSubagents(emptyView(), runs), testTheme, 200).map(stripAnsi)
		const total = lines.findIndex((line) => line.startsWith("Total"))

		expect(total).toBeGreaterThanOrEqual(0)
		expect(lines[total + 1]).toBe(message)
	})

	it("limits subagent details to ten runs and combines the remainder", () => {
		const runs = Array.from({ length: 12 }, (_, index) =>
			subagentRun(`Agent-${index.toString().padStart(2, "0")}`, (12 - index) * 100, 0, index),
		)
		const lines = renderUsageDetails(viewWithSubagents(emptyView(), runs), testTheme, 100).map(stripAnsi)

		expect(lines.filter((line) => /^Agent-\d{2} /.test(line))).toHaveLength(10)
		expect(lines.some((line) => line.startsWith("2 more"))).toBe(true)
	})

	it.each([100, 20])("keeps subagent summary and detail lines within width %i", (width) => {
		const run = {
			...subagentRun("A long subagent label", 12_400, 5_084, 1_100),
			description: "A description that must be fitted to the available table columns",
		}
		const view = viewWithSubagents(emptyView(100), [run])
		const lines = [
			...renderUsageSummary(view, testTheme, width, { grid: true }),
			...renderUsageDetails(view, testTheme, width),
		]

		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})

	it("shows the session footer but no output section after the empty-state message", () => {
		const text = renderUsageDetails(emptyView(), testTheme, 100).join("\n")

		expect(text).toContain("No model calls recorded in this session yet.")
		expect(text).toContain("Session so far:")
		expect(text).not.toContain("Output over the session")
	})

	it("uses agent-facing empty-state and billed-cost text when hints are disabled", () => {
		const empty = renderUsageDetails(emptyView(), testTheme, 100, { hints: false }).map(stripAnsi).join("\n")
		const earlier = renderUsageDetails(earlierCallsView(), testTheme, 100, { hints: false }).map(stripAnsi).join("\n")

		expect(empty).toContain("No model calls recorded in this session yet.\n")
		expect(empty).not.toContain("Send a prompt, then run /usage again.")
		expect(earlier).toContain("No breakdown is recorded for this session's earlier model calls.\n")
		expect(earlier).not.toContain("It starts with the next call.")
		for (const text of [empty, earlier]) {
			expect(text).toContain("The billed cost of the session is shown by the /session-costs command.")
			expect(text).not.toContain("Billed cost of the session: /session-costs")
		}
	})

	it("uses the agent-facing billed-cost pointer after the subagent sentence", () => {
		const view = viewWithSubagents(emptyView(), [subagentRun("Helper", 10, 0, 2)])
		const text = renderUsageDetails(view, testTheme, 200, { hints: false }).join("\n")

		expect(text).toContain(
			"Subagent tokens are not in the table above. The billed cost of the session is shown by the /session-costs command.",
		)
	})

	it("keeps the prompt-facing empty-state and billed-cost text by default", () => {
		const empty = renderUsageDetails(emptyView(), testTheme, 100).join("\n")
		const earlier = renderUsageDetails(earlierCallsView(), testTheme, 100).join("\n")

		expect(empty).toContain("No model calls recorded in this session yet. Send a prompt, then run /usage again.")
		expect(earlier).toContain(
			"No breakdown is recorded for this session's earlier model calls. It starts with the next call.",
		)
		for (const text of [empty, earlier]) expect(text).toContain("Billed cost of the session: /session-costs")
	})
})

describe("shared empty and unknown-context states", () => {
	const renderers = [
		{
			name: "summary",
			render: (view: UsageView) => renderUsageSummary(view, testTheme, 100, { grid: true }).join("\n"),
		},
		{ name: "details", render: (view: UsageView) => renderUsageDetails(view, testTheme, 100).join("\n") },
	]

	it.each(renderers)("distinguishes earlier calls from an unused session in $name", ({ render }) => {
		const unused = render(emptyView())
		const earlier = render(earlierCallsView())

		expect(unused).toContain("No model calls recorded in this session yet. Send a prompt, then run /usage again.")
		expect(unused).not.toContain("No breakdown is recorded")
		expect(earlier).toContain(
			"No breakdown is recorded for this session's earlier model calls. It starts with the next call.",
		)
		expect(earlier).not.toContain("No model calls recorded in this session yet.")
	})

	it.each(renderers)("shows an unknown context size without free space or a grid in $name", ({ render }) => {
		const withModel = render(unknownContextView("test-model"))
		const withoutModel = render(unknownContextView(undefined))

		expect(withModel.split("\n")[0]).toBe("test-model · context size unknown until the next model call")
		expect(withoutModel.split("\n")[0]).toBe("context size unknown until the next model call")
		expect(withModel).not.toContain("Free space")
		expect(withModel).not.toMatch(/[■□]/)
		expect(gridCells(unknownContextView("test-model"), 20)).toEqual([])
	})
})

describe("usage findings rendering", () => {
	const fixableView = () =>
		viewWith([{ category: "rules", name: "projectGuidelines", chars: 40_000, input: 10_000 }], undefined, {
			usage: { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0 },
		})
	const nonFixableView = () =>
		viewWith([{ category: "toolResult", name: "read", chars: 400, input: 100 }], undefined, {
			usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
		})

	it("shows Worth a look in the summary and details", () => {
		for (const lines of [
			renderUsageSummary(fixableView(), testTheme, 100, { grid: false }),
			renderUsageDetails(fixableView(), testTheme, 100),
		]) {
			const text = lines.map(stripAnsi).join("\n").replace(/\s+/g, " ")
			expect(text).toContain("Worth a look")
			expect(text).toContain("• The rules files are large:")
			expect(text).toContain("agent cannot learn from the code")
		}
	})

	it("omits the section when there are no findings", () => {
		const plain = viewWith([{ category: "systemPrompt", chars: 40, input: 10 }])

		expect(renderUsageSummary(plain, testTheme, 100, { grid: false }).join("\n")).not.toContain("Worth a look")
		expect(renderUsageDetails(plain, testTheme, 100).join("\n")).not.toContain("Worth a look")
	})

	it("shows the fix hint only with fixable findings", () => {
		const fixable = renderUsageDetails(fixableView(), testTheme, 100).join("\n")
		const nonFixable = renderUsageDetails(nonFixableView(), testTheme, 100).join("\n")

		expect(fixable).toContain("Type /usage fix to ask the agent to act on 1 of 1.")
		expect(nonFixable).toContain("Worth a look")
		expect(nonFixable).not.toContain("Type /usage fix")
	})

	it("omits the fix hint and uses the agent-facing footer when hints are disabled", () => {
		const view = fixableView()
		const withHints = renderUsageDetails(view, testTheme, 100)
		const withoutHints = renderUsageDetails(view, testTheme, 100, { hints: false }).join("\n")

		expect(renderUsageDetails(view, testTheme, 100, { hints: true })).toEqual(withHints)
		expect(withoutHints).not.toContain("Type /usage fix")
		expect(withoutHints).toContain("The billed cost of the session is shown by the /session-costs command.")
		expect(withoutHints).not.toContain("Billed cost of the session: /session-costs")
	})

	it.each([100, 20])("wraps finding lines within width %i", (width) => {
		const lines = [
			...renderUsageSummary(fixableView(), testTheme, width, { grid: true }),
			...renderUsageDetails(fixableView(), testTheme, width),
		]

		expect(lines.join("\n")).toContain("Worth a look")
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})
})

describe("estimated cost rendering", () => {
	it.each([120, 100, 90, 76, 60, 45, 30, 1])("keeps priced summary lines within width %i", (width) => {
		const lines = renderUsageSummary(pricedView(), testTheme, width, { grid: true })
		const text = lines.join("\n")

		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		if (width === 45) {
			expect(text).not.toMatch(/session\s+cost/)
			expect(text).toContain("Estimated cost at list prices:")
		}
	})

	it("aligns the summary cost head with its values at width 120", () => {
		const lines = renderUsageSummary(pricedView(), testTheme, 120, { grid: true }).map(stripAnsi)
		const heads = lines.find((line) => line.includes("cost")) ?? ""
		const firstRow = lines.find((line) => line.includes("System prompt")) ?? ""
		const costEnd = firstRow.indexOf("$0.10") + "$0.10".length

		expect(heads).not.toBe("")
		expect(heads).toMatch(/session\s+cost/)
		expect(costEnd).toBe(heads.indexOf("cost") + "cost".length)
	})

	it.each([
		{ width: 96, layout: "side", cells: 20 },
		{ width: 95, layout: "side", cells: 10 },
		{ width: 76, layout: "side", cells: 10 },
		{ width: 75, layout: "stacked", cells: 20 },
	])("uses the cost-table $layout layout at width $width", ({ width, layout, cells }) => {
		const lines = renderUsageSummary(pricedView(), testTheme, width, { grid: true })
		const table = lines.findIndex((line) => line.includes("Estimated tokens by category"))
		const cellCount = (line: string) => stripAnsi(line).match(/[■□]/g)?.length ?? 0

		if (layout === "side") {
			const grid = stripAnsi(lines[table]).split("Estimated tokens by category")[0]
			expect(grid.match(/[■□]/g)).toHaveLength(cells)
			return
		}
		const grid = lines.slice(0, table).filter((line) => cellCount(line) > 1)
		expect(grid).toHaveLength(5)
		for (const line of grid) expect(cellCount(line)).toBe(cells)
	})

	it("renders priced, partially unpriced, fully unpriced, and unavailable-price notes", () => {
		const priced = renderUsageSummary(pricedView(), testTheme, 300, { grid: false }).join("\n")
		expect(priced).toContain("Estimated cost at list prices: $0.10 (input $0.10 · output $0.00)")

		const pricedEntry = makeEntry({
			provider: KIMCHI_PROVIDER_ID,
			input: [{ category: "systemPrompt", chars: 40, input: 10 }],
		})
		const unpricedEntry = (model: string) =>
			makeEntry({ model, provider: KIMCHI_PROVIDER_ID, input: [{ category: "systemPrompt", chars: 40, input: 10 }] })
		const mixed = (count: number) => {
			const entries = [
				pricedEntry,
				...Array.from({ length: count }, (_, index) => unpricedEntry(`unlisted-${index + 1}`)),
			]
			return renderUsageSummary(
				buildUsageView({
					sessionEntries: entries.map(wrapped),
					branchEntries: entries.map(wrapped),
					contextUsage: undefined,
					model: "test-model",
					modelContextWindow: 1000,
					prices: TEST_PRICES,
				}),
				testTheme,
				400,
				{ grid: false },
			).join("\n")
		}

		expect(mixed(1)).toContain("1 model call without a list price is not included (unlisted-1)")
		expect(mixed(2)).toContain("2 model calls without a list price are not included (unlisted-1, unlisted-2)")

		const allUnpriced = renderUsageSummary(
			pricedView([{ category: "systemPrompt", chars: 40, input: 10 }], { model: "unlisted-model" }),
			testTheme,
			200,
			{ grid: false },
		).join("\n")
		const noPrices = renderUsageSummary(
			viewWith([{ category: "systemPrompt", chars: 40, input: 10 }], { priceListRequested: true }),
			testTheme,
			200,
			{ grid: false },
		).join("\n")
		const noGateway = renderUsageSummary(
			viewWith([{ category: "systemPrompt", chars: 40, input: 10 }]),
			testTheme,
			200,
			{ grid: false },
		).join("\n")

		expect(allUnpriced).toContain("No list price for unlisted-model; the session's own calls are shown in tokens only.")
		expect(noPrices).toContain("No price list available right now; showing tokens only.")
		expect(noGateway).toContain("List prices are available for gateway models only; showing tokens only.")
	})

	it("mentions cache-write pricing only when a priced call has cache writes", () => {
		const withoutWrites = renderUsageSummary(pricedView(), testTheme, 200, { grid: false }).join("\n")
		const withWrites = renderUsageSummary(
			pricedView([{ category: "systemPrompt", chars: 40, input: 5, cacheWrite: 5 }], {
				usage: { input: 5, cacheRead: 0, cacheWrite: 5, output: 0 },
			}),
			testTheme,
			200,
			{ grid: false },
		).join("\n")

		const unpricedWrites = renderUsageSummary(
			pricedView([{ category: "systemPrompt", chars: 40, input: 5, cacheWrite: 5 }], {
				model: "unlisted-model",
				usage: { input: 5, cacheRead: 0, cacheWrite: 5, output: 0 },
			}),
			testTheme,
			200,
			{ grid: false },
		).join("\n")

		expect(withoutWrites).not.toContain("Cache writes are priced as input.")
		expect(withWrites).toContain("Cache writes are priced as input.")
		expect(unpricedWrites).not.toContain("Cache writes are priced as input.")
	})

	it("uses a dash for token-bearing groups whose list price is zero", () => {
		const view = pricedView([{ category: "systemPrompt", chars: 400, input: 100 }], { model: "zero-price" })
		const summary = renderUsageSummary(view, testTheme, 120, { grid: false }).map(stripAnsi).join("\n")
		const details = renderUsageDetails(view, testTheme, 120).map(stripAnsi).join("\n")

		expect(summary).toContain("–")
		expect(details).toContain("–")
		expect(summary).not.toMatch(/System prompt[^\n]*\$0\.00/)
	})

	it("adds costs to detail groups, children, overflow rows, output, and totals", () => {
		const view = namedToolsView(12, TEST_PRICES)
		const lines = renderUsageDetails(view, testTheme, 120).map(stripAnsi)
		const headIndex = lines.findIndex((line) => line.includes("cached") && line.includes("cost"))
		const heads = lines[headIndex] ?? ""
		const firstRow = lines[headIndex + 1] ?? ""
		const more = lines.find((line) => line.includes("2 more")) ?? ""

		expect(heads).not.toBe("")
		expect(heads).toMatch(/cached\s+cost/)
		expect(firstRow).toContain("$0.00")
		expect(firstRow.indexOf("$0.00") + "$0.00".length).toBe(heads.indexOf("cost") + "cost".length)
		expect(lines.filter((line) => line.includes("$0.01")).length).toBeGreaterThanOrEqual(10)
		expect(more).toContain("$0.02")
		expect(more.indexOf("$0.02") + "$0.02".length).toBe(heads.indexOf("cost") + "cost".length)

		const outputView = pricedView([{ category: "systemPrompt", chars: 400, input: 100 }], {
			usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 5 },
			output: [{ kind: "text", chars: 20, tokens: 5 }],
		})
		const outputLines = renderUsageDetails(outputView, testTheme, 120).map(stripAnsi)
		const outputCostHead = outputLines.find((line) => line.includes("cached") && line.includes("cost")) ?? ""
		const outputTotal = outputLines.find((line) => line.startsWith("Total")) ?? ""
		expect(outputTotal).toContain("$0.01")
		expect(outputTotal.lastIndexOf("$0.01") + "$0.01".length).toBe(65)
		expect(outputCostHead).not.toBe("")
	})

	it.each([
		{ width: 53, showCost: true },
		{ width: 52, showCost: false },
	])("shows the stacked summary cost column at width 53 only: $width", ({ width, showCost }) => {
		const lines = renderUsageSummary(pricedView(), testTheme, width, { grid: true }).map(stripAnsi)
		const heads = lines.find((line) => /now\s+window\s+session/.test(line)) ?? ""
		const row = lines.find((line) => line.includes("System prompt")) ?? ""

		expect(heads.includes("cost")).toBe(showCost)
		expect(row.includes("$0.10")).toBe(showCost)
	})

	it("prints cost totals from rounded cents so the line adds up", () => {
		const base = pricedView()
		const baseCost = base.cost
		if (baseCost === undefined) throw new Error("Missing test prices")
		const withCost = (input: number, output: number): UsageView => ({
			...base,
			cost: { ...baseCost, input, output, total: input + output },
		})

		expect(renderUsageSummary(withCost(0.014, 0.014), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.03 (input $0.01 · output $0.02)",
		)
		expect(renderUsageSummary(withCost(0.0757, 0.0061), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.08 (input $0.08 · output <$0.01)",
		)
		expect(renderUsageSummary(withCost(0.0061, 0.0757), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.08 (input $0.01 · output $0.07)",
		)
		expect(renderUsageSummary(withCost(0.05, 0), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.05 (input $0.05 · output $0.00)",
		)
		expect(renderUsageSummary(withCost(0, 0.05), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.05 (input $0.00 · output $0.05)",
		)
		const tiny = renderUsageSummary(withCost(0.004, 0), testTheme, 200, { grid: false }).join("\n")
		expect(tiny).toContain("Estimated cost at list prices: <$0.01")
		expect(tiny).not.toContain("<$0.01 (")
		expect(renderUsageSummary(withCost(0.08, 0), testTheme, 200, { grid: false }).join("\n")).toContain(
			"Estimated cost at list prices: $0.08 (input $0.08 · output $0.00)",
		)
	})

	it("uses a dash for both unpriced output rows and their Total", () => {
		const priced = wrapped(
			makeEntry({
				provider: KIMCHI_PROVIDER_ID,
				usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 0 },
				input: [{ category: "systemPrompt", chars: 400, input: 100 }],
			}),
		)
		const unpriced = wrapped(
			makeEntry({
				model: "unlisted-model",
				provider: KIMCHI_PROVIDER_ID,
				usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 5 },
				output: [{ kind: "text", chars: 20, tokens: 5 }],
			}),
		)
		const view = buildUsageView({
			sessionEntries: [priced, unpriced],
			branchEntries: [priced, unpriced],
			contextUsage: undefined,
			model: "test-model",
			modelContextWindow: 1000,
			prices: TEST_PRICES,
		})
		const lines = renderUsageDetails(view, testTheme, 120).map(stripAnsi)

		expect(lines.find((line) => line.startsWith("Text"))).toMatch(/–\s*$/)
		expect(lines.find((line) => line.startsWith("Total"))).toMatch(/–\s*$/)
	})

	it("deduplicates unpriced models, preserves their order, and expands all names in details", () => {
		const models = ["unlisted-one", "unlisted-two", "unlisted-two", "unlisted-three", "unlisted-four"]
		const entries = models.map((model) =>
			wrapped(
				makeEntry({
					model,
					provider: KIMCHI_PROVIDER_ID,
					input: [{ category: "systemPrompt", chars: 40, input: 10 }],
				}),
			),
		)
		const view = buildUsageView({
			sessionEntries: entries,
			branchEntries: entries,
			contextUsage: undefined,
			model: "test-model",
			modelContextWindow: 1000,
			prices: TEST_PRICES,
		})

		const summary = renderUsageSummary(view, testTheme, 500, { grid: false }).map(stripAnsi).join("\n")
		const details = renderUsageDetails(view, testTheme, 500).map(stripAnsi).join("\n")
		expect(summary).toContain(
			"No list price for unlisted-one, unlisted-two, unlisted-three, …; the session's own calls are shown in tokens only.",
		)
		expect(details).toContain(
			"No list price for unlisted-one, unlisted-two, unlisted-three, unlisted-four; the session's own calls are shown in tokens only.",
		)
		expect(details.match(/unlisted-two/g)).toHaveLength(1)
	})

	it.each([74, 73])("sets the detail cost columns from the width boundary at %i", (width) => {
		const run = { ...subagentRun("Reviewer", 100, 0, 10), cost: 0.12 }
		const view = viewWithSubagents(
			pricedView([{ category: "systemPrompt", chars: 400, input: 100 }], {
				usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 5 },
				output: [{ kind: "text", chars: 20, tokens: 5 }],
			}),
			[run],
		)
		const lines = renderUsageDetails(view, testTheme, width).map(stripAnsi)
		const footer = lines.findIndex((line) => line.startsWith("Session so far:"))
		const tables = lines.slice(0, footer).join("\n")
		const text = lines.join("\n")

		expect(text).toContain("$0.10")
		expect(text).toContain("$0.01")
		expect(text).toContain("$0.12")
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		if (width === 73) expect(tables).not.toContain("$")
		else {
			expect(tables).toContain("$0.10")
			expect(tables).toContain("$0.01")
			expect(tables).toContain("$0.12")
		}
	})

	it("shows ten priced subagent runs and a priced overflow row for eleven runs", () => {
		const runs = Array.from({ length: 11 }, (_, index) => ({
			...subagentRun(`Agent-${index.toString().padStart(2, "0")}`, 100, 0, 10),
			cost: 0.01,
		}))
		const lines = renderUsageDetails(viewWithSubagents(pricedView(), runs), testTheme, 120).map(stripAnsi)
		const more = lines.find((line) => line.startsWith("1 more")) ?? ""

		expect(lines.filter((line) => /^Agent-\d{2} /.test(line))).toHaveLength(10)
		expect(more).toContain("$0.01")
	})

	it("shows subagent cost and unpriced calls in the summary and aligned detail totals", () => {
		const run = {
			...subagentRun("Reviewer", 100, 0, 10),
			calls: 2,
			cost: 0.12,
			unpricedCalls: 1,
			unpricedModels: ["unlisted-model"],
		}
		const view = viewWithSubagents(pricedView(), [run])
		const summary = renderUsageSummary(view, testTheme, 300, { grid: false }).map(stripAnsi).join("\n")
		const details = renderUsageDetails(view, testTheme, 120).map(stripAnsi)
		const subagentHead = details.findIndex((line) => line.includes("Subagents") && line.includes("cost"))
		const firstRow = details[subagentHead + 1] ?? ""

		expect(summary).toContain("10 output tokens · $0.12 (1 call unpriced: unlisted-model)")
		expect(subagentHead).toBeGreaterThanOrEqual(0)
		expect(details[subagentHead]).toMatch(/output\s+cost/)
		expect(firstRow).toContain("$0.12")
		expect(firstRow.indexOf("$0.12") + "$0.12".length).toBe(details[subagentHead].indexOf("cost") + "cost".length)
	})

	it("shows priced subagent cost when every parent call is unpriced", () => {
		const run = { ...subagentRun("Reviewer", 100, 0, 10), cost: 0.12 }
		const view = viewWithSubagents(
			pricedView([{ category: "systemPrompt", chars: 40, input: 10 }], { model: "unlisted-model" }),
			[run],
		)
		const summary = renderUsageSummary(view, testTheme, 300, { grid: false }).map(stripAnsi).join("\n")
		const details = renderUsageDetails(view, testTheme, 120).map(stripAnsi).join("\n")

		expect(summary).toContain("No list price for unlisted-model; the session's own calls are shown in tokens only.")
		expect(summary).toContain("10 output tokens · $0.12")
		expect(details).toMatch(/Reviewer[^\n]*\$0\.12/)
		expect(details).toMatch(/Total[^\n]*\$0\.12/)
	})

	it("lists at most three unpriced subagent models in the summary and all in details", () => {
		const run = {
			...subagentRun("Reviewer", 100, 0, 10),
			calls: 4,
			cost: 0.12,
			unpricedCalls: 4,
			unpricedModels: ["one", "two", "three", "four"],
		}
		const view = viewWithSubagents(pricedView(), [run])
		const summary = renderUsageSummary(view, testTheme, 500, { grid: false }).map(stripAnsi).join("\n")
		const details = renderUsageDetails(view, testTheme, 500).map(stripAnsi).join("\n")

		expect(summary).toContain("(4 calls unpriced: one, two, three, …)")
		expect(details).toContain("(4 calls unpriced: one, two, three, four)")
	})

	it("discloses cache-write pricing for subagent calls", () => {
		const run = { ...subagentRun("Reviewer", 100, 0, 10), cost: 0.12, cacheWritesAsInput: true }
		const view = viewWithSubagents(pricedView(), [run])

		expect(renderUsageSummary(view, testTheme, 300, { grid: false }).join("\n")).toContain(
			"Cache writes are priced as input.",
		)
	})
})
