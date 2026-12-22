import type { ContextUsage } from "@earendil-works/pi-coding-agent"
import type { UsageBreakdownEntry } from "./attribution.js"
import { directMcpToolsOf, readUsageBreakdownEntries, recordedUsage } from "./attribution.js"
import type { UsageFinding } from "./findings.js"
import { findUsageIssues } from "./findings.js"
import {
	LOADED_SKILLS_LABEL,
	OTHER_LABEL,
	PROJECT_GUIDELINES_LABEL,
	SKILL_LIST_LABEL,
	TOOL_CALLS_LABEL,
	TOOL_RESULTS_LABEL,
} from "./labels.js"
import {
	applyContextAssembly,
	applyDirectMcpTools,
	cleanName,
	emptyPrefixNames,
	type NamedShare,
	type PrefixNames,
	splitTokens,
} from "./names.js"
import { type ModelPrice, type PriceList, pricedModelId, priceForEntry } from "./prices.js"
import type { SubagentTotals } from "./subagents.js"

export type UsageGroup = "systemPrompt" | "systemTools" | "mcpTools" | "rules" | "skills" | "messages" | "unattributed"

export interface UsageViewNode {
	label: string
	/** Tokens in the context window now. */
	now: number
	/** Input-side tokens sent over the session. */
	session: number
	/** The part of `session` that was read from the provider cache. */
	cached: number
	/** Estimated input-side cost in dollars at list prices. */
	cost: number
	children: UsageViewNode[]
}

export interface UsageViewRow extends UsageViewNode {
	group: UsageGroup
}

export interface UsageView {
	/** False when the session has no entry yet. */
	hasData: boolean
	model: string | undefined
	contextWindow: number | undefined
	/** Sum of `now` over all rows. */
	used: number
	/** `contextWindow - used`, never below 0. undefined when contextWindow is undefined. */
	free: number | undefined
	/** True when the context changed after the last recorded call. */
	stale: boolean
	/** True when compaction hid the current context size and the branch has no recorded entry. */
	contextUnknown: boolean
	rows: UsageViewRow[]
	session: {
		calls: number
		/** Assistant messages that meet the attribution-entry criteria in the session log. */
		assistantMessages: number
		input: number
		cacheRead: number
		cacheWrite: number
		output: number
	}
	/** Names of tools that entries of this session counted as MCP tools although their name does not say so: cleaned, without duplicates, in order of first appearance. */
	directMcpTools: string[]
	/** Output tokens over the session, by kind. */
	output: Array<{ label: string; tokens: number; cost: number }>
	/** Estimated session cost at list prices; undefined when no price list is available. */
	cost:
		| {
				/** Input-side cost of the session: the sum of the groups' cost. */
				input: number
				output: number
				total: number
				/** Calls whose model has no list price. Their tokens are not in the estimate. */
				unpricedCalls: number
				/** Their model ids, cleaned, without duplicates, in order of first appearance. */
				unpricedModels: string[]
				/** True when the session has cache-write tokens on a priced call. */
				cacheWritesAsInput: boolean
		  }
		| undefined
	/** Whether the command attempted to fetch a gateway price list. */
	priceListRequested: boolean
	/** Subagent tokens, shown separately because each run has its own context window. */
	subagents: SubagentTotals | undefined
	findings: UsageFinding[]
}

export interface BuildUsageViewInput {
	/** `ctx.sessionManager.getEntries()` */
	sessionEntries: readonly unknown[]
	/** `ctx.sessionManager.getBranch()` */
	branchEntries: readonly unknown[]
	/** `ctx.getContextUsage()`; may be undefined */
	contextUsage: Pick<ContextUsage, "tokens" | "contextWindow"> | undefined
	/** `ctx.model?.id` */
	model: string | undefined
	/** `ctx.model?.contextWindow` */
	modelContextWindow: number | undefined
	prices?: PriceList
	priceListRequested?: boolean
	subagents?: SubagentTotals
}

export const USAGE_GROUP_ORDER: readonly UsageGroup[] = [
	"systemPrompt",
	"systemTools",
	"mcpTools",
	"rules",
	"skills",
	"messages",
	"unattributed",
]

export const USAGE_GROUP_LABELS: Record<UsageGroup, string> = {
	systemPrompt: "System prompt",
	systemTools: "System tools",
	mcpTools: "MCP tools",
	rules: "Rules",
	skills: "Skills",
	messages: "Messages",
	unattributed: "Not attributed",
}

const MESSAGE_CHILD_ORDER = [
	"User prompts",
	"Assistant text",
	"Assistant thinking",
	TOOL_CALLS_LABEL,
	TOOL_RESULTS_LABEL,
	"Guidance",
	"Summaries",
	"Shell commands",
	"Since the last model call",
] as const

const MESSAGE_CATEGORY_LABELS: Record<string, (typeof MESSAGE_CHILD_ORDER)[number]> = {
	userPrompt: "User prompts",
	assistantText: "Assistant text",
	assistantThinking: "Assistant thinking",
	assistantToolCall: TOOL_CALLS_LABEL,
	toolResult: TOOL_RESULTS_LABEL,
	guidance: "Guidance",
	compactionSummary: "Summaries",
	branchSummary: "Summaries",
	userBash: "Shell commands",
}

const OUTPUT_LABELS = {
	text: "Text",
	thinking: "Thinking",
	toolCall: "Tool calls",
} as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function numberValue(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
		? value
		: 0
}

function rowsValue(entry: UsageBreakdownEntry, field: "input" | "output"): readonly unknown[] {
	const value = asRecord(entry)?.[field]
	return Array.isArray(value) ? value : []
}

function emptyNode(label: string): UsageViewNode {
	return { label, now: 0, session: 0, cached: 0, cost: 0, children: [] }
}

function ensureChild(parent: UsageViewNode, label: string): UsageViewNode {
	let child = parent.children.find((candidate) => candidate.label === label)
	if (!child) {
		child = emptyNode(label)
		parent.children.push(child)
	}
	return child
}

function inputSide(row: Record<string, unknown>): number {
	return numberValue(row.input) + numberValue(row.cacheRead) + numberValue(row.cacheWrite)
}

function namedLabel(name: unknown): string {
	if (typeof name !== "string") return OTHER_LABEL
	const cleaned = cleanName(name)
	if (!cleaned) return OTHER_LABEL
	return cleaned === OTHER_LABEL ? `"${OTHER_LABEL}"` : cleaned
}

function rulesLabel(name: unknown): string {
	if (name === "projectGuidelines") return PROJECT_GUIDELINES_LABEL
	if (name === "agents-rule") return "Agent rules"
	if (name === "behaviour") return "Behaviours"
	return namedLabel(name)
}

function skillsLabel(name: unknown): string {
	if (name === "catalogue") return SKILL_LIST_LABEL
	if (name === "skill_autoload") return LOADED_SKILLS_LABEL
	return namedLabel(name)
}

interface NodeFigures {
	now?: number
	session?: number
	cached?: number
	price?: ModelPrice
}

interface StoredNodeFigures {
	now: number
	session: number
	cached: number
	cost: number
}

function inputSideCost(session: number, cached: number, price: ModelPrice | undefined): number {
	return price === undefined ? 0 : (session - cached) * price.input + cached * price.cachedInput
}

function addFigures(node: UsageViewNode, figures: NodeFigures): void {
	node.now += figures.now ?? 0
	node.session += figures.session ?? 0
	node.cached += figures.cached ?? 0
	node.cost += inputSideCost(figures.session ?? 0, figures.cached ?? 0, figures.price)
}

type FigureField = keyof StoredNodeFigures
type UnsplitFigures = Map<UsageViewNode, StoredNodeFigures>

function addUnsplitFigure(unsplit: UnsplitFigures, node: UsageViewNode, field: FigureField, amount: number): void {
	let figures = unsplit.get(node)
	if (!figures) {
		figures = { now: 0, session: 0, cached: 0, cost: 0 }
		unsplit.set(node, figures)
	}
	figures[field] += amount
}

function addNamedFigures(
	node: UsageViewNode,
	parentChars: number,
	shares: readonly NamedShare[],
	figures: NodeFigures,
	unsplit: UnsplitFigures,
): void {
	const added = new Map<UsageViewNode, { session: number; cached: number }>()
	let addedUnsplitSession = false
	const addShareFigure = (target: UsageViewNode, field: "now" | "session" | "cached", amount: number): void => {
		target[field] += amount
		if (field === "now") return
		let targetFigures = added.get(target)
		if (!targetFigures) {
			targetFigures = { session: 0, cached: 0 }
			added.set(target, targetFigures)
		}
		targetFigures[field] += amount
	}

	for (const field of ["now", "session", "cached"] as const) {
		const total = figures[field] ?? 0
		if (total === 0) continue
		const split = splitTokens(total, parentChars, shares)
		if (split.length === 0) {
			addUnsplitFigure(unsplit, node, field, total)
			if (field === "session") addedUnsplitSession = true
			continue
		}
		for (const share of split) {
			const child = ensureChild(node, share.label)
			if (share.children === undefined || share.children.length === 0) {
				addShareFigure(child, field, share.tokens)
				continue
			}
			for (const grandchild of share.children) {
				addShareFigure(ensureChild(child, grandchild.label), field, grandchild.tokens)
			}
		}
	}

	if (addedUnsplitSession) {
		addUnsplitFigure(unsplit, node, "cost", inputSideCost(figures.session ?? 0, figures.cached ?? 0, figures.price))
	}
	for (const [target, targetFigures] of added) {
		target.cost += inputSideCost(targetFigures.session, targetFigures.cached, figures.price)
	}
}

function addInputFigures(
	groups: Map<UsageGroup, UsageViewNode>,
	category: unknown,
	name: unknown,
	parentChars: number,
	figures: NodeFigures,
	names: PrefixNames,
	unsplit: UnsplitFigures,
): void {
	let group: UsageGroup
	let childLabel: string | undefined
	let hasNamedGrandchild = false
	let shares: readonly NamedShare[] | undefined

	switch (category) {
		case "systemPrompt":
			group = "systemPrompt"
			shares = names.systemSections
			break
		case "toolDefinitions":
			group = "systemTools"
			shares = names.systemTools
			break
		case "mcpTools":
			group = "mcpTools"
			shares = names.mcpTools
			break
		case "rules":
			group = "rules"
			childLabel = rulesLabel(name)
			if (name === "projectGuidelines") shares = names.ruleFiles
			break
		case "skills":
			group = "skills"
			childLabel = skillsLabel(name)
			if (name === "catalogue") shares = names.skills
			break
		case "userPrompt":
		case "assistantText":
		case "assistantThinking":
		case "assistantToolCall":
		case "toolResult":
		case "guidance":
		case "compactionSummary":
		case "branchSummary":
		case "userBash":
			group = "messages"
			childLabel = MESSAGE_CATEGORY_LABELS[category]
			hasNamedGrandchild = category === "assistantToolCall" || category === "toolResult" || category === "guidance"
			break
		default:
			group = "unattributed"
			break
	}

	const parent = groups.get(group) as UsageViewNode
	const node = childLabel === undefined ? parent : ensureChild(parent, childLabel)
	if (shares !== undefined) {
		addNamedFigures(node, parentChars, shares, figures, unsplit)
		return
	}
	if (hasNamedGrandchild) {
		addFigures(ensureChild(node, namedLabel(name)), figures)
	} else {
		addFigures(node, figures)
	}
}

function addSessionEntry(
	groups: Map<UsageGroup, UsageViewNode>,
	entry: UsageBreakdownEntry,
	names: PrefixNames,
	unsplit: UnsplitFigures,
	price: ModelPrice | undefined,
): void {
	for (const rawRow of rowsValue(entry, "input")) {
		const row = asRecord(rawRow)
		if (!row) continue
		const input = numberValue(row.input)
		const cacheRead = numberValue(row.cacheRead)
		const cacheWrite = numberValue(row.cacheWrite)
		addInputFigures(
			groups,
			row.category,
			row.name,
			numberValue(row.chars),
			{ session: input + cacheRead + cacheWrite, cached: cacheRead, price },
			names,
			unsplit,
		)
	}
}

function addNowEntry(
	groups: Map<UsageGroup, UsageViewNode>,
	entry: UsageBreakdownEntry,
	names: PrefixNames,
	unsplit: UnsplitFigures,
): void {
	for (const rawRow of rowsValue(entry, "input")) {
		const row = asRecord(rawRow)
		if (!row) continue
		addInputFigures(groups, row.category, row.name, numberValue(row.chars), { now: inputSide(row) }, names, unsplit)
	}

	for (const rawRow of rowsValue(entry, "output")) {
		const row = asRecord(rawRow)
		if (!row) continue
		const tokens = numberValue(row.tokens)
		const messages = groups.get("messages") as UsageViewNode
		if (row.kind === "text" || row.kind === "thinking") {
			addFigures(ensureChild(messages, row.kind === "text" ? "Assistant text" : "Assistant thinking"), {
				now: tokens,
			})
		} else if (row.kind === "toolCall") {
			const toolCalls = ensureChild(messages, TOOL_CALLS_LABEL)
			addFigures(ensureChild(toolCalls, namedLabel(row.name)), { now: tokens })
		}
	}
}

function sumChildren(node: UsageViewNode): void {
	for (const child of node.children) sumChildren(child)
	if (node.children.length === 0) return
	node.now = node.children.reduce((sum, child) => sum + child.now, 0)
	node.session = node.children.reduce((sum, child) => sum + child.session, 0)
	node.cached = node.children.reduce((sum, child) => sum + child.cached, 0)
	node.cost = node.children.reduce((sum, child) => sum + child.cost, 0)
}

function bySessionThenLabel(a: UsageViewNode, b: UsageViewNode): number {
	if (a.label === OTHER_LABEL && b.label !== OTHER_LABEL) return 1
	if (b.label === OTHER_LABEL && a.label !== OTHER_LABEL) return -1
	return b.session - a.session || a.label.localeCompare(b.label)
}

function finalizeNode(node: UsageViewNode, messageChild = false): void {
	for (const child of node.children) {
		child.children.sort(bySessionThenLabel)
		finalizeNode(child)
	}
	if (!messageChild && node.children.length > 0) node.children.sort(bySessionThenLabel)
	sumChildren(node)
}

function countAssistantMessages(sessionEntries: readonly unknown[]): number {
	let count = 0
	for (const rawEntry of sessionEntries) {
		const entry = asRecord(rawEntry)
		if (entry?.type === "message" && recordedUsage(entry.message) !== undefined) count++
	}
	return count
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function walkUsage(
	entries: readonly unknown[],
	visit: (entry: UsageBreakdownEntry, names: PrefixNames) => void,
): number {
	let names = emptyPrefixNames()
	let visits = 0
	for (const element of entries) {
		names = applyContextAssembly(names, element)
		for (const entry of readUsageBreakdownEntries([element])) {
			visit(entry, applyDirectMcpTools(names, directMcpToolsOf(entry)))
			visits++
		}
	}
	return visits
}

function applyUnsplitFigures(unsplit: UnsplitFigures): void {
	for (const [node, figures] of unsplit) {
		const target = node.children.length === 0 ? node : ensureChild(node, OTHER_LABEL)
		addFigures(target, figures)
		target.cost += figures.cost
	}
}

export function buildUsageView(input: BuildUsageViewInput): UsageView {
	const groups = new Map<UsageGroup, UsageViewNode>(
		USAGE_GROUP_ORDER.map((group) => [group, emptyNode(USAGE_GROUP_LABELS[group])]),
	)
	const unsplit: UnsplitFigures = new Map()
	const session = {
		calls: 0,
		assistantMessages: countAssistantMessages(input.sessionEntries),
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
	}
	const outputTotals = { text: 0, thinking: 0, toolCall: 0 }
	const outputCosts = { text: 0, thinking: 0, toolCall: 0 }
	let outputCost = 0
	let unpricedCalls = 0
	const unpricedModels: string[] = []
	const seenUnpricedModels = new Set<string>()
	let cacheWritesAsInput = false
	const directMcpTools: string[] = []
	const seenDirectMcpTools = new Set<string>()
	const recordDirectMcpTools = (entry: UsageBreakdownEntry): void => {
		for (const tool of directMcpToolsOf(entry)) {
			const name = cleanName(tool.name)
			if (seenDirectMcpTools.has(name)) continue
			seenDirectMcpTools.add(name)
			directMcpTools.push(name)
		}
	}

	session.calls = walkUsage(input.sessionEntries, (entry, names) => {
		recordDirectMcpTools(entry)
		const modelId = pricedModelId(entry)
		const entryModel = modelId === undefined ? "unknown" : cleanName(modelId) || "unknown"
		const price = priceForEntry(input.prices, entry)
		addSessionEntry(groups, entry, names, unsplit, price)
		const usage = asRecord(entry.usage)
		session.input += numberValue(usage?.input)
		session.cacheRead += numberValue(usage?.cacheRead)
		session.cacheWrite += numberValue(usage?.cacheWrite)
		session.output += numberValue(usage?.output)
		if (price === undefined) {
			unpricedCalls++
			if (!seenUnpricedModels.has(entryModel)) {
				seenUnpricedModels.add(entryModel)
				unpricedModels.push(entryModel)
			}
		} else {
			outputCost += numberValue(usage?.output) * price.output
			if (numberValue(usage?.cacheWrite) > 0) cacheWritesAsInput = true
		}
		for (const rawRow of rowsValue(entry, "output")) {
			const row = asRecord(rawRow)
			if (row?.kind === "text" || row?.kind === "thinking" || row?.kind === "toolCall") {
				const tokens = numberValue(row.tokens)
				outputTotals[row.kind] += tokens
				if (price !== undefined) outputCosts[row.kind] += tokens * price.output
			}
		}
	})

	let last: { entry: UsageBreakdownEntry; names: PrefixNames } | undefined
	walkUsage(input.branchEntries, (entry, names) => {
		recordDirectMcpTools(entry)
		last = { entry, names }
	})
	if (last) addNowEntry(groups, last.entry, last.names, unsplit)
	applyUnsplitFigures(unsplit)
	for (const group of USAGE_GROUP_ORDER) sumChildren(groups.get(group) as UsageViewNode)

	const estimate = positiveNumber(input.contextUsage?.tokens)
	if (last) {
		const measured = USAGE_GROUP_ORDER.reduce((sum, group) => sum + (groups.get(group) as UsageViewNode).now, 0)
		if (estimate !== undefined && estimate > measured) {
			const messages = groups.get("messages") as UsageViewNode
			addFigures(ensureChild(messages, "Since the last model call"), { now: estimate - measured })
		}
	} else if (estimate !== undefined) {
		addFigures(groups.get("unattributed") as UsageViewNode, { now: estimate })
	}
	const reportedTokens = input.contextUsage?.tokens
	const measured =
		last === undefined
			? 0
			: numberValue(last.entry.usage.input) +
				numberValue(last.entry.usage.cacheRead) +
				numberValue(last.entry.usage.cacheWrite) +
				numberValue(last.entry.usage.output)
	const stale =
		last !== undefined &&
		(reportedTokens === null ||
			(typeof reportedTokens === "number" && Number.isFinite(reportedTokens) && reportedTokens < measured * 0.98))
	const contextUnknown = last === undefined && reportedTokens === null

	const rows: UsageViewRow[] = []
	for (const group of USAGE_GROUP_ORDER) {
		const node = groups.get(group) as UsageViewNode
		if (group === "messages") {
			node.children = node.children.filter((child) => child.now > 0 || child.session > 0)
			node.children.sort(
				(a, b) =>
					MESSAGE_CHILD_ORDER.indexOf(a.label as (typeof MESSAGE_CHILD_ORDER)[number]) -
					MESSAGE_CHILD_ORDER.indexOf(b.label as (typeof MESSAGE_CHILD_ORDER)[number]),
			)
		}
		finalizeNode(node, group === "messages")
		if (group !== "unattributed" || node.now > 0 || node.session > 0) rows.push({ group, ...node })
	}

	const used = rows.reduce((sum, row) => sum + row.now, 0)
	const contextWindow = positiveNumber(input.contextUsage?.contextWindow) ?? positiveNumber(input.modelContextWindow)
	const output = (Object.keys(OUTPUT_LABELS) as Array<keyof typeof OUTPUT_LABELS>)
		.filter((kind) => outputTotals[kind] > 0)
		.map((kind) => ({ label: OUTPUT_LABELS[kind], tokens: outputTotals[kind], cost: outputCosts[kind] }))
	const inputCost = rows.reduce((sum, row) => sum + row.cost, 0)

	const model = typeof input.model === "string" && input.model.length > 0 ? cleanName(input.model) : ""

	const view: UsageView = {
		hasData: session.calls > 0,
		model: model || undefined,
		contextWindow,
		used,
		free: contextUnknown || contextWindow === undefined ? undefined : Math.max(0, contextWindow - used),
		stale,
		contextUnknown,
		rows,
		session,
		directMcpTools,
		output,
		cost:
			input.prices === undefined
				? undefined
				: {
						input: inputCost,
						output: outputCost,
						total: inputCost + outputCost,
						unpricedCalls,
						unpricedModels,
						cacheWritesAsInput,
					},
		priceListRequested: input.priceListRequested ?? false,
		subagents: input.subagents,
		findings: [],
	}
	view.findings = findUsageIssues(view)
	return view
}
