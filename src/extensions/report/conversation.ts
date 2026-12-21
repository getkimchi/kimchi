import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent"
import {
	containsGitUserName,
	containsUserName,
	homeDirectoryVariants,
	type PersonalIdentity,
	replacePersonalData,
} from "../../reporting/personal.js"
import type { ReportConversation } from "../../reporting/user-report.js"
import { redactObjectStringsMostPrivate } from "../pii-redaction/redactor.js"
import { scrubKeyMaterial, scrubPrivateKeys, scrubSecretAssignments } from "./secret-assignments.js"

const MAX_BYTES = 10 * 1024 * 1024
const MAX_STRING_CHARS = 200_000
const HALF_STRING_CHARS = 100_000
const HASH_RE = /^[0-9a-f]{7,64}$/
const TRACE_RE = /^[0-9a-f]{32}$/
const FINAL_BASE64_RE = /;base64,[A-Za-z0-9+/=]{16}/
const FINAL_IMAGE_DATA_URL_RE = /data:image\//i
const REDACTION_MARKER_RE = /\[REDACTED-[^\]\r\n]+\]/g
const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD\u{E0000}-\u{E007F}]/gu
const IMAGE_DATA_URL_RE = /data:image\/[^;,\s]+;base64,(?:[A-Za-z0-9+/=]|\r|\n|\\+[rn])*/gi
const OTHER_DATA_URL_RE = /data:(?!image\/)[^;,\s]*;base64,(?:[A-Za-z0-9+/=]|\r|\n|\\+[rn])*/gi

export const ALLOWED_CUSTOM_MESSAGE_CONTENT = [
	"prompt-summary",
	"todo-state",
	"todo-checkin",
	"todo-closure",
	"todo-staleness",
	"kimchi.todos",
	"nudge",
	"loop-guard-steer",
	"exploration-guard-steer",
	"plan-mode-stop-nudge",
	"plan-execute",
	"bash-timeout-guidance",
	"bash-background-exit",
	"bash-background-concurrency",
	"ide-adapter-edit-steer",
	"language_hint",
	"lsp_activation",
	"lsp_diagnostics",
] as const
const ALLOWED_CUSTOM_MESSAGE_CONTENT_SET: ReadonlySet<string> = new Set(ALLOWED_CUSTOM_MESSAGE_CONTENT)

export const DECLARED_CUSTOM_MESSAGE_TYPES = new Set([
	...ALLOWED_CUSTOM_MESSAGE_CONTENT,
	"memory-recall",
	"subagent-notification",
	"subagent-foreground-join-guard",
	"kimchi-claude-code-hook-context",
	"kimchi-native-hook-context",
	"kimchi-plugin-package-hook-context",
	"hook_stop_reason",
	"behaviour",
	"request-length-continuation",
	"mcp-oauth-status",
	"plannotator-feedback",
	"plan-review-blocked",
	"cloud_agent_started",
	"cloud_agent_steered",
	"remote_plan_failed",
	"remote_plan_result",
	"background-wake",
	"remote_run:state",
	"pr_autofix",
	"text",
	"config_changed",
	"subagents:record",
	"bash-background-completion",
	"bash-background-guard-resolution",
	"bash-tool-guard-steer",
	"kimchi-session-branch",
	"model-switch-feedback",
	"feedback-summary",
	"kimchi_ferment_v2_state",
	"kimchi_ferment_v2_context",
	"kimchi_ferment_v2_control",
	"review-result",
	"cross-session-message",
	"thinking-steps.mode",
	"bash-background-settle",
])

export const WITHHELD_TOOL_NAMES = new Set([
	"memory",
	"memory_search",
	"save_memory",
	"Agent",
	"subagent",
	"get_subagent_result",
	"resume_subagent",
	"steer_subagent",
	"list_agents",
	"message_agent",
	"read_session",
	"list_past_sessions",
	"watch_session",
])

type RecordValue = Record<string, unknown>

export type ConversationFailureReason =
	| "image"
	| "home"
	| "user"
	| "size"
	| "time"
	| "cancelled"
	| "redaction"
	| "other"

export class ConversationError extends Error {
	readonly reason: ConversationFailureReason

	constructor(reason: ConversationFailureReason) {
		super("The conversation could not be prepared safely")
		this.name = "ConversationError"
		this.reason = reason
	}
}

function base64Character(char: string | undefined): boolean {
	if (char === undefined || char.length === 0) return false
	const code = char.charCodeAt(0)
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 43 ||
		code === 47 ||
		code === 61
	)
}

function lineBreakLength(text: string, index: number): number {
	if (text[index] === "\r" || text[index] === "\n") return 1
	if (text[index] !== "\\") return 0
	let cursor = index
	while (text[cursor] === "\\") cursor++
	return text[cursor] === "r" || text[cursor] === "n" ? cursor - index + 1 : 0
}

function base64ImageEnd(text: string, start: number): number | undefined {
	let cursor = start
	let characters = 0
	while (cursor < text.length) {
		if (base64Character(text[cursor])) {
			characters++
			cursor++
			continue
		}
		const lineBreak = lineBreakLength(text, cursor)
		if (lineBreak === 0) break
		cursor += lineBreak
	}
	return characters >= 60 ? cursor : undefined
}

function removeBase64Images(text: string): string {
	const signatures = /iVBORw0KGgo|\/9j\/4|R0lGOD|UklGR/g
	let copied = 0
	let result = ""
	for (let match = signatures.exec(text); match; match = signatures.exec(text)) {
		const end = base64ImageEnd(text, match.index + match[0].length)
		if (end === undefined) continue
		result += `${text.slice(copied, match.index)}[image removed]`
		copied = end
		signatures.lastIndex = end
	}
	return copied === 0 ? text : result + text.slice(copied)
}

function imageDataUrlBoundary(char: string | undefined): boolean {
	return char === undefined || /\s/.test(char) || char === '"' || char === "'" || char === "`" || char === ")"
}

function removeNonBase64ImageDataUrls(text: string): string {
	const urls = /data:image\//gi
	let copied = 0
	let result = ""
	let closeSearchFrom = 0
	let nextSvgClose: number | undefined
	for (let match = urls.exec(text); match; match = urls.exec(text)) {
		let cursor = urls.lastIndex
		let svgStart = -1
		while (cursor < text.length) {
			if (text.startsWith("<svg", cursor)) {
				svgStart = cursor
				break
			}
			if (imageDataUrlBoundary(text[cursor])) break
			cursor++
		}
		let end = cursor
		if (svgStart >= 0) {
			if (nextSvgClose !== -1 && (nextSvgClose === undefined || nextSvgClose < svgStart)) {
				closeSearchFrom = Math.max(closeSearchFrom, svgStart + 4)
				nextSvgClose = text.indexOf("</svg>", closeSearchFrom)
				closeSearchFrom = nextSvgClose < 0 ? text.length : nextSvgClose + 6
			}
			if (nextSvgClose !== undefined && nextSvgClose >= svgStart) {
				end = nextSvgClose + 6
			} else {
				cursor = svgStart + 4
				while (cursor < text.length && !imageDataUrlBoundary(text[cursor])) cursor++
				end = cursor
			}
		}
		result += `${text.slice(copied, match.index)}[image removed]`
		copied = end
		urls.lastIndex = end
	}
	return copied === 0 ? text : result + text.slice(copied)
}

export interface CrashRecord {
	timestamp?: string
	version?: string
	kind?: string
	message?: string
	stack?: string
	sessionFile?: string
}

export interface ConversationInput {
	sessionId: string
	cwd: string
	entries: readonly SessionEntry[]
	crashes: readonly CrashRecord[]
}

export interface ConversationDeps {
	redact?: <T>(value: T) => Promise<T>
	homeDir: string
	userName: string
	hostName: string
	gitUserName?: string
	yieldToUi?: () => Promise<void>
	signal?: AbortSignal
}

interface BuiltEntry {
	value: RecordValue
	cleaned?: RecordValue
	sourceId?: string
	sourceIndex?: number
	firstKeptSourceId?: string
	fromSourceId?: string
	targetSourceId?: string
	crash?: boolean
}

interface BuildState {
	entries: BuiltEntry[]
	idMap: Map<string, string>
	callMap: Map<string, string>
	nextCall: number
	leftOut: number
	withheld: number
}

function object(value: unknown): RecordValue | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : undefined
}

function stringField(target: RecordValue, source: RecordValue, key: string): void {
	if (typeof source[key] === "string") target[key] = source[key]
}

function numberField(target: RecordValue, source: RecordValue, key: string): void {
	if (typeof source[key] === "number" && Number.isFinite(source[key])) target[key] = source[key]
}

function booleanField(target: RecordValue, source: RecordValue, key: string): void {
	if (typeof source[key] === "boolean") target[key] = source[key]
}

function numberedFields(source: unknown, fields: readonly string[]): RecordValue | undefined {
	const record = object(source)
	if (!record) return undefined
	const result: RecordValue = {}
	for (const key of fields) {
		const value = record[key]
		if (typeof value === "number" && Number.isFinite(value)) result[key] = value
	}
	return result
}

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "reasoning"] as const
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const
const CUMULATIVE_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"costDollars",
	"messages",
] as const

function validEntryTimestamp(value: unknown): value is string {
	return typeof value === "string" && !Number.isNaN(Date.parse(value))
}

function entryBase(type: string, source: RecordValue, id: string, parentId: string | null): RecordValue {
	const result: RecordValue = { type, id, parentId }
	if (validEntryTimestamp(source.timestamp)) result.timestamp = new Date(source.timestamp).toISOString()
	return result
}

function nextId(state: BuildState): string {
	return String(state.entries.length + 1).padStart(8, "0")
}

function callId(state: BuildState, original: string): string {
	const existing = state.callMap.get(original)
	if (existing !== undefined) return existing
	const created = `call-${state.nextCall++}`
	state.callMap.set(original, created)
	return created
}

function cleanPartType(value: unknown): string {
	return typeof value === "string" ? value.replace(/\W/g, "").slice(0, 40) || "unknown" : "unknown"
}

function buildContent(value: unknown, state: BuildState): string | RecordValue[] | undefined {
	if (typeof value === "string") return value
	if (!Array.isArray(value)) return undefined
	const content: RecordValue[] = []
	for (const item of value) {
		const part = object(item)
		if (!part || typeof part.type !== "string") {
			content.push({ type: "text", text: "[unknown removed]" })
			continue
		}
		switch (part.type) {
			case "text": {
				const built: RecordValue = { type: "text" }
				stringField(built, part, "text")
				content.push(built)
				break
			}
			case "thinking": {
				const built: RecordValue = { type: "thinking" }
				stringField(built, part, "thinking")
				content.push(built)
				break
			}
			case "toolCall": {
				const built: RecordValue = { type: "toolCall" }
				if (typeof part.id === "string") built.id = callId(state, part.id)
				stringField(built, part, "name")
				if (object(part.arguments)) {
					built.arguments = part.name === "memory" || part.name === "message_agent" ? {} : part.arguments
				}
				content.push(built)
				break
			}
			case "image":
				content.push({ type: "text", text: "[image removed]" })
				break
			default:
				content.push({ type: "text", text: `[${cleanPartType(part.type)} removed]` })
		}
	}
	return content
}

function buildUsage(value: unknown): RecordValue | undefined {
	const usage = numberedFields(value, USAGE_FIELDS)
	if (!usage) return undefined
	const source = object(value)
	if (source) {
		const cost = numberedFields(source.cost, COST_FIELDS)
		if (cost) usage.cost = cost
	}
	return usage
}

function toolNames(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	return value.flatMap((tool) => {
		if (typeof tool === "string") return [tool]
		const name = object(tool)?.name
		return typeof name === "string" ? [name] : []
	})
}

function textLength(value: unknown): number {
	if (typeof value === "string") return value.length
	if (!Array.isArray(value)) return 0
	let length = 0
	for (const item of value) {
		const text = object(item)?.text
		if (typeof text === "string") length += text.length
	}
	return length
}

function buildMessageEntry(
	source: RecordValue,
	base: RecordValue,
	state: BuildState,
): { value: RecordValue; leftOut?: boolean } {
	const message = object(source.message)
	if (!message || typeof message.role !== "string") return { value: base, leftOut: true }
	const role = message.role
	if (role === "system") {
		base.type = "custom"
		base.customType = "kimchi_report_system"
		base.data = {
			chars: textLength(message.content),
			toolsAdded: toolNames(message.toolsAdded),
			toolsRemoved: toolNames(message.toolsRemoved),
		}
		return { value: base }
	}
	if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "bashExecution") {
		return { value: base, leftOut: true }
	}
	const built: RecordValue = { role }
	const content = buildContent(message.content, state)
	if (content !== undefined) built.content = content
	numberField(built, message, "timestamp")
	switch (role) {
		case "assistant": {
			for (const key of [
				"api",
				"provider",
				"model",
				"responseModel",
				"stopReason",
				"rawStopReason",
				"errorMessage",
				"thinkingLevel",
			])
				stringField(built, message, key)
			const usage = buildUsage(message.usage)
			if (usage) built.usage = usage
			numberField(built, message, "durationMs")
			break
		}
		case "toolResult": {
			if (typeof message.toolCallId === "string") built.toolCallId = callId(state, message.toolCallId)
			stringField(built, message, "toolName")
			if (typeof message.toolName === "string" && WITHHELD_TOOL_NAMES.has(message.toolName)) {
				built.content = [{ type: "text", text: `[result of ${message.toolName} not included]` }]
				state.withheld++
			}
			booleanField(built, message, "isError")
			numberField(built, message, "durationMs")
			break
		}
		case "bashExecution": {
			stringField(built, message, "command")
			stringField(built, message, "output")
			numberField(built, message, "exitCode")
			booleanField(built, message, "cancelled")
			booleanField(built, message, "truncated")
			booleanField(built, message, "excludeFromContext")
			break
		}
	}
	base.message = built
	return { value: base }
}

const CUSTOM_FIELDS: Readonly<Record<string, readonly string[]>> = {
	request_diagnostics: [
		"requestStartedAt",
		"requestCompletedAt",
		"durationMs",
		"status",
		"traceId",
		"isRetry",
		"error",
	],
	cache_summary: ["turnIndex", "cumulative"],
	permission_mode: ["mode", "source", "reason"],
	kimchi_build: ["version", "channel", "commit"],
	kimchi_error_classification: ["rawMessage", "reason", "retryable", "isInfrastructure", "exitCode", "httpStatusCode"],
	kimchi_routed_model_resolution: ["requestedId", "provider", "modelId", "routedProvider"],
	kimchi_model_window_snapshot: ["provider", "modelId", "contextWindow", "maxTokens"],
	model_guard_compaction: ["outcome", "text"],
	context_assembly: ["reason", "promptHash", "prefixHash", "tools"],
	turn_duration: ["durationMs"],
	"subagents:record": ["type", "status", "startedAt", "completedAt"],
}

function buildCustomData(customType: string, value: unknown): RecordValue | undefined {
	const source = object(value)
	if (!source) return {}
	if (customType === "trace_ids") {
		const data: RecordValue = {}
		if (Array.isArray(source.traceIds)) data.traceIds = source.traceIds.filter((id) => typeof id === "string")
		return data
	}
	const fields = CUSTOM_FIELDS[customType]
	if (!fields) return undefined
	const data: RecordValue = {}
	for (const key of fields) {
		if (key === "cumulative") {
			const cumulative = numberedFields(source.cumulative, CUMULATIVE_FIELDS)
			if (cumulative) data.cumulative = cumulative
		} else if (key === "tools") {
			if (Array.isArray(source.tools)) data.tools = toolNames(source.tools)
		} else {
			stringField(data, source, key)
			numberField(data, source, key)
			booleanField(data, source, key)
		}
	}
	return data
}

function buildEntry(sourceEntry: SessionEntry, state: BuildState, sourceIndex: number): BuiltEntry | undefined {
	const source = object(sourceEntry)
	if (!source || typeof source.type !== "string") {
		state.leftOut++
		return undefined
	}
	const id = nextId(state)
	const parentId = state.entries.length === 0 ? null : (state.entries[state.entries.length - 1]?.value.id as string)
	const base = entryBase(source.type, source, id, parentId)
	let value: RecordValue | undefined
	let firstKeptSourceId: string | undefined
	let fromSourceId: string | undefined
	let targetSourceId: string | undefined
	switch (source.type) {
		case "message": {
			const built = buildMessageEntry(source, base, state)
			if (built.leftOut) state.leftOut++
			else value = built.value
			break
		}
		case "compaction": {
			stringField(base, source, "summary")
			if (typeof source.firstKeptEntryId === "string") {
				firstKeptSourceId = source.firstKeptEntryId
				base.firstKeptEntryId = state.idMap.get(firstKeptSourceId) ?? id
			}
			numberField(base, source, "tokensBefore")
			booleanField(base, source, "fromHook")
			value = base
			break
		}
		case "branch_summary": {
			stringField(base, source, "summary")
			if (typeof source.fromId === "string") {
				fromSourceId = source.fromId
				base.fromId = state.idMap.get(fromSourceId) ?? "root"
			}
			booleanField(base, source, "fromHook")
			value = base
			break
		}
		case "context_edit": {
			if (typeof source.targetId !== "string") {
				state.leftOut++
				break
			}
			targetSourceId = source.targetId
			base.targetId = state.idMap.get(targetSourceId) ?? source.targetId
			if (source.replacement === null) base.replacement = null
			else {
				const replacement = object(source.replacement)
				if (replacement) {
					const content = buildContent(replacement.content, state)
					if (content !== undefined) base.replacement = { content }
				}
			}
			value = base
			break
		}
		case "model_change":
			stringField(base, source, "provider")
			stringField(base, source, "modelId")
			value = base
			break
		case "thinking_level_change":
			stringField(base, source, "thinkingLevel")
			value = base
			break
		case "session_info":
			stringField(base, source, "name")
			value = base
			break
		case "custom_message": {
			const originalType = source.customType
			const allowedContent = typeof originalType === "string" && ALLOWED_CUSTOM_MESSAGE_CONTENT_SET.has(originalType)
			const declaredType =
				typeof originalType === "string" &&
				/^[a-z][a-z0-9_.:-]{0,49}$/.test(originalType) &&
				DECLARED_CUSTOM_MESSAGE_TYPES.has(originalType)
			base.customType = declaredType ? originalType : "other"
			if (allowedContent) {
				const content = buildContent(source.content, state)
				if (content !== undefined) base.content = content
			} else {
				const content = typeof source.content === "string" ? source.content : (JSON.stringify(source.content) ?? "")
				base.content = `[not included, ${content.length} characters]`
				state.withheld++
			}
			booleanField(base, source, "display")
			value = base
			break
		}
		case "custom": {
			if (typeof source.customType !== "string") {
				state.leftOut++
				break
			}
			let data: RecordValue | undefined
			if (source.customType === "kimchi_report_system" || source.customType === "kimchi_report_crashes")
				data = undefined
			else data = buildCustomData(source.customType, source.data)
			if (!data) {
				state.leftOut++
				break
			}
			base.customType = source.customType
			base.data = data
			value = base
			break
		}
		default:
			state.leftOut++
	}
	if (!value) return undefined
	const built: BuiltEntry = { value, sourceIndex }
	if (typeof source.id === "string") {
		built.sourceId = source.id
		state.idMap.set(source.id, id)
	}
	built.firstKeptSourceId = firstKeptSourceId
	built.fromSourceId = fromSourceId
	built.targetSourceId = targetSourceId
	state.entries.push(built)
	return built
}

function truncateString(value: string): string {
	if (value.length <= MAX_STRING_CHARS) return value
	let firstEnd = HALF_STRING_CHARS
	let lastStart = value.length - HALF_STRING_CHARS
	for (let count = 0; count < 500 && firstEnd > 0 && !/\s/.test(value[firstEnd - 1] ?? ""); count++) firstEnd--
	for (let count = 0; count < 500 && lastStart < value.length && !/\s/.test(value[lastStart] ?? ""); count++) {
		lastStart++
	}
	if (/\s/.test(value[lastStart] ?? "")) lastStart++
	if (/[\uD800-\uDBFF]/.test(value[firstEnd - 1] ?? "")) firstEnd--
	if (/[\uDC00-\uDFFF]/.test(value[lastStart] ?? "")) lastStart++
	const removed = lastStart - firstEnd
	return `${value.slice(0, firstEnd)}\n[${removed} characters removed]\n${value.slice(lastStart)}`
}

function personalReplacement(value: string, deps: PersonalIdentity): string {
	return truncateString(replacePersonalData(value, deps))
}

function transformStrings(value: unknown, transform: (text: string) => string, depth = 0): unknown {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	if (typeof value === "string") return transform(value)
	if (Array.isArray(value)) return value.map((item) => transformStrings(item, transform, depth + 1))
	if (value !== null && typeof value === "object" && !ArrayBuffer.isView(value)) {
		const result: RecordValue = {}
		for (const [key, item] of Object.entries(value as RecordValue)) {
			if (typeof item !== "function" && item !== undefined) result[key] = transformStrings(item, transform, depth + 1)
		}
		return result
	}
	return value
}

function prepareStrings(value: unknown): unknown {
	const visit = (item: unknown, depth: number): unknown => {
		if (depth > 100) throw new Error("The conversation is nested too deeply")
		if (typeof item === "string") {
			const cleaned = removeNonBase64ImageDataUrls(
				item.replace(INVISIBLE_RE, "").replace(IMAGE_DATA_URL_RE, "[image removed]"),
			).replace(OTHER_DATA_URL_RE, "[data removed]")
			return truncateString(scrubKeyMaterial(scrubPrivateKeys(removeBase64Images(cleaned))))
		}
		if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1))
		const source = object(item)
		if (!source) return item
		if (
			source.type === "image" ||
			(typeof source.data === "string" &&
				[source.mimeType, source.media_type].some((mime) => typeof mime === "string" && mime.startsWith("image/")))
		) {
			return "[image removed]"
		}
		const result: RecordValue = {}
		for (const [key, child] of Object.entries(source)) {
			if (typeof child !== "function" && child !== undefined) result[key] = visit(child, depth + 1)
		}
		return result
	}
	return visit(value, 0)
}

function assertBuildable(value: unknown, ancestors = new WeakSet<object>(), depth = 0): void {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return
	if (ancestors.has(value)) throw new Error("The conversation contains a circular value")
	ancestors.add(value)
	if (Array.isArray(value)) for (const item of value) assertBuildable(item, ancestors, depth + 1)
	else for (const item of Object.values(value as RecordValue)) assertBuildable(item, ancestors, depth + 1)
	ancestors.delete(value)
}

function restoreStructure(built: BuiltEntry): void {
	const original = built.value
	const current = built.cleaned
	if (!current) return
	current.type = original.type
	current.id = original.id
	current.parentId = original.parentId
	if (original.timestamp !== undefined) current.timestamp = original.timestamp
	if ((original.type === "custom" || original.type === "custom_message") && typeof original.customType === "string") {
		current.customType = original.customType
	}
	if (original.firstKeptEntryId !== undefined) current.firstKeptEntryId = original.firstKeptEntryId
	if (original.targetId !== undefined) current.targetId = original.targetId
	if (original.fromId !== undefined) current.fromId = original.fromId
	const originalMessage = object(original.message)
	const currentMessage = object(current.message)
	if (originalMessage && currentMessage) {
		currentMessage.role = originalMessage.role
		if (originalMessage.toolCallId !== undefined) currentMessage.toolCallId = originalMessage.toolCallId
		const originalParts = Array.isArray(originalMessage.content) ? originalMessage.content : []
		const currentParts = Array.isArray(currentMessage.content) ? currentMessage.content : []
		for (let index = 0; index < Math.min(originalParts.length, currentParts.length); index++) {
			const originalPart = object(originalParts[index])
			const currentPart = object(currentParts[index])
			if (originalPart?.type === "toolCall" && currentPart && originalPart.id !== undefined)
				currentPart.id = originalPart.id
		}
	}
	const originalData = object(original.data)
	const currentData = object(current.data)
	if (originalData && currentData) {
		for (const key of ["promptHash", "prefixHash", "commit"]) {
			const hash = originalData[key]
			if (typeof hash === "string" && HASH_RE.test(hash)) currentData[key] = hash
		}
		if (typeof originalData.traceId === "string") {
			if (TRACE_RE.test(originalData.traceId)) currentData.traceId = originalData.traceId
			else currentData.traceId = undefined
		}
		if (Array.isArray(originalData.traceIds)) {
			currentData.traceIds = originalData.traceIds.filter(
				(id): id is string => typeof id === "string" && TRACE_RE.test(id),
			)
		}
	}
}

async function redactArgumentKeys(
	value: unknown,
	redact: <T>(input: T) => Promise<T>,
	deps: PersonalIdentity,
	cache = new Map<string, Promise<string>>(),
	depth = 0,
): Promise<unknown> {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	if (Array.isArray(value)) {
		const result: unknown[] = []
		for (const item of value) result.push(await redactArgumentKeys(item, redact, deps, cache, depth + 1))
		return result
	}
	const source = object(value)
	if (!source) return value
	const result: RecordValue = {}
	const used = new Set<string>()
	for (const [originalKey, item] of Object.entries(source)) {
		let pending = cache.get(originalKey)
		if (!pending) {
			pending = Promise.resolve()
				.then(() => redact(prepareStrings(originalKey) as string))
				.then((key) => personalReplacement(scrubSecretAssignments(key), deps))
			cache.set(originalKey, pending)
		}
		let key = await pending
		const base = key
		for (let suffix = 2; used.has(key); suffix++) key = `${base} (${suffix})`
		used.add(key)
		if (typeof item !== "function" && item !== undefined)
			result[key] = await redactArgumentKeys(item, redact, deps, cache, depth + 1)
	}
	return result
}

async function cleanArgumentKeys(
	entry: RecordValue,
	redact: <T>(input: T) => Promise<T>,
	deps: PersonalIdentity,
): Promise<void> {
	const cache = new Map<string, Promise<string>>()
	const visit = async (value: unknown, depth: number): Promise<void> => {
		if (depth > 100) throw new Error("The conversation is nested too deeply")
		if (Array.isArray(value)) {
			for (const item of value) await visit(item, depth + 1)
			return
		}
		const source = object(value)
		if (!source) return
		for (const [key, child] of Object.entries(source)) {
			if (key === "arguments" && source.type === "toolCall" && object(child)) {
				source.arguments = await redactArgumentKeys(child, redact, deps, cache, depth + 1)
			} else {
				await visit(child, depth + 1)
			}
		}
	}
	await visit(entry, 0)
}

function removeInvalidTraceValues(value: unknown, depth = 0): unknown {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	if (Array.isArray(value)) return value.map((item) => removeInvalidTraceValues(item, depth + 1))
	const source = object(value)
	if (!source) return value
	const result: RecordValue = {}
	for (const [key, child] of Object.entries(source)) {
		const normalizedKey = key.toLowerCase()
		if (normalizedKey === "traceid")
			result[key] = typeof child === "string" && TRACE_RE.test(child) ? child : "[removed]"
		else if (normalizedKey === "traceids" && Array.isArray(child)) {
			result[key] = child.map((id) => (typeof id === "string" && TRACE_RE.test(id) ? id : "[removed]"))
		} else result[key] = removeInvalidTraceValues(child, depth + 1)
	}
	return result
}

function cleanMessageTraceValues(entry: RecordValue, depth = 0): void {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	for (const [key, child] of Object.entries(entry)) {
		if (key === "content" || key === "arguments") entry[key] = removeInvalidTraceValues(child, depth + 1)
		else {
			const nested = object(child)
			if (nested) cleanMessageTraceValues(nested, depth + 1)
			else if (Array.isArray(child)) {
				for (const item of child) {
					const itemObject = object(item)
					if (itemObject) cleanMessageTraceValues(itemObject, depth + 1)
				}
			}
		}
	}
}

async function cleanEntry(
	built: BuiltEntry,
	redact: <T>(input: T) => Promise<T>,
	deps: PersonalIdentity,
): Promise<RecordValue> {
	const prepared = prepareStrings(built.value) as RecordValue
	cleanMessageTraceValues(prepared)
	assertBuildable(prepared)
	built.cleaned = prepared
	let cleaned = await redact(prepared)
	built.cleaned = cleaned
	restoreStructure(built)
	cleaned = transformStrings(cleaned, scrubSecretAssignments) as RecordValue
	built.cleaned = cleaned
	restoreStructure(built)
	await cleanArgumentKeys(cleaned, redact, deps)
	cleaned = transformStrings(cleaned, (text) => personalReplacement(text, deps)) as RecordValue
	built.cleaned = cleaned
	restoreStructure(built)
	return cleaned
}

function serializeEntries(header: RecordValue, entries: readonly BuiltEntry[], cut?: number): string {
	const lines = [JSON.stringify(header)]
	if (cut !== undefined && cut > 0) {
		lines.push(
			JSON.stringify({
				type: "custom",
				id: "00000001",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "kimchi_report_cut",
				data: { entriesRemoved: cut },
			}),
		)
	}
	for (const entry of entries) lines.push(JSON.stringify(entry.cleaned ?? entry.value))
	return `${lines.join("\n")}\n`
}

function mappedReference(
	entries: readonly BuiltEntry[],
	idMap: ReadonlyMap<string, string>,
	sourceId: string,
	sourceIndexes: ReadonlyMap<string, number>,
	fallback: string,
	nextOnly: boolean,
): string {
	const direct = idMap.get(sourceId)
	if (direct !== undefined) return direct
	if (nextOnly) {
		const targetIndex = sourceIndexes.get(sourceId)
		if (targetIndex !== undefined) {
			const candidates = entries
				.filter(
					(entry) =>
						entry.sourceId !== undefined &&
						entry.sourceIndex !== undefined &&
						entry.sourceIndex > targetIndex &&
						idMap.has(entry.sourceId),
				)
				.sort((left, right) => (left.sourceIndex ?? 0) - (right.sourceIndex ?? 0))
			const next = candidates[0]?.sourceId
			if (next !== undefined) return idMap.get(next) ?? fallback
		}
	}
	return nextOnly ? fallback : "root"
}

function finalizeEntries(
	entries: readonly BuiltEntry[],
	sourceIndexes: ReadonlyMap<string, number>,
	withCut = false,
): { entries: BuiltEntry[]; unresolvableContexts: number } {
	const idMap = new Map<string, string>()
	for (const entry of entries) {
		if (entry.sourceId !== undefined) idMap.set(entry.sourceId, entry.value.id as string)
	}
	const unresolvable = entries.filter(
		(entry) => entry.targetSourceId !== undefined && !idMap.has(entry.targetSourceId),
	).length
	const kept = entries.filter((entry) => entry.targetSourceId === undefined || idMap.has(entry.targetSourceId))
	const finalIds = new Map<string, string>()
	for (let index = 0; index < kept.length; index++) {
		const entry = kept[index]
		if (!entry) continue
		const id = String(index + (withCut ? 2 : 1)).padStart(8, "0")
		entry.value.id = id
		entry.value.parentId =
			index === 0 ? (withCut ? "00000001" : null) : String(index + (withCut ? 1 : 0)).padStart(8, "0")
		if (entry.sourceId !== undefined) finalIds.set(entry.sourceId, id)
	}
	for (const entry of kept) {
		const value = entry.cleaned ?? entry.value
		value.id = entry.value.id
		value.parentId = entry.value.parentId
		if (entry.firstKeptSourceId !== undefined) {
			value.firstKeptEntryId = mappedReference(
				kept,
				finalIds,
				entry.firstKeptSourceId,
				sourceIndexes,
				entry.value.id as string,
				true,
			)
		}
		if (entry.fromSourceId !== undefined) {
			value.fromId = mappedReference(kept, finalIds, entry.fromSourceId, sourceIndexes, "root", false)
		}
		if (entry.targetSourceId !== undefined) value.targetId = finalIds.get(entry.targetSourceId)
	}
	return { entries: kept, unresolvableContexts: unresolvable }
}

export function readSessionCrashes(agentDir: string, sessionFile: string | undefined): CrashRecord[] {
	if (sessionFile === undefined) return []
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "crashes.json"), "utf8"))
		if (!Array.isArray(parsed)) return []
		return parsed.filter((record): record is CrashRecord => object(record)?.sessionFile === sessionFile)
	} catch {
		return []
	}
}

function personalIdentity(deps: ConversationDeps): PersonalIdentity {
	return {
		homeDir: deps.homeDir,
		userName: deps.userName,
		hostName: deps.hostName,
		gitUserName: deps.gitUserName,
	}
}

function reportRedactor(deps: ConversationDeps): <T>(value: T) => Promise<T> {
	const dependencyRedact = deps.redact ?? redactObjectStringsMostPrivate
	return async <T>(value: T): Promise<T> => {
		try {
			return await dependencyRedact(value)
		} catch {
			throw new ConversationError("redaction")
		}
	}
}

function conversationCheckpoint(deps: ConversationDeps): () => Promise<void> {
	const yieldToUi = deps.yieldToUi ?? (() => new Promise<void>((resolve) => setImmediate(resolve)))
	let lastYield = Date.now()
	return async () => {
		if (deps.signal?.aborted) throw new ConversationError("cancelled")
		if (Date.now() - lastYield >= 50) {
			await yieldToUi()
			lastYield = Date.now()
			if (deps.signal?.aborted) throw new ConversationError("cancelled")
		}
	}
}

function assertCleanReportText(text: string, names: PersonalIdentity): void {
	const jsonHomes = homeDirectoryVariants(names.homeDir).map((home) => JSON.stringify(home).slice(1, -1))
	const homeLeaked = jsonHomes.some((home) => home.length > 0 && text.toLowerCase().includes(home.toLowerCase()))
	if (homeLeaked) throw new ConversationError("home")
	if (containsUserName(text, names.userName) || containsGitUserName(text, names.gitUserName)) {
		throw new ConversationError("user")
	}
	if (FINAL_BASE64_RE.test(text) || FINAL_IMAGE_DATA_URL_RE.test(text) || removeBase64Images(text) !== text) {
		throw new ConversationError("image")
	}
}

async function buildConversationUnchecked(
	input: ConversationInput,
	deps: ConversationDeps,
): Promise<ReportConversation> {
	const redact = reportRedactor(deps)
	const names = personalIdentity(deps)
	const checkpoint = conversationCheckpoint(deps)
	const entriesSnapshot = [...input.entries]
	const crashesSnapshot = input.crashes.map((crash) => ({ ...crash }))
	const sourceIndexes = new Map<string, number>()
	for (const [index, entry] of entriesSnapshot.entries()) {
		const id = object(entry)?.id
		if (typeof id === "string") sourceIndexes.set(id, index)
	}
	const state: BuildState = { entries: [], idMap: new Map(), callMap: new Map(), nextCall: 1, leftOut: 0, withheld: 0 }
	let header = prepareStrings({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: input.sessionId,
		timestamp: new Date().toISOString(),
		cwd: input.cwd,
	}) as RecordValue
	assertBuildable(header)
	header = await redact(header)
	header.type = "session"
	header.version = CURRENT_SESSION_VERSION
	header.id = input.sessionId
	header = transformStrings(header, scrubSecretAssignments) as RecordValue
	header.type = "session"
	header.version = CURRENT_SESSION_VERSION
	header.id = input.sessionId
	header = transformStrings(header, (text) => personalReplacement(text, names)) as RecordValue
	header.type = "session"
	header.version = CURRENT_SESSION_VERSION
	header.id = input.sessionId
	let crashEntry: BuiltEntry | undefined
	if (crashesSnapshot.length > 0) {
		const id = nextId(state)
		const crashes = crashesSnapshot.map((source) => {
			const crash: RecordValue = {}
			for (const key of ["timestamp", "version", "kind", "message", "stack"] as const) stringField(crash, source, key)
			return crash
		})
		crashEntry = {
			value: {
				type: "custom",
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "kimchi_report_crashes",
				data: { crashes },
			},
			crash: true,
		}
		state.entries.push(crashEntry)
		await cleanEntry(crashEntry, redact, names)
	}
	const headerBytes = Buffer.byteLength(JSON.stringify(header), "utf8") + 1
	const crashBytes = crashEntry ? Buffer.byteLength(JSON.stringify(crashEntry.cleaned), "utf8") + 1 : 0
	let usedBytes = headerBytes + crashBytes
	const cleanedNewest: BuiltEntry[] = []
	let dropping = false
	let tooOld = 0
	for (let index = entriesSnapshot.length - 1; index >= 0; index--) {
		await checkpoint()
		const built = buildEntry(entriesSnapshot[index] as SessionEntry, state, index)
		if (!built) continue
		if (dropping) {
			tooOld++
			continue
		}
		await cleanEntry(built, redact, names)
		const entryBytes = Buffer.byteLength(JSON.stringify(built.cleaned), "utf8") + 1
		const cutBytes =
			Buffer.byteLength(
				JSON.stringify({
					type: "custom",
					id: "00000001",
					parentId: null,
					timestamp: new Date().toISOString(),
					customType: "kimchi_report_cut",
					data: { entriesRemoved: tooOld + 1 },
				}),
				"utf8",
			) + 1
		if (usedBytes + entryBytes + cutBytes > MAX_BYTES) {
			dropping = true
			tooOld++
			continue
		}
		cleanedNewest.push(built)
		usedBytes += entryBytes
		await checkpoint()
	}
	const chronological = [...cleanedNewest].reverse()
	if (crashEntry) chronological.push(crashEntry)
	const finalized = finalizeEntries(chronological, sourceIndexes, tooOld > 0)
	if (tooOld > 0) tooOld += finalized.unresolvableContexts
	else state.leftOut += finalized.unresolvableContexts
	const text = serializeEntries(header, finalized.entries, tooOld)
	if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new ConversationError("size")
	assertCleanReportText(text, names)
	const finalEntries = finalized.entries
	return Object.freeze({
		text,
		bytes: Buffer.byteLength(text, "utf8"),
		entries: finalEntries.length,
		leftOut: state.leftOut,
		tooOld,
		redactions: text.match(REDACTION_MARKER_RE)?.length ?? 0,
		withheld: state.withheld,
	})
}

async function withConversationDeadline<T>(work: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new ConversationError("time")), 60_000)
		timer.unref()
	})
	try {
		return await Promise.race([work, deadline])
	} catch (error) {
		// Internal and dependency errors can quote report text. Never
		// propagate such an error into the running session or its logs.
		throw error instanceof ConversationError ? error : new ConversationError("other")
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

export async function buildConversation(input: ConversationInput, deps: ConversationDeps): Promise<ReportConversation> {
	return withConversationDeadline(buildConversationUnchecked(input, deps))
}

async function cleanReportTextUnchecked(lines: readonly string[], deps: ConversationDeps): Promise<string[]> {
	const redact = reportRedactor(deps)
	const names = personalIdentity(deps)
	const checkpoint = conversationCheckpoint(deps)
	const chunks: string[] = []
	let chunk: string[] = []
	let chunkBytes = 0
	for (const line of lines) {
		const separatorBytes = chunk.length === 0 ? 0 : 1
		const lineBytes = Buffer.byteLength(line, "utf8")
		if (chunk.length > 0 && chunkBytes + separatorBytes + lineBytes > 64 * 1024) {
			chunks.push(chunk.join("\n"))
			chunk = []
			chunkBytes = 0
		}
		chunk.push(line)
		chunkBytes += chunk.length === 1 ? lineBytes : lineBytes + 1
	}
	if (chunk.length > 0) chunks.push(chunk.join("\n"))
	await checkpoint()
	let cleaned = prepareStrings(chunks) as string[]
	cleaned = await redact(cleaned)
	await checkpoint()
	cleaned = transformStrings(cleaned, scrubSecretAssignments) as string[]
	cleaned = transformStrings(cleaned, (text) => personalReplacement(text, names)) as string[]
	await checkpoint()
	const text = cleaned.join("\n")
	assertCleanReportText(text, names)
	return text.split("\n")
}

/**
 * Clean free text with the same steps a conversation string gets, and run the same final checks.
 * Throws a ConversationError with the same reasons as buildConversation.
 */
export async function cleanReportText(lines: readonly string[], deps: ConversationDeps): Promise<string[]> {
	return withConversationDeadline(cleanReportTextUnchecked(lines, deps))
}
