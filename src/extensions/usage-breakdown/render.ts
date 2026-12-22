import type { Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { formatUsd } from "./prices.js"
import type { SubagentUsage } from "./subagents.js"
import type { UsageGroup, UsageView, UsageViewNode } from "./view-model.js"

const GROUP_COLORS: Record<UsageGroup, Parameters<Theme["fg"]>[0]> = {
	systemPrompt: "accent",
	systemTools: "syntaxKeyword",
	mcpTools: "mdLink",
	rules: "warning",
	skills: "success",
	messages: "text",
	unattributed: "muted",
}

const EMPTY_MESSAGE = "No model calls recorded in this session yet. Send a prompt, then run /usage again."
const EARLIER_CALLS_MESSAGE =
	"No breakdown is recorded for this session's earlier model calls. It starts with the next call."
const STALE_MESSAGE =
	"The context changed after the last model call. The figures below are from before the change and update on the next call."

export function formatTokenCount(n: number): string {
	const value = Number.isFinite(n) && n > 0 ? Math.round(n) : 0
	if (value < 1000) return String(value)
	if (value < 100_000) return `${(value / 1000).toFixed(1)}k`
	if (value < 1_000_000) return `${Math.round(value / 1000)}k`
	return `${(value / 1_000_000).toFixed(1)}M`
}

export function gridCells(view: UsageView, cellCount: number): Array<UsageGroup | "free"> {
	if (view.contextUnknown) return []
	if (!Number.isFinite(cellCount) || cellCount < 1) return []
	const count = Math.floor(cellCount)
	const window = view.contextWindow
	if (window === undefined || !Number.isFinite(window) || window <= 0) return []

	const counts = view.rows.map(() => 0)
	let cumulative = 0
	let previousBoundary = 0
	for (const [index, row] of view.rows.entries()) {
		cumulative = Math.min(window, cumulative + Math.max(0, row.now))
		const boundary = Math.round((count * cumulative) / window)
		counts[index] = boundary - previousBoundary
		previousBoundary = boundary
	}
	counts.push(count - previousBoundary)

	for (const [index, row] of view.rows.entries()) {
		if (row.now <= 0 || counts[index] > 0) continue
		let donor = 0
		for (let candidate = 1; candidate < counts.length; candidate++) {
			if (counts[candidate] >= counts[donor]) donor = candidate
		}
		if (counts[donor] <= 1) continue
		counts[donor]--
		counts[index]++
	}

	const cells: Array<UsageGroup | "free"> = []
	for (const [index, row] of view.rows.entries()) {
		for (let cell = 0; cell < counts[index]; cell++) cells.push(row.group)
	}
	for (let cell = 0; cell < counts[counts.length - 1]; cell++) cells.push("free")
	return cells
}

function fitLabel(label: string, width: number): string {
	if (visibleWidth(label) <= width) return `${label}${" ".repeat(Math.max(0, width - visibleWidth(label)))}`
	if (width <= 1) return "…".slice(0, width)
	const result = Array.from(label)
	while (result.length > 0 && visibleWidth(`${result.join("")}…`) > width) result.pop()
	const fitted = result.join("")
	return `${fitted}…${" ".repeat(Math.max(0, width - visibleWidth(`${fitted}…`)))}`
}

function padded(styled: string, width: number): string {
	return `${styled}${" ".repeat(Math.max(0, width - visibleWidth(styled)))}`
}

function ratioPercent(part: number, whole: number): number {
	const value = (100 * part) / whole
	return Number.isFinite(value) && value >= 0 ? value : 0
}

function headerLine(view: UsageView, theme: Theme): string {
	if (view.contextUnknown) {
		return theme.bold(
			`${view.model === undefined ? "" : `${view.model} · `}context size unknown until the next model call`,
		)
	}
	const used = formatTokenCount(view.used)
	if (view.contextWindow === undefined) {
		return theme.bold(`${view.model === undefined ? "" : `${view.model} · `}${used} tokens in context`)
	}
	const percent = Math.round(ratioPercent(view.used, view.contextWindow))
	const context = `${used} of ${formatTokenCount(view.contextWindow)} tokens in context (${percent}%)`
	return theme.bold(view.model === undefined ? context : `${view.model} · ${context}`)
}

function shareOfWindow(tokens: number, contextWindow: number | undefined): string {
	return contextWindow === undefined ? "" : `${ratioPercent(tokens, contextWindow).toFixed(1)}%`
}

function isPricedView(view: UsageView): boolean {
	return view.cost !== undefined && view.cost.unpricedCalls < view.session.calls
}

function showSubagentCost(view: UsageView): boolean {
	const subagents = view.subagents
	return view.cost !== undefined && subagents !== undefined && subagents.calls > subagents.unpricedCalls
}

function costValue(cost: number, tokens: number): string {
	return tokens > 0 && cost === 0 ? "–" : formatUsd(cost)
}

function limitedModelList(models: readonly string[]): string {
	return `${models.slice(0, 3).join(", ")}${models.length > 3 ? ", …" : ""}`
}

function summaryTable(view: UsageView, theme: Theme, showCost: boolean): string[] {
	const heading = theme.bold("Estimated tokens by category")
	const heads = `${" ".repeat(20)}${theme.fg("muted", "now".padStart(8))}${theme.fg("muted", "window".padStart(8))}${theme.fg("muted", "session".padStart(8))}${showCost ? theme.fg("muted", "cost".padStart(9)) : ""}`
	const lines = [heading, heads]
	for (const row of view.rows) {
		const prefix = `${theme.fg(GROUP_COLORS[row.group], "■")} ${theme.fg("text", fitLabel(row.label, 16))}  `
		const now = theme.fg("text", formatTokenCount(row.now).padStart(8))
		const share = theme.fg("text", shareOfWindow(row.now, view.contextWindow).padStart(8))
		const session = theme.fg("text", formatTokenCount(row.session).padStart(8))
		const cost = showCost ? theme.fg("text", costValue(row.cost, row.session).padStart(9)) : ""
		lines.push(`${prefix}${now}${share}${session}${cost}`)
	}
	if (view.free !== undefined) {
		const prefix = `${theme.fg("dim", "□")} ${theme.fg("text", fitLabel("Free space", 16))}  `
		const free = theme.fg("text", formatTokenCount(view.free).padStart(8))
		const share = theme.fg("text", shareOfWindow(view.free, view.contextWindow).padStart(8))
		lines.push(`${prefix}${free}${share}${" ".repeat(8)}${showCost ? " ".repeat(9) : ""}`)
	}
	return lines
}

function gridLines(view: UsageView, theme: Theme, columns: number, rows: number): string[] {
	const cells = gridCells(view, columns * rows)
	const lines: string[] = []
	for (let row = 0; row < rows; row++) {
		let line = ""
		for (const cell of cells.slice(row * columns, row * columns + columns)) {
			line += cell === "free" ? theme.fg("dim", "□ ") : theme.fg(GROUP_COLORS[cell], "■ ")
		}
		lines.push(line)
	}
	return lines
}

function summaryBody(view: UsageView, theme: Theme, width: number, grid: boolean): string[] {
	const priced = isPricedView(view)
	const tableWidth = priced ? 53 : 44
	const table = summaryTable(view, theme, priced && width >= 53)
	if (!grid || view.contextUnknown || view.contextWindow === undefined || width < 40) return table
	const sideBySide = width >= 23 + tableWidth
	const columns = sideBySide && width < 43 + tableWidth ? 10 : 20
	const rows = sideBySide ? 10 : 5
	const gridWidth = columns * 2
	const visualGrid = gridLines(view, theme, columns, rows)
	if (!sideBySide) return [...visualGrid, "", ...table]

	const lines: string[] = []
	const lineCount = Math.max(visualGrid.length, table.length)
	for (let index = 0; index < lineCount; index++) {
		const left = visualGrid[index] ?? ""
		lines.push(`${padded(left, gridWidth)}   ${table[index] ?? ""}`)
	}
	return lines
}

function emptyMessage(view: UsageView, hints = true): string {
	if (view.hasData || view.session.assistantMessages === 0) {
		return hints ? EMPTY_MESSAGE : "No model calls recorded in this session yet."
	}
	return hints ? EARLIER_CALLS_MESSAGE : "No breakdown is recorded for this session's earlier model calls."
}

function sessionFooter(view: UsageView, theme: Theme, allUnpricedModels = false, hints = true): string[] {
	const input = view.session.input + view.session.cacheRead + view.session.cacheWrite
	const cachePercent = Math.round(ratioPercent(view.session.cacheRead, input))
	const calls = view.session.calls === 1 ? "1 model call" : `${view.session.calls} model calls`
	const lines = [
		theme.fg(
			"text",
			`Session so far: ${calls} · ${formatTokenCount(input)} input tokens (${cachePercent}% read from cache) · ${formatTokenCount(view.session.output)} output tokens`,
		),
	]
	const cost = view.cost
	const modelList = allUnpricedModels
		? (cost?.unpricedModels ?? []).join(", ")
		: limitedModelList(cost?.unpricedModels ?? [])
	if (cost === undefined) {
		if (view.priceListRequested) {
			lines.push(theme.fg("muted", "No price list available right now; showing tokens only."))
		} else if (view.session.calls > 0) {
			lines.push(theme.fg("muted", "List prices are available for gateway models only; showing tokens only."))
		}
	} else if (isPricedView(view)) {
		const totalCents = Math.round(cost.total * 100)
		const inputCents = Math.min(totalCents, Math.round(cost.input * 100))
		const outputCents = totalCents - inputCents
		const inputCost = cost.input > 0 && inputCents === 0 ? "<$0.01" : formatUsd(inputCents / 100)
		const outputCost = cost.output > 0 && outputCents === 0 ? "<$0.01" : formatUsd(outputCents / 100)
		let line =
			cost.total > 0 && totalCents === 0
				? "Estimated cost at list prices: <$0.01"
				: `Estimated cost at list prices: ${formatUsd(totalCents / 100)} (input ${inputCost} · output ${outputCost})`
		if (cost.unpricedCalls > 0) {
			const unpriced =
				cost.unpricedCalls === 1
					? "1 model call without a list price is not included"
					: `${cost.unpricedCalls} model calls without a list price are not included`
			line += ` · ${unpriced} (${modelList})`
		}
		lines.push(theme.fg("text", line))
	} else if (view.session.calls > 0) {
		lines.push(theme.fg("muted", `No list price for ${modelList}; the session's own calls are shown in tokens only.`))
	}
	if (cost?.cacheWritesAsInput || view.subagents?.cacheWritesAsInput) {
		lines.push(theme.fg("muted", "Cache writes are priced as input."))
	}
	if (view.session.assistantMessages > view.session.calls) {
		lines.push(
			theme.fg(
				"muted",
				`Covers ${view.session.calls} of ${view.session.assistantMessages} model calls; the others have no recorded breakdown.`,
			),
		)
	}
	const billedCost = hints
		? "Billed cost of the session: /session-costs"
		: "The billed cost of the session is shown by the /session-costs command."
	const subagents = view.subagents
	if (subagents === undefined || subagents.runs.length === 0) {
		lines.push(theme.fg("muted", billedCost))
		return lines
	}
	const runCount = subagents.runs.length === 1 ? "1 run" : `${subagents.runs.length} runs`
	const estimatedCost = showSubagentCost(view) ? ` · ${formatUsd(subagents.cost)}` : ""
	const subagentModelList = allUnpricedModels
		? subagents.unpricedModels.join(", ")
		: limitedModelList(subagents.unpricedModels)
	const unpriced =
		cost !== undefined && subagents.unpricedCalls > 0
			? ` (${subagents.unpricedCalls === 1 ? "1 call" : `${subagents.unpricedCalls} calls`} unpriced: ${subagentModelList})`
			: ""
	const unreadable = subagents.unreadable > 0 ? ` · ${subagents.unreadable} without a readable log` : ""
	lines.push(
		theme.fg(
			"text",
			`Subagents: ${runCount} · ${formatTokenCount(subagents.input)} input tokens (${Math.round(ratioPercent(subagents.cacheRead, subagents.input))}% read from cache) · ${formatTokenCount(subagents.output)} output tokens${estimatedCost}${unpriced}${unreadable}`,
		),
		theme.fg("muted", `Subagent tokens are not in the table above. ${billedCost}`),
	)
	return lines
}

function findingsSection(view: UsageView, theme: Theme, width: number): string[] {
	if (view.findings.length === 0) return []
	const lines = ["", theme.bold("Worth a look")]
	for (const finding of view.findings) {
		lines.push(...wrapTextWithAnsi(theme.fg("text", `• ${finding.title}: ${finding.detail} ${finding.advice}`), width))
	}
	return lines
}

export function renderUsageSummary(view: UsageView, theme: Theme, width: number, options: { grid: boolean }): string[] {
	const safeWidth = Math.max(1, width)
	const lines = [...wrapTextWithAnsi(headerLine(view, theme), safeWidth), ""]
	if (!view.hasData) {
		lines.push(...wrapTextWithAnsi(theme.fg("muted", emptyMessage(view)), safeWidth))
	} else {
		if (view.stale) lines.push(...wrapTextWithAnsi(theme.fg("muted", STALE_MESSAGE), safeWidth), "")
		lines.push(...summaryBody(view, theme, safeWidth, options.grid), "")
	}
	for (const line of sessionFooter(view, theme)) lines.push(...wrapTextWithAnsi(line, safeWidth))
	lines.push(...findingsSection(view, theme, safeWidth))
	return truncateLinesToWidth(lines, safeWidth)
}

function cachedPercent(node: UsageViewNode): string {
	return node.session === 0 ? "" : `${Math.round(ratioPercent(node.cached, node.session))}%`
}

function detailLine(node: UsageViewNode, theme: Theme, depth: number, showCost: boolean, group?: UsageGroup): string {
	const prefix = group === undefined ? "  " : `${theme.fg(GROUP_COLORS[group], "■")} `
	const indentedLabel = `${" ".repeat(depth * 2)}${node.label}`
	const label = theme.fg("text", fitLabel(indentedLabel, 34))
	const now = theme.fg("text", formatTokenCount(node.now).padStart(9))
	const session = theme.fg("text", formatTokenCount(node.session).padStart(9))
	const cached = theme.fg("text", cachedPercent(node).padStart(9))
	const cost = showCost ? theme.fg("text", costValue(node.cost, node.session).padStart(9)) : ""
	return `${prefix}${label}  ${now}${session}${cached}${cost}`
}

const DETAIL_CHILD_LIMIT = 10

function combinedNode(nodes: readonly UsageViewNode[]): UsageViewNode {
	const result: UsageViewNode = {
		label: `${nodes.length} more`,
		now: 0,
		session: 0,
		cached: 0,
		cost: 0,
		children: [],
	}
	for (const node of nodes) {
		result.now += node.now
		result.session += node.session
		result.cached += node.cached
		result.cost += node.cost
	}
	return result
}

function detailsTable(view: UsageView, theme: Theme, showCost: boolean): string[] {
	const heading = theme.bold("Estimated tokens by category")
	const heads = `${theme.fg("text", "now".padStart(9))}${theme.fg("text", "session".padStart(9))}${theme.fg("text", "cached".padStart(9))}${showCost ? theme.fg("text", "cost".padStart(9)) : ""}`
	const lines = [`${heading}${" ".repeat(Math.max(2, 38 - visibleWidth(heading)))}${heads}`]
	for (const row of view.rows) {
		lines.push(detailLine(row, theme, 0, showCost, row.group))
		const children = row.group === "messages" ? row.children : row.children.slice(0, DETAIL_CHILD_LIMIT)
		for (const child of children) {
			lines.push(detailLine(child, theme, 1, showCost))
			for (const grandchild of child.children.slice(0, DETAIL_CHILD_LIMIT)) {
				lines.push(detailLine(grandchild, theme, 2, showCost))
			}
			const remaining = child.children.slice(DETAIL_CHILD_LIMIT)
			if (remaining.length > 0) lines.push(detailLine(combinedNode(remaining), theme, 2, showCost))
		}
		if (row.group !== "messages" && row.children.length > DETAIL_CHILD_LIMIT) {
			lines.push(detailLine(combinedNode(row.children.slice(DETAIL_CHILD_LIMIT)), theme, 1, showCost))
		}
	}
	if (view.free !== undefined) {
		const prefix = `${theme.fg("dim", "□")} ${theme.fg("text", fitLabel("Free space", 34))}  `
		lines.push(
			`${prefix}${theme.fg("text", formatTokenCount(view.free).padStart(9))}${" ".repeat(18)}${showCost ? " ".repeat(9) : ""}`,
		)
	}
	return lines
}

function subagentFiguresLine(
	label: string,
	input: number,
	cacheRead: number,
	output: number,
	cost: number,
	theme: Theme,
	showCost: boolean,
): string {
	const cached = input === 0 ? "" : `${Math.round(ratioPercent(cacheRead, input))}%`
	const estimatedCost = showCost ? theme.fg("text", costValue(cost, input + output).padStart(9)) : ""
	return `${theme.fg("text", fitLabel(label, 36))}  ${theme.fg("text", formatTokenCount(input).padStart(9))}${theme.fg("text", cached.padStart(9))}${theme.fg("text", formatTokenCount(output).padStart(9))}${estimatedCost}`
}

function subagentRunLine(run: SubagentUsage, theme: Theme, showCost: boolean): string {
	const label = run.description === undefined ? run.label : `${run.label} · ${run.description}`
	if (run.readable) return subagentFiguresLine(label, run.input, run.cacheRead, run.output, run.cost, theme, showCost)
	return `${theme.fg("text", fitLabel(label, 36))}  ${theme.fg("muted", "no readable log")}`
}

function subagentDetailsSection(view: UsageView, theme: Theme, showCost: boolean): string[] {
	const subagents = view.subagents
	if (subagents === undefined || subagents.runs.length === 0) return []
	const runs = [...subagents.runs].sort((a, b) => b.input - a.input || a.label.localeCompare(b.label))
	const lines: string[] = []
	for (const run of runs.slice(0, DETAIL_CHILD_LIMIT)) lines.push(subagentRunLine(run, theme, showCost))
	const remaining = runs.slice(DETAIL_CHILD_LIMIT)
	if (remaining.length > 0) {
		lines.push(
			subagentFiguresLine(
				`${remaining.length} more`,
				remaining.reduce((sum, run) => sum + run.input, 0),
				remaining.reduce((sum, run) => sum + run.cacheRead, 0),
				remaining.reduce((sum, run) => sum + run.output, 0),
				remaining.reduce((sum, run) => sum + run.cost, 0),
				theme,
				showCost,
			),
		)
	}
	lines.push(
		subagentFiguresLine(
			"Total",
			subagents.input,
			subagents.cacheRead,
			subagents.output,
			subagents.cost,
			theme,
			showCost,
		),
	)
	if (subagents.unreadable > 0) {
		const message =
			subagents.unreadable === 1
				? "1 subagent log could not be read; its tokens are not included."
				: `${subagents.unreadable} subagent logs could not be read; their tokens are not included.`
		lines.push(theme.fg("muted", message))
	}
	lines.push("")
	const heading = theme.bold("Subagents")
	const heads = `${theme.fg("text", "input".padStart(9))}${theme.fg("text", "cached".padStart(9))}${theme.fg("text", "output".padStart(9))}${showCost ? theme.fg("text", "cost".padStart(9)) : ""}`
	return [`${heading}${" ".repeat(Math.max(2, 38 - visibleWidth(heading)))}${heads}`, ...lines]
}

export function renderUsageDetails(
	view: UsageView,
	theme: Theme,
	width: number,
	options: { hints: boolean } = { hints: true },
): string[] {
	const safeWidth = Math.max(1, width)
	const lines = [...wrapTextWithAnsi(headerLine(view, theme), safeWidth), ""]
	if (!view.hasData) {
		lines.push(...wrapTextWithAnsi(theme.fg("muted", emptyMessage(view, options.hints)), safeWidth), "")
	} else {
		if (view.stale) lines.push(...wrapTextWithAnsi(theme.fg("muted", STALE_MESSAGE), safeWidth), "")
		const showCost = isPricedView(view) && safeWidth >= 74
		lines.push(...detailsTable(view, theme, showCost), "", theme.bold("Output over the session"))
		for (const output of view.output) {
			lines.push(
				`${theme.fg("text", fitLabel(output.label, 47))}${theme.fg("text", formatTokenCount(output.tokens).padStart(9))}${showCost ? theme.fg("text", costValue(output.cost, output.tokens).padStart(9)) : ""}`,
			)
		}
		lines.push(
			`${theme.fg("text", fitLabel("Total", 47))}${theme.fg("text", formatTokenCount(view.session.output).padStart(9))}${showCost ? theme.fg("text", costValue(view.cost?.output ?? 0, view.session.output).padStart(9)) : ""}`,
			"",
		)
	}
	lines.push(...subagentDetailsSection(view, theme, showSubagentCost(view) && safeWidth >= 74))
	for (const line of sessionFooter(view, theme, true, options.hints)) lines.push(...wrapTextWithAnsi(line, safeWidth))
	lines.push(...findingsSection(view, theme, safeWidth))
	const fixable = view.findings.filter((finding) => finding.fixable).length
	if (options.hints && fixable > 0) {
		lines.push(
			...wrapTextWithAnsi(
				theme.fg("muted", `Type /usage fix to ask the agent to act on ${fixable} of ${view.findings.length}.`),
				safeWidth,
			),
		)
	}
	return truncateLinesToWidth(lines, safeWidth)
}
