import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent"
import type { ReportConversation } from "../../reporting/user-report.js"
import { redactObjectStringsMostPrivate } from "../pii-redaction/redactor.js"
import { scrubPrivateKeys, scrubSecretAssignments } from "./secret-assignments.js"

const MAX_BYTES = 10 * 1024 * 1024
const MAX_STRING_CHARS = 200_000
const HALF_STRING_CHARS = 100_000
const HASH_RE = /^[0-9a-f]{7,64}$/
const TRACE_RE = /^[0-9a-f]{32}$/
const ARGUMENT_KEY_RE = /^[A-Za-z_$][\w$.-]{0,23}$/
const DATA_URL_RE = /data:[^;,\s]+;base64,[A-Za-z0-9+/=]{200,}/g
const FINAL_BASE64_RE = /;base64,[A-Za-z0-9+/=]{200,}/
const REDACTION_MARKER_RE = /\[REDACTED-[^\]\r\n]+\]/g
const GENERIC_NAMES = new Set([
	"admin",
	"administrator",
	"root",
	"ubuntu",
	"runner",
	"vscode",
	"developer",
	"user",
	"node",
	"localhost",
	"macbook",
])

type RecordValue = Record<string, unknown>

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

function numberedFields(source: unknown): RecordValue | undefined {
	const record = object(source)
	if (!record) return undefined
	const result: RecordValue = {}
	for (const [key, value] of Object.entries(record)) {
		if (typeof value === "number" && Number.isFinite(value)) result[key] = value
	}
	return result
}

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
				if (object(part.arguments)) built.arguments = part.arguments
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
	const usage = numberedFields(value)
	if (!usage) return undefined
	const source = object(value)
	if (source) {
		const cost = numberedFields(source.cost)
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
			const cumulative = numberedFields(source.cumulative)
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
			if (typeof source.targetId !== "string" || !state.idMap.has(source.targetId)) {
				state.leftOut++
				break
			}
			targetSourceId = source.targetId
			base.targetId = state.idMap.get(targetSourceId)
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
			if (source.customType === "memory-recall") {
				state.leftOut++
				break
			}
			stringField(base, source, "customType")
			const content = buildContent(source.content, state)
			if (content !== undefined) base.content = content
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

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function truncateString(value: string): string {
	if (value.length <= MAX_STRING_CHARS) return value
	let firstEnd = HALF_STRING_CHARS
	let lastStart = value.length - HALF_STRING_CHARS
	if (/[\uD800-\uDBFF]/.test(value[firstEnd - 1] ?? "")) firstEnd--
	if (/[\uDC00-\uDFFF]/.test(value[lastStart] ?? "")) lastStart++
	const removed = lastStart - firstEnd
	return `${value.slice(0, firstEnd)}\n[${removed} characters removed]\n${value.slice(lastStart)}`
}

function safeHomeDirectory(homeDir: string): boolean {
	return homeDir !== "" && homeDir !== "/" && !/^[A-Za-z]:[\\/]?$/.test(homeDir)
}

function personalReplacement(
	value: string,
	deps: Required<Pick<ConversationDeps, "homeDir" | "userName" | "hostName">>,
): string {
	let result = value
	if (safeHomeDirectory(deps.homeDir)) result = result.split(deps.homeDir).join("~")
	result = result.replace(/(\/Users\/|\/home\/)([^\s/\\"'`<>|:*?,;()[\]{}]+)/g, "$1<user>")
	result = result.replace(/([A-Za-z]:[\\/]+Users[\\/]+)([^\s/\\"'`<>|:*?,;()[\]{}]+)/g, "$1<user>")
	const replaceName = (text: string, name: string, replacement: string): string => {
		if (name.length < 5 || GENERIC_NAMES.has(name.toLowerCase())) return text
		return text.replace(new RegExp(escapeRegExp(name), "gi"), replacement)
	}
	result = replaceName(result, deps.userName, "<user>")
	const hosts = new Set<string>()
	if (deps.hostName.length > 0) {
		hosts.add(deps.hostName)
		hosts.add(deps.hostName.split(".")[0] ?? deps.hostName)
	}
	for (const host of hosts) result = replaceName(result, host, "<host>")
	return truncateString(result)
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

function removeDataUrls(value: unknown): unknown {
	return transformStrings(value, (text) => text.replace(DATA_URL_RE, "[data removed]"))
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
	if (original.type === "custom" && typeof original.customType === "string") current.customType = original.customType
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
	deps: Required<Pick<ConversationDeps, "homeDir" | "userName" | "hostName">>,
	depth = 0,
): Promise<unknown> {
	if (depth > 100) throw new Error("The conversation is nested too deeply")
	if (Array.isArray(value)) {
		const result: unknown[] = []
		for (const item of value) result.push(await redactArgumentKeys(item, redact, deps, depth + 1))
		return result
	}
	const source = object(value)
	if (!source) return value
	const result: RecordValue = {}
	const used = new Set<string>()
	for (const [originalKey, item] of Object.entries(source)) {
		let key = originalKey
		if (!ARGUMENT_KEY_RE.test(key)) {
			key = personalReplacement(scrubSecretAssignments(await redact(scrubPrivateKeys(key))), deps)
			const base = key
			for (let suffix = 2; used.has(key); suffix++) key = `${base} (${suffix})`
		}
		used.add(key)
		if (typeof item !== "function" && item !== undefined)
			result[key] = await redactArgumentKeys(item, redact, deps, depth + 1)
	}
	return result
}

async function cleanArgumentKeys(
	entry: RecordValue,
	redact: <T>(input: T) => Promise<T>,
	deps: Required<Pick<ConversationDeps, "homeDir" | "userName" | "hostName">>,
): Promise<void> {
	const message = object(entry.message)
	if (!message || !Array.isArray(message.content)) return
	for (const item of message.content) {
		const part = object(item)
		if (part?.type === "toolCall" && object(part.arguments)) {
			part.arguments = await redactArgumentKeys(part.arguments, redact, deps)
		}
	}
}

async function cleanEntry(
	built: BuiltEntry,
	redact: <T>(input: T) => Promise<T>,
	deps: Required<Pick<ConversationDeps, "homeDir" | "userName" | "hostName">>,
): Promise<RecordValue> {
	const prepared = removeDataUrls(transformStrings(built.value, scrubPrivateKeys)) as RecordValue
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

async function buildConversationUnchecked(
	input: ConversationInput,
	deps: ConversationDeps,
): Promise<ReportConversation> {
	const redact = deps.redact ?? redactObjectStringsMostPrivate
	const yieldToUi = deps.yieldToUi ?? (() => new Promise<void>((resolve) => setImmediate(resolve)))
	const names = { homeDir: deps.homeDir, userName: deps.userName, hostName: deps.hostName }
	const entriesSnapshot = [...input.entries]
	const crashesSnapshot = input.crashes.map((crash) => ({ ...crash }))
	const sourceIndexes = new Map<string, number>()
	for (const [index, entry] of entriesSnapshot.entries()) {
		const id = object(entry)?.id
		if (typeof id === "string") sourceIndexes.set(id, index)
	}
	const state: BuildState = { entries: [], idMap: new Map(), callMap: new Map(), nextCall: 1, leftOut: 0 }
	let lastYield = Date.now()
	const checkpoint = async (): Promise<void> => {
		if (deps.signal?.aborted) throw new Error("Conversation preparation was cancelled")
		if (Date.now() - lastYield >= 50) {
			await yieldToUi()
			lastYield = Date.now()
			if (deps.signal?.aborted) throw new Error("Conversation preparation was cancelled")
		}
	}
	for (const [index, entry] of entriesSnapshot.entries()) {
		await checkpoint()
		buildEntry(entry, state, index)
		await checkpoint()
	}
	if (crashesSnapshot.length > 0) {
		const id = nextId(state)
		const parentId = state.entries.length === 0 ? null : (state.entries[state.entries.length - 1]?.value.id as string)
		const crashes = crashesSnapshot.map((source) => {
			const crash: RecordValue = {}
			for (const key of ["timestamp", "version", "kind", "message", "stack"] as const) stringField(crash, source, key)
			return crash
		})
		state.entries.push({
			value: {
				type: "custom",
				id,
				parentId,
				customType: "kimchi_report_crashes",
				data: { crashes },
			},
			crash: true,
		})
	}
	const cleaned: BuiltEntry[] = []
	for (const entry of state.entries) {
		await checkpoint()
		await cleanEntry(entry, redact, names)
		cleaned.push(entry)
		await checkpoint()
	}
	let finalized = finalizeEntries(cleaned, sourceIndexes)
	state.leftOut += finalized.unresolvableContexts
	let header = removeDataUrls(
		transformStrings(
			{
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: input.sessionId,
				timestamp: new Date().toISOString(),
				cwd: input.cwd,
			},
			scrubPrivateKeys,
		),
	) as RecordValue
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
	let text = serializeEntries(header, finalized.entries)
	let tooOld = 0
	if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
		const crash = finalized.entries.filter((entry) => entry.crash)
		const droppable = finalized.entries.filter((entry) => !entry.crash)
		const lineSizes = new Map<BuiltEntry, number>()
		let estimatedBytes = Buffer.byteLength(JSON.stringify(header), "utf8") + 1
		for (const entry of finalized.entries) {
			const size = Buffer.byteLength(JSON.stringify(entry.cleaned ?? entry.value), "utf8") + 1
			lineSizes.set(entry, size)
			estimatedBytes += size
			await checkpoint()
		}
		let removeCount = 0
		let cutSize = 0
		while (estimatedBytes > MAX_BYTES && removeCount < droppable.length) {
			const dropped = droppable[removeCount]
			if (dropped) estimatedBytes -= lineSizes.get(dropped) ?? 0
			removeCount++
			const nextCutSize =
				Buffer.byteLength(
					JSON.stringify({
						type: "custom",
						id: "00000001",
						parentId: null,
						customType: "kimchi_report_cut",
						data: { entriesRemoved: removeCount },
					}),
					"utf8",
				) + 1
			estimatedBytes += nextCutSize - cutSize
			cutSize = nextCutSize
			await checkpoint()
		}
		for (let attempt = 0; attempt < 5; attempt++) {
			finalized = finalizeEntries([...droppable.slice(removeCount), ...crash], sourceIndexes, true)
			tooOld = removeCount + finalized.unresolvableContexts
			text = serializeEntries(header, finalized.entries, tooOld)
			if (Buffer.byteLength(text, "utf8") <= MAX_BYTES || removeCount >= droppable.length) break
			removeCount++
			await checkpoint()
		}
		if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("The conversation exceeds the size limit")
	}
	const jsonHome = JSON.stringify(names.homeDir).slice(1, -1)
	const homeLeaked =
		safeHomeDirectory(names.homeDir) &&
		(text.includes(names.homeDir) || (jsonHome.length > 0 && text.includes(jsonHome)))
	if (homeLeaked || FINAL_BASE64_RE.test(text)) {
		throw new Error("The conversation failed its final privacy check")
	}
	const finalEntries = finalized.entries
	return Object.freeze({
		text,
		bytes: Buffer.byteLength(text, "utf8"),
		entries: finalEntries.length,
		leftOut: state.leftOut,
		tooOld,
		redactions: text.match(REDACTION_MARKER_RE)?.length ?? 0,
	})
}

export async function buildConversation(input: ConversationInput, deps: ConversationDeps): Promise<ReportConversation> {
	try {
		return await buildConversationUnchecked(input, deps)
	} catch {
		// Internal and dependency errors can quote conversation values. Never
		// propagate such an error into the running session or its logs.
		throw new Error("The conversation could not be prepared safely")
	}
}
