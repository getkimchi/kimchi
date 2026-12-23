import { type ErrorFacts, parseErrorFacts } from "./error-facts.js"
import { cleanReportLogLines, cleanUnmatchedLogLineCount, type ReportLogLine } from "./log-texts.js"
import { scrubText } from "./scrub.js"
import { cleanSessionFacts, cleanTrail, type SessionFacts, type TrailStep } from "./session-trail.js"
import { isReason, isSite, type ReportClass, type SiteId, sanitizeValues } from "./sites.js"

export type RunMode = "tui" | "print" | "json" | "rpc" | "acp" | "command"
export type Channel = "release" | "canary" | "dev" | "unknown"

export interface SystemFacts {
	/** Kernel release as the operating system reports it, for example "25.6.0". */
	osRelease?: string
	cpuCount?: number
	/** Installed memory, rounded to whole gigabytes. */
	memoryGb?: number
	runtime?: "bun" | "node"
	runtimeVersion?: string
	/** Seconds since the process started, when the report was made. */
	uptimeSeconds?: number
	/** Memory the process holds, in megabytes, when the report was made. */
	rssMb?: number
	heapUsedMb?: number
	terminalColumns?: number
	terminalRows?: number
}

export interface ProcessFacts {
	version: string
	channel: Channel
	os: string
	arch: string
	runMode: RunMode
	clientName?: string
	/** The subcommand of this run, from Kimchi's own closed lists of names. Never text from the command line. */
	command?: string
	system?: SystemFacts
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
	session?: SessionFacts
	trail?: TrailStep[]
	logLines?: ReportLogLine[]
	unmatchedLogLines?: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRACE_ID = /^[0-9a-f]{32}$/i
const CLIENT_NAME = /^[A-Za-z0-9][\w .@/-]{0,63}$/
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/
const VERSION = /^[\w.+-]{1,64}$/
const SYSTEM_NAME = /^[a-z0-9_]{1,20}$/
const CHANNELS = new Set<Channel>(["release", "canary", "dev", "unknown"])
const RUN_MODES = new Set<RunMode>(["tui", "print", "json", "rpc", "acp", "command"])

export function recordMessage(r: ProblemRecord): string {
	return `${r.site}: ${r.reason}`
}

export function cleanSessionId(x: unknown): string | undefined {
	return typeof x === "string" && UUID.test(x) ? x : undefined
}

export function cleanOrganizationId(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined
}

export function cleanTraceId(x: unknown): string | undefined {
	return typeof x === "string" && TRACE_ID.test(x) && !/^0{32}$/i.test(x) ? x.toLowerCase() : undefined
}

export function cleanClientName(x: unknown): string | undefined {
	return typeof x === "string" && CLIENT_NAME.test(x) && scrubText(x) === x ? x : undefined
}

export function cleanCommandName(x: unknown): string | undefined {
	return typeof x === "string" && COMMAND_NAME.test(x) && scrubText(x) === x ? x : undefined
}

function isObject(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null && !Array.isArray(x)
}

function isVersion(value: unknown): value is string {
	return typeof value === "string" && VERSION.test(value)
}

function isRuntime(value: unknown): value is "bun" | "node" {
	return value === "bun" || value === "node"
}

function integerBetween(minimum: number, maximum: number): (value: unknown) => value is number {
	return (value): value is number =>
		typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum
}

function copySystemFact<K extends keyof SystemFacts>(
	target: SystemFacts,
	source: Record<string, unknown>,
	key: K,
	accepted: (value: unknown) => value is SystemFacts[K],
): void {
	try {
		const value = source[key]
		if (accepted(value)) target[key] = value
	} catch {
		// A missing or unreadable field does not affect the other fields.
	}
}

export function cleanSystemFacts(value: unknown): SystemFacts | undefined {
	if (!isObject(value)) return undefined
	const system: SystemFacts = {}
	copySystemFact(system, value, "osRelease", isVersion)
	copySystemFact(system, value, "cpuCount", integerBetween(1, 4096))
	copySystemFact(system, value, "memoryGb", integerBetween(0, 65_536))
	copySystemFact(system, value, "runtime", isRuntime)
	copySystemFact(system, value, "runtimeVersion", isVersion)
	copySystemFact(system, value, "uptimeSeconds", integerBetween(0, 31_536_000))
	copySystemFact(system, value, "rssMb", integerBetween(0, 1_048_576))
	copySystemFact(system, value, "heapUsedMb", integerBetween(0, 1_048_576))
	copySystemFact(system, value, "terminalColumns", integerBetween(1, 10_000))
	copySystemFact(system, value, "terminalRows", integerBetween(1, 10_000))
	return Object.keys(system).length > 0 ? system : undefined
}

function parseFacts(x: unknown): ProcessFacts | undefined {
	if (!isObject(x) || typeof x.version !== "string" || !VERSION.test(x.version)) return undefined
	if (typeof x.channel !== "string" || !CHANNELS.has(x.channel as Channel)) return undefined
	if (typeof x.os !== "string" || !SYSTEM_NAME.test(x.os)) return undefined
	if (typeof x.arch !== "string" || !SYSTEM_NAME.test(x.arch)) return undefined
	if (typeof x.runMode !== "string" || !RUN_MODES.has(x.runMode as RunMode)) return undefined
	const clientName = x.clientName === undefined ? undefined : cleanClientName(x.clientName)
	if (x.clientName !== undefined && clientName === undefined) return undefined
	const command = x.command === undefined ? undefined : cleanCommandName(x.command)
	if (x.command !== undefined && command === undefined) return undefined
	const system = cleanSystemFacts(x.system)
	return {
		version: x.version,
		channel: x.channel as Channel,
		os: x.os,
		arch: x.arch,
		runMode: x.runMode as RunMode,
		...(clientName !== undefined ? { clientName } : {}),
		...(command !== undefined ? { command } : {}),
		...(system !== undefined ? { system } : {}),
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
		const session = cleanSessionFacts(x.session)
		const trail = cleanTrail(x.trail)
		const logLines = x.class === "issue" ? cleanReportLogLines(x.logLines) : undefined
		const unmatchedLogLines = x.class === "issue" ? cleanUnmatchedLogLineCount(x.unmatchedLogLines) : undefined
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
			...(session !== undefined ? { session } : {}),
			...(trail !== undefined ? { trail } : {}),
			...(logLines !== undefined ? { logLines } : {}),
			...(unmatchedLogLines !== undefined ? { unmatchedLogLines } : {}),
		}
		return record
	} catch {
		return undefined
	}
}
