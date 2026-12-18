import { type ErrorFacts, parseErrorFacts } from "./error-facts.js"
import { scrubText } from "./scrub.js"
import { isReason, isSite, type ReportClass, type SiteId, sanitizeValues } from "./sites.js"

export type RunMode = "tui" | "print" | "json" | "rpc" | "acp"
export type Channel = "release" | "canary" | "dev" | "unknown"

export interface ProcessFacts {
	version: string
	channel: Channel
	os: string
	arch: string
	runMode: RunMode
	clientName?: string
}

export interface ProblemRecord {
	v: 1
	at: string
	site: SiteId
	reason: string
	class: ReportClass
	sessionId?: string
	traceId?: string
	values: Record<string, string | number | boolean>
	error?: ErrorFacts
	repeatCount?: number
	facts?: ProcessFacts
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRACE_ID = /^[0-9a-f]{32}$/i
const CLIENT_NAME = /^[A-Za-z0-9][\w .@/-]{0,63}$/
const VERSION = /^[\w.+-]{1,64}$/
const SYSTEM_NAME = /^[a-z0-9_]{1,20}$/
const CHANNELS = new Set<Channel>(["release", "canary", "dev", "unknown"])
const RUN_MODES = new Set<RunMode>(["tui", "print", "json", "rpc", "acp"])

export function recordMessage(r: ProblemRecord): string {
	return `${r.site}: ${r.reason}`
}

export function cleanSessionId(x: unknown): string | undefined {
	return typeof x === "string" && UUID.test(x) ? x : undefined
}

export function cleanTraceId(x: unknown): string | undefined {
	return typeof x === "string" && TRACE_ID.test(x) && !/^0{32}$/i.test(x) ? x.toLowerCase() : undefined
}

export function cleanClientName(x: unknown): string | undefined {
	return typeof x === "string" && CLIENT_NAME.test(x) && scrubText(x) === x ? x : undefined
}

function isObject(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null && !Array.isArray(x)
}

function parseFacts(x: unknown): ProcessFacts | undefined {
	if (!isObject(x) || typeof x.version !== "string" || !VERSION.test(x.version)) return undefined
	if (typeof x.channel !== "string" || !CHANNELS.has(x.channel as Channel)) return undefined
	if (typeof x.os !== "string" || !SYSTEM_NAME.test(x.os)) return undefined
	if (typeof x.arch !== "string" || !SYSTEM_NAME.test(x.arch)) return undefined
	if (typeof x.runMode !== "string" || !RUN_MODES.has(x.runMode as RunMode)) return undefined
	const clientName = x.clientName === undefined ? undefined : cleanClientName(x.clientName)
	if (x.clientName !== undefined && clientName === undefined) return undefined
	return {
		version: x.version,
		channel: x.channel as Channel,
		os: x.os,
		arch: x.arch,
		runMode: x.runMode as RunMode,
		...(clientName !== undefined ? { clientName } : {}),
	}
}

export function parseRecord(x: unknown): ProblemRecord | undefined {
	try {
		if (!isObject(x) || x.v !== 1 || !isSite(x.site) || !isReason(x.site, x.reason)) return undefined
		if (x.class !== "issue" && x.class !== "handled") return undefined
		if (typeof x.at !== "string" || !Number.isFinite(Date.parse(x.at)) || new Date(x.at).toISOString() !== x.at)
			return undefined
		const sessionId = cleanSessionId(x.sessionId)
		const traceId = cleanTraceId(x.traceId)
		const error = parseErrorFacts(x.error)
		const facts = parseFacts(x.facts)
		const record: ProblemRecord = {
			v: 1,
			at: x.at,
			site: x.site,
			reason: x.reason,
			class: x.class,
			...(sessionId !== undefined ? { sessionId } : {}),
			...(traceId !== undefined ? { traceId } : {}),
			values: sanitizeValues(x.site, x.values).values,
			...(error !== undefined ? { error } : {}),
			...(typeof x.repeatCount === "number" && Number.isSafeInteger(x.repeatCount) && x.repeatCount >= 0
				? { repeatCount: x.repeatCount }
				: {}),
			...(facts !== undefined ? { facts } : {}),
		}
		return record
	} catch {
		return undefined
	}
}
