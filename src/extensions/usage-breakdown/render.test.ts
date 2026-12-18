import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import {
	CONTEXT_ASSEMBLY_ENTRY_TYPE,
	CONTEXT_ASSEMBLY_SCHEMA_VERSION,
	type ContextAssemblyEntry,
	type ContextAssemblyToolSurface,
} from "../context-assembly.js"
import type { UsageBreakdownEntry, UsageBreakdownRow } from "./attribution.js"
import { formatTokenCount, gridCells, renderUsageDetails, renderUsageSummary } from "./render.js"
import type { SubagentUsage } from "./subagents.js"
import { type BuildUsageViewInput, buildUsageView, type UsageView } from "./view-model.js"

function stripAnsi(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
	return text.replace(/\x1b\[[0-9;]*m/g, "")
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

function namedToolsView(count: number): UsageView {
	const tools = Array.from({ length: count }, (_, index) => toolSurface(`tool-${index.toString().padStart(2, "0")}`))
	const chars = tools.reduce((sum, tool) => sum + tool.name.length + tool.descriptionChars + tool.schemaChars, 0)
	const usage = wrapped(makeEntry({ input: [{ category: "toolDefinitions", chars, input: count * 10 }] }))
	return buildUsageView({
		sessionEntries: [wrappedContextAssembly(prefixChangeEntry(tools)), usage],
		branchEntries: [wrappedContextAssembly(prefixChangeEntry(tools)), usage],
		contextUsage: undefined,
		model: "test-model",
		modelContextWindow: 100_000,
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
