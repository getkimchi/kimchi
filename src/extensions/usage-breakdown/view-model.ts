import type { ContextUsage } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import type { UsageBreakdownEntry } from "./attribution.js"
import { readUsageBreakdownEntries, recordedUsage } from "./attribution.js"

export type UsageGroup = "systemPrompt" | "systemTools" | "mcpTools" | "rules" | "skills" | "messages" | "unattributed"

export interface UsageViewNode {
	label: string
	/** Tokens in the context window now. */
	now: number
	/** Input-side tokens sent over the session. */
	session: number
	/** The part of `session` that was read from the provider cache. */
	cached: number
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
	/** Output tokens over the session, by kind. */
	output: Array<{ label: string; tokens: number }>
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
	"Tool calls",
	"Tool results",
	"Guidance",
	"Summaries",
	"Shell commands",
	"Since the last model call",
] as const

const MESSAGE_CATEGORY_LABELS: Record<string, (typeof MESSAGE_CHILD_ORDER)[number]> = {
	userPrompt: "User prompts",
	assistantText: "Assistant text",
	assistantThinking: "Assistant thinking",
	assistantToolCall: "Tool calls",
	toolResult: "Tool results",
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
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function rowsValue(entry: UsageBreakdownEntry, field: "input" | "output"): readonly unknown[] {
	const value = asRecord(entry)?.[field]
	return Array.isArray(value) ? value : []
}

function emptyNode(label: string): UsageViewNode {
	return { label, now: 0, session: 0, cached: 0, children: [] }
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

/** Names come from the session log; never print control sequences or line breaks from it. */
export function cleanName(value: string): string {
	return (
		stripTerminalSequences(value)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: remove controls from untrusted session names
			.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
	)
}

function namedLabel(name: unknown): string {
	if (typeof name !== "string") return "Other"
	const cleaned = cleanName(name)
	if (!cleaned) return "Other"
	return cleaned === "Other" ? '"Other"' : cleaned
}

function rulesLabel(name: unknown): string {
	if (name === "projectGuidelines") return "Project guidelines"
	if (name === "agents-rule") return "Agent rules"
	if (name === "behaviour") return "Behaviours"
	return namedLabel(name)
}

function skillsLabel(name: unknown): string {
	if (name === "catalogue") return "Skill list"
	if (name === "skill_autoload") return "Loaded skills"
	return namedLabel(name)
}

interface NodeFigures {
	now?: number
	session?: number
	cached?: number
}

function addFigures(node: UsageViewNode, figures: NodeFigures): void {
	node.now += figures.now ?? 0
	node.session += figures.session ?? 0
	node.cached += figures.cached ?? 0
}

function addInputFigures(
	groups: Map<UsageGroup, UsageViewNode>,
	category: unknown,
	name: unknown,
	figures: NodeFigures,
): void {
	let group: UsageGroup
	let childLabel: string | undefined
	let hasNamedGrandchild = false

	switch (category) {
		case "systemPrompt":
			group = "systemPrompt"
			break
		case "toolDefinitions":
			group = "systemTools"
			break
		case "mcpTools":
			group = "mcpTools"
			break
		case "rules":
			group = "rules"
			childLabel = rulesLabel(name)
			break
		case "skills":
			group = "skills"
			childLabel = skillsLabel(name)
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
	if (childLabel === undefined) {
		addFigures(parent, figures)
		return
	}
	const child = ensureChild(parent, childLabel)
	if (hasNamedGrandchild) {
		addFigures(ensureChild(child, namedLabel(name)), figures)
	} else {
		addFigures(child, figures)
	}
}

function addSessionEntry(groups: Map<UsageGroup, UsageViewNode>, entry: UsageBreakdownEntry): void {
	for (const rawRow of rowsValue(entry, "input")) {
		const row = asRecord(rawRow)
		if (!row) continue
		addInputFigures(groups, row.category, row.name, {
			session: inputSide(row),
			cached: numberValue(row.cacheRead),
		})
	}
}

function addNowEntry(groups: Map<UsageGroup, UsageViewNode>, entry: UsageBreakdownEntry): void {
	for (const rawRow of rowsValue(entry, "input")) {
		const row = asRecord(rawRow)
		if (!row) continue
		addInputFigures(groups, row.category, row.name, { now: inputSide(row) })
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
			const toolCalls = ensureChild(messages, "Tool calls")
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
}

function bySessionThenLabel(a: UsageViewNode, b: UsageViewNode): number {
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

export function buildUsageView(input: BuildUsageViewInput): UsageView {
	const all = readUsageBreakdownEntries(input.sessionEntries)
	const branch = readUsageBreakdownEntries(input.branchEntries)
	const groups = new Map<UsageGroup, UsageViewNode>(
		USAGE_GROUP_ORDER.map((group) => [group, emptyNode(USAGE_GROUP_LABELS[group])]),
	)
	const session = {
		calls: all.length,
		assistantMessages: countAssistantMessages(input.sessionEntries),
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
	}
	const outputTotals = { text: 0, thinking: 0, toolCall: 0 }

	for (const entry of all) {
		addSessionEntry(groups, entry)
		const usage = asRecord(entry.usage)
		session.input += numberValue(usage?.input)
		session.cacheRead += numberValue(usage?.cacheRead)
		session.cacheWrite += numberValue(usage?.cacheWrite)
		session.output += numberValue(usage?.output)
		for (const rawRow of rowsValue(entry, "output")) {
			const row = asRecord(rawRow)
			if (row?.kind === "text" || row?.kind === "thinking" || row?.kind === "toolCall") {
				outputTotals[row.kind] += numberValue(row.tokens)
			}
		}
	}

	const last = branch.at(-1)
	if (last) addNowEntry(groups, last)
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
			: numberValue(last.usage.input) +
				numberValue(last.usage.cacheRead) +
				numberValue(last.usage.cacheWrite) +
				numberValue(last.usage.output)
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
		.map((kind) => ({ label: OUTPUT_LABELS[kind], tokens: outputTotals[kind] }))

	const model = typeof input.model === "string" && input.model.length > 0 ? cleanName(input.model) : ""

	return {
		hasData: all.length > 0,
		model: model || undefined,
		contextWindow,
		used,
		free: contextUnknown || contextWindow === undefined ? undefined : Math.max(0, contextWindow - used),
		stale,
		contextUnknown,
		rows,
		session,
		output,
	}
}
