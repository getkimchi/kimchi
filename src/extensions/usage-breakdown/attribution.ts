import { sectionSizes } from "../context-assembly.js"
import { parseMarker } from "../tool-output-store.js"

export const USAGE_BREAKDOWN_ENTRY_TYPE = "usage_breakdown"
export const USAGE_BREAKDOWN_SCHEMA_VERSION = 1
/** Same constant upstream compaction uses for an image block. */
export const IMAGE_CHARS_ESTIMATE = 4800

export type UsageCategory =
	| "systemPrompt"
	| "rules"
	| "skills"
	| "toolDefinitions"
	| "mcpTools"
	| "userPrompt"
	| "toolResult"
	| "assistantText"
	| "assistantThinking"
	| "assistantToolCall"
	| "guidance"
	| "compactionSummary"
	| "branchSummary"
	| "userBash"
	| "unattributed"

/** One measured part of a request, in the order it appears in the request. */
export interface MeasuredItem {
	category: UsageCategory
	name?: string
	chars: number
}

export interface UsageBreakdownRow {
	category: UsageCategory
	name?: string
	chars: number
	/** Tokens read from the provider cache. Omitted when 0. */
	cacheRead?: number
	/** Tokens written to the provider cache. Omitted when 0. */
	cacheWrite?: number
	/** Uncached input tokens. Omitted when 0. */
	input?: number
}

export interface UsageBreakdownOutputRow {
	kind: "text" | "thinking" | "toolCall"
	/** Tool name, for kind "toolCall". */
	name?: string
	chars: number
	tokens: number
}

export interface UsageBreakdownUsage {
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
	/** Present only when the provider reported it. */
	reasoning?: number
}

export interface DirectMcpTool {
	/** The tool's name as the model sees it. */
	name: string
	/** The MCP server that owns it, when it is known. */
	server?: string
}

export interface UsageBreakdownEntry {
	schemaVersion: number
	model: string
	/** The model that served the call, when the provider reported one that differs from model. */
	responseModel?: string
	provider: string
	responseId?: string
	/** The assistant message's timestamp (request start, ms). */
	timestamp: number
	stopReason: string
	usage: UsageBreakdownUsage
	/** False when the request was not measured; all input is then one "unattributed" row. */
	measured: boolean
	/** Measured characters per reported input token, 3 decimals. null when measured is false or there are no input tokens. */
	charsPerToken: number | null
	input: UsageBreakdownRow[]
	output: UsageBreakdownOutputRow[]
	/** Tool definitions counted under mcpTools although their name does not mark them as MCP tools. Absent when there is none. */
	directMcpTools?: DirectMcpTool[]
}

export interface UsageBreakdownTotals {
	calls: number
	usage: UsageBreakdownUsage
	input: UsageBreakdownRow[]
	output: UsageBreakdownOutputRow[]
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
		? Math.floor(value)
		: 0
}

/** The usage of an assistant message as stored in an entry, or undefined when the message gets no entry. */
export function recordedUsage(message: unknown): UsageBreakdownUsage | undefined {
	const record = asRecord(message)
	if (record?.role !== "assistant" || record.stopReason === "error") return undefined
	const reported = asRecord(record.usage)
	if (typeof reported?.input !== "number") return undefined

	const input = tokenCount(reported.input)
	const output = tokenCount(reported.output)
	const cacheRead = tokenCount(reported.cacheRead)
	const cacheWrite = tokenCount(reported.cacheWrite)
	if (input + output + cacheRead + cacheWrite === 0) return undefined

	const reasoning = reported.reasoning
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning >= 0 && reasoning <= output
			? { reasoning: Math.floor(reasoning) }
			: {}),
	}
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : ""
}

function jsonChars(value: unknown): number {
	try {
		return JSON.stringify(value)?.length ?? 0
	} catch {
		return 0
	}
}

export function contentChars(content: unknown): number {
	if (typeof content === "string") return parseMarker(content)?.length ?? content.length
	if (!Array.isArray(content)) return 0
	let chars = 0
	for (const rawBlock of content) {
		const block = asRecord(rawBlock)
		if (!block) continue
		if (block.type === "text") chars += contentChars(block.text)
		else if (block.type === "image") chars += IMAGE_CHARS_ESTIMATE
	}
	return chars
}

export function measureMessages(messages: readonly unknown[]): MeasuredItem[] {
	const items: MeasuredItem[] = []
	const push = (item: MeasuredItem): void => {
		if (item.chars > 0) items.push(item)
	}

	for (const rawMessage of messages) {
		const message = asRecord(rawMessage)
		if (!message) continue
		switch (message.role) {
			case "system":
				break
			case "user":
				push({ category: "userPrompt", chars: contentChars(message.content) })
				break
			case "assistant": {
				const content = Array.isArray(message.content) ? message.content : []
				for (const rawBlock of content) {
					const block = asRecord(rawBlock)
					if (!block) continue
					if (block.type === "text") {
						push({ category: "assistantText", chars: stringValue(block.text).length })
					} else if (block.type === "thinking") {
						push({ category: "assistantThinking", chars: stringValue(block.thinking).length })
					} else if (block.type === "toolCall") {
						const name = stringValue(block.name)
						push({
							category: "assistantToolCall",
							name,
							chars: name.length + jsonChars(block.arguments ?? {}),
						})
					}
				}
				break
			}
			case "toolResult": {
				const toolName = stringValue(message.toolName)
				push({
					category: "toolResult",
					name: toolName.length > 0 ? toolName : "unknown",
					chars: contentChars(message.content),
				})
				break
			}
			case "custom": {
				const customType = stringValue(message.customType)
				const category: UsageCategory =
					customType === "skill_autoload"
						? "skills"
						: customType === "agents-rule" || customType === "behaviour"
							? "rules"
							: "guidance"
				push({ category, name: customType, chars: contentChars(message.content) })
				break
			}
			case "bashExecution":
				if (message.excludeFromContext !== true) {
					push({
						category: "userBash",
						chars: stringValue(message.command).length + stringValue(message.output).length,
					})
				}
				break
			case "compactionSummary":
				push({ category: "compactionSummary", chars: stringValue(message.summary).length })
				break
			case "branchSummary":
				push({ category: "branchSummary", chars: stringValue(message.summary).length })
				break
			default:
				push({ category: "unattributed", chars: jsonChars(message) })
		}
	}
	return items
}

/** Mirrors isMcpToolName in src/extensions/tool-rendering.ts without importing the renderer. */
export function isMcpTool(name: string): boolean {
	return name === "mcp" || /^mcp[_:-]/i.test(name) || /[_:-]mcp[_:-]/i.test(name)
}

export function measurePrefix(
	systemText: string,
	tools: ReadonlyArray<{ name: string; description: string; schema: unknown }>,
	directMcpTools: ReadonlySet<string> = new Set(),
): MeasuredItem[] {
	const items: MeasuredItem[] = []
	for (const section of sectionSizes(systemText)) {
		if (section.name === "## Project Guidelines") {
			items.push({ category: "rules", name: "projectGuidelines", chars: section.chars })
		} else if (section.name === "## Skills") {
			items.push({ category: "skills", name: "catalogue", chars: section.chars })
		} else {
			items.push({ category: "systemPrompt", chars: section.chars })
		}
	}
	for (const tool of tools) {
		items.push({
			category: isMcpTool(tool.name) || directMcpTools.has(tool.name) ? "mcpTools" : "toolDefinitions",
			chars: tool.name.length + tool.description.length + (tool.schema === undefined ? 0 : jsonChars(tool.schema)),
		})
	}
	return items
}

function inputRow(
	item: MeasuredItem,
	start: number,
	end: number,
	cacheRead: number,
	cacheWrite: number,
	total: number,
): UsageBreakdownRow {
	const overlap = (rangeStart: number, rangeEnd: number): number =>
		Math.max(0, Math.min(end, rangeEnd) - Math.max(start, rangeStart))
	const read = overlap(0, cacheRead)
	const write = overlap(cacheRead, cacheRead + cacheWrite)
	const input = overlap(cacheRead + cacheWrite, total)
	return {
		category: item.category,
		...(item.name === undefined ? {} : { name: item.name }),
		chars: item.chars,
		...(read === 0 ? {} : { cacheRead: read }),
		...(write === 0 ? {} : { cacheWrite: write }),
		...(input === 0 ? {} : { input }),
	}
}

function mergeInputRows(rows: readonly UsageBreakdownRow[]): UsageBreakdownRow[] {
	const merged: UsageBreakdownRow[] = []
	const positions = new Map<string, number>()
	for (const row of rows) {
		const key = JSON.stringify([row.category, row.name ?? null])
		const position = positions.get(key)
		if (position === undefined) {
			positions.set(key, merged.length)
			merged.push({ ...row })
			continue
		}
		const target = merged[position]
		const cacheRead = (target.cacheRead ?? 0) + (row.cacheRead ?? 0)
		const cacheWrite = (target.cacheWrite ?? 0) + (row.cacheWrite ?? 0)
		const input = (target.input ?? 0) + (row.input ?? 0)
		merged[position] = {
			category: target.category,
			...(target.name === undefined ? {} : { name: target.name }),
			chars: target.chars + row.chars,
			...(cacheRead === 0 ? {} : { cacheRead }),
			...(cacheWrite === 0 ? {} : { cacheWrite }),
			...(input === 0 ? {} : { input }),
		}
	}
	return merged
}

export function attributeInput(items: readonly MeasuredItem[], usage: UsageBreakdownUsage): UsageBreakdownRow[] {
	const total = usage.input + usage.cacheRead + usage.cacheWrite
	if (total === 0) return []
	const chars = items.reduce((sum, item) => sum + item.chars, 0)
	if (chars === 0) {
		return [inputRow({ category: "unattributed", chars: 0 }, 0, total, usage.cacheRead, usage.cacheWrite, total)]
	}

	const rows: UsageBreakdownRow[] = []
	let cumulativeChars = 0
	let start = 0
	for (const item of items) {
		cumulativeChars += item.chars
		const end = Math.round((total * cumulativeChars) / chars)
		rows.push(inputRow(item, start, end, usage.cacheRead, usage.cacheWrite, total))
		start = end
	}
	return mergeInputRows(rows)
}

interface OutputItem {
	kind: UsageBreakdownOutputRow["kind"]
	name?: string
	chars: number
}

function outputItems(content: readonly unknown[]): OutputItem[] {
	const items: OutputItem[] = []
	for (const rawBlock of content) {
		const block = asRecord(rawBlock)
		if (!block) continue
		if (block.type === "text") {
			items.push({ kind: "text", chars: stringValue(block.text).length })
		} else if (block.type === "thinking") {
			items.push({ kind: "thinking", chars: stringValue(block.thinking).length })
		} else if (block.type === "toolCall") {
			const name = stringValue(block.name)
			items.push({
				kind: "toolCall",
				name,
				chars: name.length + jsonChars(block.arguments ?? {}),
			})
		}
	}
	return items
}

function shareTokens(items: readonly OutputItem[], total: number): number[] {
	const chars = items.reduce((sum, item) => sum + item.chars, 0)
	if (chars === 0) return items.map(() => 0)
	let cumulativeChars = 0
	let start = 0
	return items.map((item) => {
		cumulativeChars += item.chars
		const end = Math.round((total * cumulativeChars) / chars)
		const tokens = end - start
		start = end
		return tokens
	})
}

function mergeOutputRows(rows: readonly UsageBreakdownOutputRow[]): UsageBreakdownOutputRow[] {
	const merged: UsageBreakdownOutputRow[] = []
	const positions = new Map<string, number>()
	for (const row of rows) {
		if (row.tokens === 0 && row.chars === 0) continue
		const key = JSON.stringify([row.kind, row.name ?? null])
		const position = positions.get(key)
		if (position === undefined) {
			positions.set(key, merged.length)
			merged.push({ ...row })
		} else {
			merged[position].chars += row.chars
			merged[position].tokens += row.tokens
		}
	}
	return merged
}

export function attributeOutput(content: readonly unknown[], usage: UsageBreakdownUsage): UsageBreakdownOutputRow[] {
	if (usage.output === 0) return []
	const items = outputItems(content)
	const reasoningReported =
		typeof usage.reasoning === "number" && usage.reasoning >= 0 && usage.reasoning <= usage.output
	const rows: UsageBreakdownOutputRow[] = []

	if (!reasoningReported) {
		if (items.reduce((sum, item) => sum + item.chars, 0) === 0) {
			return [{ kind: "text", chars: 0, tokens: usage.output }]
		}
		const tokens = shareTokens(items, usage.output)
		for (const [index, item] of items.entries()) rows.push({ ...item, tokens: tokens[index] })
		return mergeOutputRows(rows)
	}

	const thinkingItems = items.filter((item) => item.kind === "thinking")
	const otherItems = items.filter((item) => item.kind !== "thinking")
	const thinkingTokens = shareTokens(thinkingItems, usage.reasoning ?? 0)
	const otherTokens = shareTokens(otherItems, usage.output - (usage.reasoning ?? 0))
	let thinkingIndex = 0
	let otherIndex = 0
	for (const item of items) {
		const tokens = item.kind === "thinking" ? thinkingTokens[thinkingIndex++] : otherTokens[otherIndex++]
		rows.push({ ...item, tokens })
	}
	if (thinkingItems.reduce((sum, item) => sum + item.chars, 0) === 0 && (usage.reasoning ?? 0) > 0) {
		rows.push({ kind: "thinking", chars: 0, tokens: usage.reasoning ?? 0 })
	}
	const remainder = usage.output - (usage.reasoning ?? 0)
	if (otherItems.reduce((sum, item) => sum + item.chars, 0) === 0 && remainder > 0) {
		rows.push({ kind: "text", chars: 0, tokens: remainder })
	}
	return mergeOutputRows(rows)
}

export function buildEntry(args: {
	message: {
		model?: unknown
		provider?: unknown
		responseId?: unknown
		responseModel?: unknown
		timestamp?: unknown
		stopReason?: unknown
		content?: unknown
	}
	usage: UsageBreakdownUsage
	/** Prefix items followed by message items, or undefined when the request was not measured. */
	items: readonly MeasuredItem[] | undefined
	directMcpTools?: readonly DirectMcpTool[]
}): UsageBreakdownEntry {
	const { message, usage, items, directMcpTools } = args
	const measured = items !== undefined && items.length > 0
	const total = usage.input + usage.cacheRead + usage.cacheWrite
	const chars = items?.reduce((sum, item) => sum + item.chars, 0) ?? 0
	const model = typeof message.model === "string" ? message.model : "unknown"
	return {
		schemaVersion: USAGE_BREAKDOWN_SCHEMA_VERSION,
		model,
		...(typeof message.responseModel === "string" && message.responseModel.length > 0 && message.responseModel !== model
			? { responseModel: message.responseModel }
			: {}),
		provider: typeof message.provider === "string" ? message.provider : "unknown",
		...(typeof message.responseId === "string" ? { responseId: message.responseId } : {}),
		timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
		stopReason: typeof message.stopReason === "string" ? message.stopReason : "unknown",
		usage,
		measured,
		charsPerToken: !measured || total === 0 ? null : Math.round((chars / total) * 1000) / 1000,
		input: attributeInput(items ?? [], usage),
		output: attributeOutput(Array.isArray(message.content) ? message.content : [], usage),
		...(measured && directMcpTools !== undefined && directMcpTools.length > 0
			? {
					directMcpTools: directMcpTools.map((tool) => ({
						name: tool.name,
						...(typeof tool.server === "string" && tool.server.length > 0 ? { server: tool.server } : {}),
					})),
				}
			: {}),
	}
}

export const MAX_DIRECT_MCP_TOOLS = 500

export function directMcpToolsOf(entry: { directMcpTools?: unknown }): DirectMcpTool[] {
	if (!Array.isArray(entry.directMcpTools)) return []
	const tools: DirectMcpTool[] = []
	for (const value of entry.directMcpTools) {
		const tool = asRecord(value)
		if (typeof tool?.name !== "string" || tool.name.length === 0 || tool.name.length > 200) continue
		tools.push({
			name: tool.name,
			...(typeof tool.server === "string" && tool.server.length > 0 && tool.server.length <= 200
				? { server: tool.server }
				: {}),
		})
		if (tools.length >= MAX_DIRECT_MCP_TOOLS) break
	}
	return tools
}

export function readUsageBreakdownEntries(sessionEntries: readonly unknown[]): UsageBreakdownEntry[] {
	const entries: UsageBreakdownEntry[] = []
	for (const rawEntry of sessionEntries) {
		const entry = asRecord(rawEntry)
		if (entry?.type !== "custom" || entry.customType !== USAGE_BREAKDOWN_ENTRY_TYPE) continue
		const data = asRecord(entry.data)
		if (data?.schemaVersion !== USAGE_BREAKDOWN_SCHEMA_VERSION) continue
		if (asRecord(data.usage) === undefined || !Array.isArray(data.input) || !Array.isArray(data.output)) continue
		entries.push(data as unknown as UsageBreakdownEntry)
	}
	return entries
}

function totalFigure(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function inputRowForTotal(value: unknown): UsageBreakdownRow | undefined {
	const row = asRecord(value)
	if (row === undefined) return undefined
	return {
		category: row.category as UsageCategory,
		...(typeof row.name === "string" ? { name: row.name } : {}),
		chars: totalFigure(row.chars),
		...(row.cacheRead === undefined ? {} : { cacheRead: totalFigure(row.cacheRead) }),
		...(row.cacheWrite === undefined ? {} : { cacheWrite: totalFigure(row.cacheWrite) }),
		...(row.input === undefined ? {} : { input: totalFigure(row.input) }),
	}
}

function outputRowForTotal(value: unknown): UsageBreakdownOutputRow | undefined {
	const row = asRecord(value)
	if (row === undefined) return undefined
	return {
		kind: row.kind as UsageBreakdownOutputRow["kind"],
		...(typeof row.name === "string" ? { name: row.name } : {}),
		chars: totalFigure(row.chars),
		tokens: totalFigure(row.tokens),
	}
}

export function sumUsageBreakdown(entries: readonly UsageBreakdownEntry[]): UsageBreakdownTotals {
	const usage: UsageBreakdownUsage = {
		input: entries.reduce((sum, entry) => sum + totalFigure(entry.usage.input), 0),
		output: entries.reduce((sum, entry) => sum + totalFigure(entry.usage.output), 0),
		cacheRead: entries.reduce((sum, entry) => sum + totalFigure(entry.usage.cacheRead), 0),
		cacheWrite: entries.reduce((sum, entry) => sum + totalFigure(entry.usage.cacheWrite), 0),
	}
	if (entries.some((entry) => typeof entry.usage.reasoning === "number")) {
		usage.reasoning = entries.reduce((sum, entry) => sum + totalFigure(entry.usage.reasoning), 0)
	}
	return {
		calls: entries.length,
		usage,
		input: mergeInputRows(
			entries.flatMap((entry) =>
				entry.input.flatMap((value) => {
					const row = inputRowForTotal(value)
					return row === undefined ? [] : [row]
				}),
			),
		),
		output: mergeOutputRows(
			entries.flatMap((entry) =>
				entry.output.flatMap((value) => {
					const row = outputRowForTotal(value)
					return row === undefined ? [] : [row]
				}),
			),
		),
	}
}
