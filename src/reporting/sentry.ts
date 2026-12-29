import { appendFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import {
	type AggregationCounts,
	createTransport,
	type Event,
	type Log,
	logger,
	Scope,
	SDK_VERSION,
	type TransportMakeRequestResponse,
} from "@sentry/core"
import { ServerRuntimeClient } from "@sentry/core/server"
import { cleanErrorCode, cleanErrorType, cleanReportFrame, frameInApp } from "./error-facts.js"
import { isFixedErrorMessage } from "./fixed-messages.js"
import { type ConsoleLogLevel, cleanUnmatchedLogLineCount, isRenderedLogText } from "./log-texts.js"
import {
	type Channel,
	cleanClientName,
	cleanCommandName,
	cleanOrganizationId,
	cleanSessionId,
	cleanSystemFacts,
	cleanTraceId,
	type ProblemRecord,
	type RunMode,
	recordMessage,
	type SystemFacts,
} from "./record.js"
import type { ReportDestination } from "./report.js"
import { scrubSecrets, scrubText } from "./scrub.js"
import { cleanSessionFacts, cleanTrail, type SessionFacts, type TrailStep } from "./session-trail.js"
import { isCatalogId, isEventName, isOwnExtension, isReason, isSite, isUnhandledSite, SITES } from "./sites.js"
import type { DiagnosticValue, UserReport } from "./user-report.js"

export { cleanOrganizationId } from "./record.js"

export interface SentryDestinationOptions {
	dsn: string
	release: string
	environment: string
	canSend: () => boolean
	organizationId?: () => string | undefined
	/** Writes every request body to this file instead of sending it. Tests and replays only. */
	sinkPath?: string
}

function valueKeys(kind: "catalogId" | "ownExtension" | "eventName"): ReadonlySet<string> {
	return new Set(
		Object.values(SITES).flatMap((site) =>
			Object.entries(site.values)
				.filter(([, spec]) => spec.kind === kind)
				.map(([key]) => key),
		),
	)
}

const CATALOG_VALUE_KEYS = valueKeys("catalogId")
const OWN_EXTENSION_VALUE_KEYS = valueKeys("ownExtension")
const EVENT_NAME_VALUE_KEYS = valueKeys("eventName")
// Sentry derives a location from the sender's address unless it is told never to look at it.
const SENTRY_SDK = { name: "kimchi.harness", version: SDK_VERSION, settings: { infer_ip: "never" as const } }
const CONVERSATION_FILENAME = "session.jsonl"
const HARNESS_LOG_FILENAME = "harness.log"

const SYSTEM_ATTRIBUTE_NAMES = [
	"osRelease",
	"cpuCount",
	"memoryGb",
	"runtime",
	"runtimeVersion",
	"uptimeSeconds",
	"rssMb",
	"heapUsedMb",
	"terminalColumns",
	"terminalRows",
] as const
type SystemAttributeName = (typeof SYSTEM_ATTRIBUTE_NAMES)[number]
const SYSTEM_ATTRIBUTE_NAME_SET: ReadonlySet<string> = new Set(SYSTEM_ATTRIBUTE_NAMES)

function isSystemAttributeName(name: string): name is SystemAttributeName {
	return SYSTEM_ATTRIBUTE_NAME_SET.has(name)
}

const SESSION_ATTRIBUTE_FACTS = {
	sessionModel: "model",
	sessionThirdPartyProvider: "thirdPartyProvider",
	sessionThinkingLevel: "thinkingLevel",
	sessionSubagent: "subagent",
	sessionTurnCount: "turnCount",
	sessionToolCount: "toolCount",
	sessionToolFailures: "toolFailures",
	sessionCompactions: "compactions",
	sessionContextPercent: "contextPercent",
} as const satisfies Record<string, keyof SessionFacts>

const HARNESS_SESSION_FACTS = {
	model: "model",
	third_party_provider: "thirdPartyProvider",
	thinking_level: "thinkingLevel",
	subagent: "subagent",
	turn_count: "turnCount",
	tool_count: "toolCount",
	tool_failures: "toolFailures",
	compactions: "compactions",
	context_percent: "contextPercent",
} as const satisfies Record<string, keyof SessionFacts>

function cleanSessionAttribute(name: string, value: unknown): string | number | boolean | undefined {
	if (!Object.hasOwn(SESSION_ATTRIBUTE_FACTS, name)) return undefined
	const fact = SESSION_ATTRIBUTE_FACTS[name as keyof typeof SESSION_ATTRIBUTE_FACTS]
	return cleanSessionFacts({ [fact]: value })?.[fact]
}

function sessionContext(session: SessionFacts): Record<string, string | number | boolean> {
	const values: Record<string, string | number | boolean> = {}
	for (const [key, fact] of Object.entries(HARNESS_SESSION_FACTS)) {
		const value = session[fact]
		if (value !== undefined) values[key] = value
	}
	return values
}

const KNOWN_ATTRIBUTES = new Set([
	"scope",
	"organizationId",
	"errorCode",
	"sessionId",
	"previousSessionId",
	"traceId",
	"reportSource",
	"trigger",
	"sessionLogsIncluded",
	"harnessLogIncluded",
	"runMode",
	"os",
	"arch",
	"acpClient",
	"command",
	"errorType",
	"nodeErrorCode",
	"errorMessage",
	"harnessVersion",
	"eventType",
	"repeatCount",
	"release",
	"occurredAt",
	...SYSTEM_ATTRIBUTE_NAMES,
	...Object.keys(SESSION_ATTRIBUTE_FACTS),
	...Object.values(SITES).flatMap((site) => Object.keys(site.values)),
])

function recordAttributes(record: ProblemRecord): Record<string, string | number | boolean> {
	const attributes: Record<string, string | number | boolean> = {
		scope: record.site,
		errorCode: record.reason,
	}
	if (record.sessionId !== undefined) attributes.sessionId = record.sessionId
	if (record.traceId !== undefined) attributes.traceId = record.traceId
	if (record.facts?.runMode !== undefined) attributes.runMode = record.facts.runMode
	if (record.facts?.os !== undefined) attributes.os = record.facts.os
	if (record.facts?.arch !== undefined) attributes.arch = record.facts.arch
	if (record.facts?.clientName !== undefined) attributes.acpClient = record.facts.clientName
	if (record.facts?.command !== undefined) attributes.command = record.facts.command
	for (const [key, value] of Object.entries(record.values)) attributes[key] = value
	if (record.error?.type !== undefined) attributes.errorType = record.error.type
	if (record.error?.code !== undefined) attributes.nodeErrorCode = record.error.code
	if (record.error?.message !== undefined) attributes.errorMessage = record.error.message
	return attributes
}

function sentryOsName(os: string): string {
	if (os === "darwin") return "macOS"
	if (os === "linux") return "Linux"
	if (os === "win32") return "Windows"
	return os
}

function systemContexts(input: {
	at: string
	system?: SystemFacts
	os?: string
	arch?: string
	version?: string
	channel?: Channel
	runMode?: RunMode
	clientName?: string
	command?: string
}): NonNullable<Event["contexts"]> {
	const system = input.system
	const contexts: NonNullable<Event["contexts"]> = {
		os: {
			...(input.os !== undefined ? { name: sentryOsName(input.os) } : {}),
			...(system?.osRelease !== undefined ? { kernel_version: system.osRelease } : {}),
		},
		device: {
			...(input.arch !== undefined ? { arch: input.arch } : {}),
			...(system?.cpuCount !== undefined ? { processor_count: system.cpuCount } : {}),
			...(system?.memoryGb !== undefined ? { memory_size: system.memoryGb * 2 ** 30 } : {}),
		},
		app: {
			...(input.version !== undefined ? { app_version: input.version } : {}),
			...(system?.rssMb !== undefined ? { app_memory: system.rssMb * 2 ** 20 } : {}),
			...(system?.uptimeSeconds !== undefined
				? { app_start_time: new Date(Date.parse(input.at) - system.uptimeSeconds * 1000).toISOString() }
				: {}),
		},
		harness: {
			...(input.channel !== undefined ? { channel: input.channel } : {}),
			...(input.runMode !== undefined ? { run_mode: input.runMode } : {}),
			...(input.clientName !== undefined ? { client_name: input.clientName } : {}),
			...(input.command !== undefined ? { command: input.command } : {}),
			...(system?.uptimeSeconds !== undefined ? { uptime_seconds: system.uptimeSeconds } : {}),
			...(system?.heapUsedMb !== undefined ? { heap_used_mb: system.heapUsedMb } : {}),
			...(system?.terminalColumns !== undefined ? { terminal_columns: system.terminalColumns } : {}),
			...(system?.terminalRows !== undefined ? { terminal_rows: system.terminalRows } : {}),
		},
	}
	if (system?.runtime !== undefined || system?.runtimeVersion !== undefined) {
		contexts.runtime = {
			...(system.runtime !== undefined ? { name: system.runtime } : {}),
			...(system.runtimeVersion !== undefined ? { version: system.runtimeVersion } : {}),
		}
	}
	return contexts
}

function eventContexts(record: ProblemRecord): NonNullable<Event["contexts"]> | undefined {
	if (record.facts === undefined && record.session === undefined && record.unmatchedLogLines === undefined)
		return undefined
	const contexts: NonNullable<Event["contexts"]> =
		record.facts === undefined
			? {}
			: systemContexts({
					at: record.at,
					system: record.facts.system,
					os: record.facts.os,
					arch: record.facts.arch,
					version: record.facts.version,
					channel: record.facts.channel,
					runMode: record.facts.runMode,
					clientName: record.facts.clientName,
					command: record.facts.command,
				})
	if (record.unmatchedLogLines !== undefined) {
		contexts.harness = { ...contexts.harness, unmatched_log_lines: record.unmatchedLogLines }
	}
	if (record.session !== undefined) {
		contexts.harness = { ...contexts.harness, ...sessionContext(record.session) }
	}
	return contexts
}

function trailBreadcrumbs(trail: readonly TrailStep[]): NonNullable<Event["breadcrumbs"]> {
	return trail.map((step) => ({
		timestamp: Date.parse(step.at) / 1000,
		category: step.kind,
		type: "default",
		level: "info" as const,
		data: { ...step.values },
	}))
}

function sentryLogLevel(level: ConsoleLogLevel): "log" | "info" | "warning" | "error" | "debug" {
	return level === "warn" ? "warning" : level
}

export function toEvent(record: ProblemRecord, extras: { organizationId?: string } = {}): Event {
	const tags = Object.fromEntries(Object.entries(recordAttributes(record)).map(([key, value]) => [key, String(value)]))
	const organizationId = cleanOrganizationId(extras.organizationId)
	if (organizationId !== undefined) tags.organizationId = organizationId
	const error = record.error
	const errorClass = error?.code !== undefined ? `${error.type} ${error.code}` : error?.type
	const contexts = eventContexts(record)
	const breadcrumbs: NonNullable<Event["breadcrumbs"]> = []
	for (const step of record.trail ?? []) {
		breadcrumbs.push({
			timestamp: Date.parse(step.at) / 1000,
			category: step.kind,
			type: "default",
			level: "info",
			data: { ...step.values },
		})
	}
	for (const line of record.logLines ?? []) {
		breadcrumbs.push({
			timestamp: Date.parse(line.at) / 1000,
			category: "log",
			type: "default",
			level: sentryLogLevel(line.level),
			message: line.text,
			...(line.count !== undefined ? { data: { count: line.count } } : {}),
		})
	}
	breadcrumbs.sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
	return {
		platform: "node",
		level: isUnhandledSite(record.site) ? "fatal" : "error",
		timestamp: Date.parse(record.at) / 1000,
		...(record.facts?.version !== undefined ? { release: record.facts.version } : {}),
		...(contexts !== undefined ? { contexts } : {}),
		...(organizationId !== undefined ? { user: { id: organizationId } } : {}),
		...(breadcrumbs.length > 0 ? { breadcrumbs } : {}),
		...(error === undefined
			? { message: recordMessage(record) }
			: {
					exception: {
						values: [
							{
								type: recordMessage(record),
								mechanism: { type: "generic", handled: !isUnhandledSite(record.site) },
								value:
									error.message !== undefined && errorClass !== undefined
										? `${errorClass}: ${error.message}`
										: (errorClass ?? ""),
								...(error.frames !== undefined
									? {
											stacktrace: {
												frames: [...error.frames].reverse().map((frame) => {
													const inApp = frameInApp(frame.filename)
													return { ...frame, ...(inApp !== undefined ? { in_app: inApp } : {}) }
												}),
											},
										}
									: {}),
							},
						],
					},
				}),
		tags,
	}
}

function diagnosticValues(report: UserReport): Record<string, DiagnosticValue> {
	return Object.fromEntries(report.diagnostics.map((line) => [line.key, line.value]))
}

export function toFeedback(report: UserReport): Event {
	const diagnostics = diagnosticValues(report)
	const tags: Record<string, string> = {
		reportSource: report.source,
		// Only an explicitly reviewed report can carry ReportConversation.
		sessionLogsIncluded: report.conversation === undefined ? "false" : "true",
		harnessLogIncluded: report.log === undefined ? "false" : "true",
	}
	const organizationId = cleanOrganizationId(report.organizationId)
	if (organizationId !== undefined) tags.organizationId = organizationId
	if (report.sessionId !== undefined) tags.sessionId = report.sessionId
	if (report.previousSessionId !== undefined) tags.previousSessionId = report.previousSessionId
	if (report.trigger !== undefined) tags.trigger = report.trigger
	const facts = {
		runMode: diagnostics.runMode ?? "tui",
		os: diagnostics.os,
		arch: diagnostics.arch,
		harnessVersion: diagnostics.version,
	}
	for (const [key, value] of Object.entries(facts)) {
		if (value !== undefined) tags[key] = String(value)
	}
	const contexts: NonNullable<Event["contexts"]> = {}
	if (report.system !== undefined) {
		Object.assign(
			contexts,
			systemContexts({
				at: report.at,
				system: report.system,
				...(typeof diagnostics.os === "string" ? { os: diagnostics.os } : {}),
			}),
		)
	}
	if (report.session !== undefined) {
		contexts.harness = { ...contexts.harness, ...sessionContext(report.session) }
	}
	return {
		type: "feedback",
		level: "info",
		platform: "node",
		timestamp: Date.parse(report.at) / 1000,
		contexts: { feedback: { message: report.message, source: "kimchi-report" }, ...contexts },
		...(organizationId !== undefined ? { user: { id: organizationId } } : {}),
		...(report.trail !== undefined && report.trail.length > 0 ? { breadcrumbs: trailBreadcrumbs(report.trail) } : {}),
		tags,
	}
}

function diagnosticAttachment(report: UserReport) {
	return {
		...diagnosticValues(report),
		...(report.organizationId !== undefined ? { organizationId: report.organizationId } : {}),
		...(report.system !== undefined ? { system: report.system } : {}),
		...(report.session !== undefined ? { session: report.session } : {}),
		...(report.trail !== undefined ? { trail: report.trail } : {}),
	}
}

export function toLog(
	record: ProblemRecord,
	extras: { organizationId?: string } = {},
): {
	level: "warn" | "error"
	message: string
	attributes: Record<string, string | number | boolean>
} {
	const status = record.values.httpStatusCode
	const attributes = recordAttributes(record)
	const organizationId = cleanOrganizationId(extras.organizationId)
	if (organizationId !== undefined) attributes.organizationId = organizationId
	if (record.session !== undefined) {
		for (const [name, fact] of Object.entries(SESSION_ATTRIBUTE_FACTS)) {
			const value = record.session[fact]
			if (value !== undefined) attributes[name] = value
		}
	}
	for (const name of SYSTEM_ATTRIBUTE_NAMES) {
		const value = record.facts?.system?.[name]
		if (value !== undefined) attributes[name] = value
	}
	attributes.occurredAt = record.at
	if (record.facts?.version !== undefined) attributes.harnessVersion = record.facts.version
	if (record.repeatCount !== undefined) {
		attributes.eventType = "repeat"
		attributes.repeatCount = record.repeatCount
	}
	return {
		level: typeof status === "number" && status >= 500 ? "error" : "warn",
		message: recordMessage(record),
		attributes,
	}
}

function harnessLogIncluded(value: unknown): "true" | "false" | undefined {
	return value === "true" || value === "false" ? value : undefined
}

function cleanAttribute(name: string, value: unknown): string | number | boolean | undefined {
	if (name === "harnessLogIncluded") return harnessLogIncluded(value)
	if (name === "organizationId") return cleanOrganizationId(value)
	if (name === "command") return cleanCommandName(value)
	if (Object.hasOwn(SESSION_ATTRIBUTE_FACTS, name)) return cleanSessionAttribute(name, value)
	if (name === "sessionId") return cleanSessionId(value)
	if (name === "traceId") return cleanTraceId(value)
	if (name === "release") return typeof value === "string" ? value : undefined
	if (name === "errorMessage") return isFixedErrorMessage(value) ? value : undefined
	if (isSystemAttributeName(name)) return cleanSystemFacts({ [name]: value })?.[name]
	if (CATALOG_VALUE_KEYS.has(name)) return isCatalogId(value) ? value : undefined
	if (OWN_EXTENSION_VALUE_KEYS.has(name)) return isOwnExtension(value) ? value : undefined
	if (EVENT_NAME_VALUE_KEYS.has(name)) return isEventName(value) ? value : undefined
	if (typeof value === "string") return scrubText(value)
	if (typeof value === "boolean") return value
	if (typeof value === "number" && Number.isFinite(value)) return value
	return undefined
}

function cleanTag(name: string, value: unknown): string | undefined {
	if (name === "harnessLogIncluded") return harnessLogIncluded(value)
	if (name === "organizationId") return cleanOrganizationId(value)
	if (name === "command") return cleanCommandName(value)
	if (Object.hasOwn(SESSION_ATTRIBUTE_FACTS, name)) {
		const sessionAttribute = cleanSessionAttribute(name, value)
		return sessionAttribute === undefined ? undefined : String(sessionAttribute)
	}
	if (name === "sessionId" || name === "previousSessionId") return cleanSessionId(value)
	if (name === "traceId") return cleanTraceId(value)
	if (name === "release") return typeof value === "string" ? value : undefined
	if (name === "errorMessage") return isFixedErrorMessage(value) ? value : undefined
	if (isSystemAttributeName(name)) return undefined
	if (CATALOG_VALUE_KEYS.has(name)) return isCatalogId(value) ? value : undefined
	if (OWN_EXTENSION_VALUE_KEYS.has(name)) return isOwnExtension(value) ? value : undefined
	if (EVENT_NAME_VALUE_KEYS.has(name)) return isEventName(value) ? value : undefined
	if (typeof value === "string") return scrubText(value)
	if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))
		return scrubText(String(value))
	return undefined
}

function cleanAttributes(
	attributes: Record<string, unknown> | undefined,
	allowSentryNames: boolean,
): Record<string, string | number | boolean> {
	const cleaned: Record<string, string | number | boolean> = {}
	for (const [name, value] of Object.entries(attributes ?? {})) {
		if (!KNOWN_ATTRIBUTES.has(name) && !(allowSentryNames && name.startsWith("sentry."))) continue
		const attribute = cleanAttribute(name, value)
		if (attribute !== undefined) cleaned[name] = attribute
	}
	return cleaned
}

const VERSION = /^[\w.+-]{1,64}$/
const CONTEXT_NAME = /^[a-z0-9_]{1,20}$/

type ContextValues = Record<string, string | number | boolean>
type ContextAllowList = Record<string, (value: unknown) => string | number | boolean | undefined>

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cleanAllowedContext(context: unknown, allowList: ContextAllowList): ContextValues | undefined {
	if (!isObject(context)) return undefined
	const cleaned: ContextValues = {}
	for (const [key, clean] of Object.entries(allowList)) {
		const value = clean(context[key])
		if (value !== undefined) cleaned[key] = value
	}
	return Object.keys(cleaned).length > 0 ? cleaned : undefined
}

function cleanVersion(value: unknown): string | undefined {
	return typeof value === "string" && VERSION.test(value) ? value : undefined
}

function cleanContextName(value: unknown): string | undefined {
	return typeof value === "string" && CONTEXT_NAME.test(value) ? value : undefined
}

function cleanOsName(value: unknown): string | undefined {
	if (value === "macOS" || value === "Linux" || value === "Windows") return value
	return cleanContextName(value)
}

function cleanBoundedNumber(maximum: number, minimum = 0): (value: unknown) => number | undefined {
	return (value) =>
		typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum ? value : undefined
}

function cleanRunCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined
}

function cleanSystemContextFact(key: keyof SystemFacts): (value: unknown) => string | number | undefined {
	return (value) => cleanSystemFacts({ [key]: value })?.[key]
}

function cleanChannel(value: unknown): Channel | undefined {
	return value === "release" || value === "canary" || value === "dev" || value === "unknown" ? value : undefined
}

function cleanRunMode(value: unknown): string | undefined {
	return value === "tui" ||
		value === "print" ||
		value === "json" ||
		value === "rpc" ||
		value === "acp" ||
		value === "command"
		? value
		: undefined
}

function cleanAppStartTime(value: unknown): string | undefined {
	return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
		? value
		: undefined
}

function cleanRunHour(value: unknown): string | undefined {
	if (typeof value !== "string" || cleanAppStartTime(value) === undefined) return undefined
	const date = new Date(value)
	return date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0 ? value : undefined
}

const OS_CONTEXT: ContextAllowList = { name: cleanOsName, kernel_version: cleanVersion }
const DEVICE_CONTEXT: ContextAllowList = {
	arch: cleanContextName,
	processor_count: (value) => cleanSystemContextFact("cpuCount")(value),
	memory_size: cleanBoundedNumber(65_536 * 2 ** 30),
}
const RUNTIME_CONTEXT: ContextAllowList = {
	name: (value) => (value === "bun" || value === "node" ? value : undefined),
	version: cleanVersion,
}
const APP_CONTEXT: ContextAllowList = {
	app_version: cleanVersion,
	app_memory: cleanBoundedNumber(1_048_576 * 2 ** 20),
	app_start_time: cleanAppStartTime,
}
const HARNESS_CONTEXT: ContextAllowList = {
	channel: cleanChannel,
	run_mode: cleanRunMode,
	client_name: cleanClientName,
	command: cleanCommandName,
	uptime_seconds: cleanSystemContextFact("uptimeSeconds"),
	heap_used_mb: cleanSystemContextFact("heapUsedMb"),
	terminal_columns: cleanSystemContextFact("terminalColumns"),
	terminal_rows: cleanSystemContextFact("terminalRows"),
	unmatched_log_lines: cleanUnmatchedLogLineCount,
	...Object.fromEntries(
		Object.entries(HARNESS_SESSION_FACTS).map(([key, fact]) => [
			key,
			(value: unknown) => cleanSessionFacts({ [fact]: value })?.[fact],
		]),
	),
}

function cleanTraceContext(context: {
	trace_id?: unknown
	span_id?: unknown
	parent_span_id?: unknown
}): Record<string, string> | undefined {
	const traceId = cleanTraceId(context.trace_id)
	if (traceId === undefined) return undefined
	return {
		trace_id: traceId,
		...(typeof context.span_id === "string" && /^[0-9a-f]{16}$/i.test(context.span_id)
			? { span_id: context.span_id }
			: {}),
		...(typeof context.parent_span_id === "string" && /^[0-9a-f]{16}$/i.test(context.parent_span_id)
			? { parent_span_id: context.parent_span_id }
			: {}),
	}
}

function cleanEventBreadcrumbs(value: unknown): NonNullable<Event["breadcrumbs"]> | undefined {
	try {
		if (!Array.isArray(value)) return undefined
		const steps = []
		const logs: NonNullable<Event["breadcrumbs"]> = []
		for (const breadcrumb of value.slice(-80)) {
			try {
				if (!isObject(breadcrumb) || typeof breadcrumb.timestamp !== "number") continue
				if (!Number.isFinite(breadcrumb.timestamp)) continue
				const at = new Date(breadcrumb.timestamp * 1000).toISOString()
				if (breadcrumb.category === "log") {
					if (!isRenderedLogText(breadcrumb.message)) continue
					const level =
						breadcrumb.level === "log" ||
						breadcrumb.level === "info" ||
						breadcrumb.level === "error" ||
						breadcrumb.level === "debug"
							? breadcrumb.level
							: breadcrumb.level === "warning"
								? "warning"
								: undefined
					if (level === undefined) continue
					const count = isObject(breadcrumb.data) ? breadcrumb.data.count : undefined
					if (count !== undefined && cleanUnmatchedLogLineCount(count) === undefined) continue
					logs.push({
						timestamp: breadcrumb.timestamp,
						category: "log",
						type: "default",
						level,
						message: breadcrumb.message,
						...(count !== undefined ? { data: { count } } : {}),
					})
					continue
				}
				steps.push({ at, kind: breadcrumb.category, values: breadcrumb.data })
			} catch {
				// One malformed breadcrumb does not affect the others.
			}
		}
		const trail = cleanTrail(steps)
		const cleaned: NonNullable<Event["breadcrumbs"]> = (trail ?? []).map((step) => ({
			timestamp: Date.parse(step.at) / 1000,
			category: step.kind,
			type: "default",
			level: "info",
			data: { ...step.values },
		}))
		cleaned.push(...logs.slice(-30))
		cleaned.sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
		return cleaned.length > 0 ? cleaned : undefined
	} catch {
		return undefined
	}
}

/** The title of an exception event: a site and one of its reasons from the registry, and nothing else. */
function cleanExceptionTitle(type: unknown): string | undefined {
	if (typeof type !== "string") return undefined
	const separator = type.indexOf(": ")
	if (separator <= 0) return undefined
	const site = type.slice(0, separator)
	const reason = type.slice(separator + 2)
	return isSite(site) && isReason(site, reason) ? type : undefined
}

/** The detail under the title: an error class, its code when present, and an optional fixed message. */
function cleanExceptionDetail(value: unknown): string {
	if (typeof value !== "string") return ""
	const separator = value.indexOf(": ")
	const detail = separator === -1 ? value : value.slice(0, separator)
	const message = separator === -1 ? undefined : value.slice(separator + 2)
	const parts = detail.split(" ")
	if (parts.length > 2) return ""
	const errorType = cleanErrorType(parts[0], true)
	if (errorType === undefined) return ""
	if (parts.length === 2 && cleanErrorCode(parts[1]) === undefined) return ""
	const cleanedDetail = parts.length === 1 ? errorType : `${errorType} ${parts[1]}`
	return message !== undefined && isFixedErrorMessage(message) ? `${cleanedDetail}: ${message}` : cleanedDetail
}

export function scrubEvent(event: Event): Event | null {
	try {
		const cleaned: Event = {}
		if (typeof event.event_id === "string") cleaned.event_id = event.event_id
		if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) cleaned.timestamp = event.timestamp
		if (typeof event.platform === "string") cleaned.platform = event.platform
		if (event.level === "fatal" || event.level === "error" || event.level === "warning" || event.level === "info")
			cleaned.level = event.level
		if (typeof event.release === "string") cleaned.release = event.release
		if (typeof event.environment === "string") cleaned.environment = event.environment
		cleaned.sdk = { ...SENTRY_SDK, settings: { ...SENTRY_SDK.settings } }
		if (event.type !== undefined) cleaned.type = event.type
		if (typeof event.message === "string") cleaned.message = scrubText(event.message)
		if (event.exception !== undefined) {
			cleaned.exception = {
				values: (event.exception.values ?? []).map((exception) => {
					const type = cleanExceptionTitle(exception.type)
					const mechanism = exception.mechanism
					const cleanedMechanism =
						isObject(mechanism) && mechanism.type === "generic" && typeof mechanism.handled === "boolean"
							? { type: "generic" as const, handled: mechanism.handled }
							: undefined
					const frames = exception.stacktrace?.frames
						?.slice(0, 50)
						.map((frame) => {
							const cleaned = cleanReportFrame(frame)
							if (cleaned === undefined) return undefined
							const inApp = frameInApp(cleaned.filename)
							return { ...cleaned, ...(inApp !== undefined ? { in_app: inApp } : {}) }
						})
						.filter((frame) => frame !== undefined)
					return {
						...(type !== undefined ? { type } : {}),
						...(cleanedMechanism !== undefined ? { mechanism: cleanedMechanism } : {}),
						value: cleanExceptionDetail(exception.value),
						...(frames !== undefined ? { stacktrace: { frames } } : {}),
					}
				}),
			}
		}
		if (event.contexts !== undefined) {
			const contexts: NonNullable<Event["contexts"]> = {}
			const os = cleanAllowedContext(event.contexts.os, OS_CONTEXT)
			const device = cleanAllowedContext(event.contexts.device, DEVICE_CONTEXT)
			const runtime = cleanAllowedContext(event.contexts.runtime, RUNTIME_CONTEXT)
			const app = cleanAllowedContext(event.contexts.app, APP_CONTEXT)
			const harness = cleanAllowedContext(event.contexts.harness, HARNESS_CONTEXT)
			if (os !== undefined) contexts.os = os
			if (device !== undefined) contexts.device = device
			if (runtime !== undefined) contexts.runtime = runtime
			if (app !== undefined) contexts.app = app
			if (harness !== undefined) contexts.harness = harness
			if (event.contexts.trace) {
				const trace = cleanTraceContext(event.contexts.trace)
				// The SDK type requires span_id, but an invalid span ID must be omitted.
				if (trace !== undefined) contexts.trace = trace as NonNullable<Event["contexts"]>["trace"]
			}
			cleaned.contexts = contexts
		}
		if (event.breadcrumbs !== undefined) {
			const breadcrumbs = cleanEventBreadcrumbs(event.breadcrumbs)
			if (breadcrumbs !== undefined) cleaned.breadcrumbs = breadcrumbs
		}
		if (event.user !== undefined) {
			const id = cleanOrganizationId(event.user.id)
			if (id !== undefined) cleaned.user = { id }
		}
		if (event.tags !== undefined) {
			const tags: NonNullable<Event["tags"]> = {}
			for (const [name, value] of Object.entries(event.tags)) {
				if (!KNOWN_ATTRIBUTES.has(name)) continue
				const tag = cleanTag(name, value)
				if (tag !== undefined) tags[name] = tag
			}
			cleaned.tags = tags
		}
		return cleaned
	} catch {
		return null
	}
}

export function scrubFeedback(event: Event): Event | null {
	try {
		const message = event.contexts?.feedback?.message
		if (typeof message !== "string" || scrubSecrets(message) !== message) return null
		const contexts: NonNullable<Event["contexts"]> = {
			feedback: { message, source: "kimchi-report" },
		}
		const cleaned: Event = {
			type: "feedback",
			sdk: { ...SENTRY_SDK, settings: { ...SENTRY_SDK.settings } },
			contexts,
		}
		if (typeof event.event_id === "string") cleaned.event_id = event.event_id
		if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) cleaned.timestamp = event.timestamp
		if (typeof event.platform === "string") cleaned.platform = event.platform
		if (event.level !== undefined) cleaned.level = event.level
		if (typeof event.release === "string") cleaned.release = event.release
		if (typeof event.environment === "string") cleaned.environment = event.environment
		const os = cleanAllowedContext(event.contexts?.os, OS_CONTEXT)
		const device = cleanAllowedContext(event.contexts?.device, DEVICE_CONTEXT)
		const runtime = cleanAllowedContext(event.contexts?.runtime, RUNTIME_CONTEXT)
		const app = cleanAllowedContext(event.contexts?.app, APP_CONTEXT)
		const harness = cleanAllowedContext(event.contexts?.harness, HARNESS_CONTEXT)
		if (os !== undefined) contexts.os = os
		if (device !== undefined) contexts.device = device
		if (runtime !== undefined) contexts.runtime = runtime
		if (app !== undefined) contexts.app = app
		if (harness !== undefined) contexts.harness = harness
		if (event.breadcrumbs !== undefined) {
			const breadcrumbs = cleanEventBreadcrumbs(event.breadcrumbs)
			if (breadcrumbs !== undefined) cleaned.breadcrumbs = breadcrumbs
		}
		if (event.user !== undefined) {
			const id = cleanOrganizationId(event.user.id)
			if (id !== undefined) cleaned.user = { id }
		}
		if (event.tags !== undefined) {
			const tags: NonNullable<Event["tags"]> = {}
			for (const [name, value] of Object.entries(event.tags)) {
				if (!KNOWN_ATTRIBUTES.has(name)) continue
				const tag = cleanTag(name, value)
				if (tag !== undefined) tags[name] = tag
			}
			cleaned.tags = tags
		}
		return cleaned
	} catch {
		return null
	}
}

export function scrubLog(log: Log): Log | null {
	try {
		return {
			level: log.level,
			message: typeof log.message === "string" ? scrubText(log.message) : "",
			attributes: cleanAttributes(log.attributes, true),
			...(typeof log.severityNumber === "number" && Number.isFinite(log.severityNumber)
				? { severityNumber: log.severityNumber }
				: {}),
		}
	} catch {
		return null
	}
}

function attachmentRefused(headers: Record<string, string | null | undefined> | undefined): boolean {
	const value = headers?.["x-sentry-rate-limits"]
	if (typeof value !== "string") return false
	for (const entry of value.split(",")) {
		const categories = entry.split(":")[1]
		if (categories === undefined) continue
		const names = categories
			.split(";")
			.map((category) => category.trim())
			.filter(Boolean)
		if (names.length === 0 || names.includes("attachment")) return true
	}
	return false
}

export interface SentryDestination extends ReportDestination {
	/** Test-visible proof that no network request remains after a bounded flush. */
	inFlightRequests(): number
}

type RunAggregate = AggregationCounts & { did?: string }

interface RequestOutcome {
	complete: boolean
	succeeded: boolean
	runCounts: boolean
	done: Promise<void>
	finish(): void
}

interface InFlightRequest {
	controller: AbortController
	deadline: number
	runCounts: boolean
	timer?: NodeJS.Timeout
	done: Promise<void>
	finish(): void
}

const REQUEST_TIMEOUT_MS = 30_000
const FEEDBACK_REQUEST_TIMEOUT_MS = 5_000
const CONVERSATION_REQUEST_TIMEOUT_MS = 60_000

export function createSentryDestination(options: SentryDestinationOptions): SentryDestination {
	let outcomes: RequestOutcome[] = []
	const inFlight = new Set<InFlightRequest>()
	const countOutcomeCollectors = new Set<RequestOutcome[]>()
	let flushDeadline: number | undefined

	function armRequest(request: InFlightRequest): void {
		if (request.timer !== undefined) clearTimeout(request.timer)
		const deadline =
			request.runCounts || flushDeadline === undefined ? request.deadline : Math.min(request.deadline, flushDeadline)
		request.timer = setTimeout(() => request.controller.abort(), Math.max(0, deadline - Date.now()))
		request.timer.unref()
	}

	function beginRequest(runCounts: boolean, timeoutMs: number): InFlightRequest {
		const controller = new AbortController()
		let finish!: () => void
		const done = new Promise<void>((resolve) => {
			finish = resolve
		})
		const request: InFlightRequest = {
			controller,
			deadline: Date.now() + timeoutMs,
			runCounts,
			done,
			finish,
		}
		inFlight.add(request)
		armRequest(request)
		return request
	}

	function endRequest(request: InFlightRequest): void {
		if (request.timer !== undefined) clearTimeout(request.timer)
		inFlight.delete(request)
		request.finish()
	}

	function reportRequests(): InFlightRequest[] {
		return [...inFlight].filter((request) => !request.runCounts)
	}

	function abortReports(): void {
		for (const request of reportRequests()) request.controller.abort()
	}

	try {
		let activeFeedback = 0
		let activeConversationFeedback = 0
		const createClient = (runCounts: boolean) =>
			new ServerRuntimeClient({
				dsn: options.dsn,
				release: options.release,
				environment: options.environment,
				_metadata: { sdk: SENTRY_SDK },
				integrations: [],
				sendClientReports: false,
				// Reports carry only our allowlisted fields, never SDK-collected user information.
				dataCollection: { userInfo: false },
				maxBreadcrumbs: 0,
				beforeSend: (event) => {
					const cleaned = scrubEvent(event)
					return cleaned === null ? null : { ...cleaned, type: event.type }
				},
				beforeSendLog: scrubLog,
				stackParser: () => [],
				transport: (transportOptions) =>
					createTransport(
						{
							...transportOptions,
							recordDroppedEvent: (...dropped: Parameters<typeof transportOptions.recordDroppedEvent>) => {
								// The SDK dropped this send without a request (rate limit, full buffer): it was not delivered.
								const outcome: RequestOutcome = {
									complete: true,
									succeeded: false,
									runCounts,
									done: Promise.resolve(),
									finish() {},
								}
								outcomes.push(outcome)
								if (runCounts) {
									for (const collector of countOutcomeCollectors) collector.push(outcome)
								}
								transportOptions.recordDroppedEvent(...dropped)
							},
						},
						async (request): Promise<TransportMakeRequestResponse> => {
							let finish!: () => void
							const done = new Promise<void>((resolve) => {
								finish = resolve
							})
							const outcome: RequestOutcome = {
								complete: false,
								succeeded: false,
								runCounts,
								done,
								finish,
							}
							outcomes.push(outcome)
							if (runCounts) {
								for (const collector of countOutcomeCollectors) collector.push(outcome)
							}
							const requestTimeout = runCounts
								? REQUEST_TIMEOUT_MS
								: activeConversationFeedback > 0
									? CONVERSATION_REQUEST_TIMEOUT_MS
									: activeFeedback > 0
										? FEEDBACK_REQUEST_TIMEOUT_MS
										: REQUEST_TIMEOUT_MS
							const active = beginRequest(runCounts, requestTimeout)
							try {
								if (!options.canSend()) return {}
								const plainBody = Buffer.from(request.body)
								if (options.sinkPath !== undefined) {
									appendFileSync(options.sinkPath, `${JSON.stringify({ body: plainBody.toString("utf8") })}\n`, {
										mode: 0o600,
									})
									outcome.succeeded = true
									return { statusCode: 200 }
								}
								const compressed = plainBody.length > 32 * 1024
								const response = await globalThis.fetch(transportOptions.url, {
									method: "POST",
									headers: {
										...transportOptions.headers,
										...(compressed ? { "content-encoding": "gzip" } : {}),
									},
									body: compressed ? gzipSync(plainBody) : plainBody,
									signal: AbortSignal.any([active.controller.signal, AbortSignal.timeout(requestTimeout)]),
								})
								outcome.succeeded = response.status >= 200 && response.status < 300
								return {
									statusCode: response.status,
									headers: {
										"x-sentry-rate-limits": response.headers.get("x-sentry-rate-limits"),
										"retry-after": response.headers.get("retry-after"),
									},
								}
							} catch {
								return {}
							} finally {
								outcome.complete = true
								endRequest(active)
								outcome.finish()
							}
						},
					),
			})
		const client = createClient(false)
		const runCountClient = createClient(true)
		const scope = new Scope()
		scope.setClient(client)
		client.init()
		runCountClient.init()
		return {
			async sendRunCounts(buckets) {
				const requests: RequestOutcome[] = []
				let groupsSent = 0
				let captureFailed = false
				countOutcomeCollectors.add(requests)
				try {
					let organizationId: string | undefined
					try {
						organizationId = cleanOrganizationId(options.organizationId?.())
					} catch {
						organizationId = undefined
					}
					const groups = new Map<string, { release: string; environment: Channel; aggregates: RunAggregate[] }>()
					for (const bucket of buckets) {
						try {
							const release = cleanVersion(bucket.release)
							const environment = cleanChannel(bucket.channel)
							const started = cleanRunHour(bucket.hour)
							const exited = cleanRunCount(bucket.exited)
							const errored = cleanRunCount(bucket.errored)
							const crashed = cleanRunCount(bucket.crashed)
							if (
								release === undefined ||
								environment === undefined ||
								started === undefined ||
								exited === undefined ||
								errored === undefined ||
								crashed === undefined
							)
								continue
							const aggregate: RunAggregate = {
								started,
								...(exited > 0 ? { exited } : {}),
								...(errored > 0 ? { errored } : {}),
								...(crashed > 0 ? { crashed } : {}),
								...(organizationId !== undefined ? { did: organizationId } : {}),
							}
							const key = JSON.stringify([release, environment])
							const group = groups.get(key) ?? { release, environment, aggregates: [] }
							group.aggregates.push(aggregate)
							groups.set(key, group)
						} catch {
							// One invalid bucket does not affect the other buckets.
						}
					}
					for (const group of groups.values()) {
						try {
							runCountClient.sendSession({
								attrs: { release: group.release, environment: group.environment },
								aggregates: group.aggregates,
							})
							groupsSent++
						} catch {
							captureFailed = true
						}
					}
					if (groupsSent === 0) return !captureFailed
					await Promise.resolve(runCountClient.flush(REQUEST_TIMEOUT_MS)).catch(() => false)
					await Promise.allSettled(requests.map((request) => request.done))
					return (
						!captureFailed &&
						requests.length === groupsSent &&
						requests.every((request) => request.complete && request.succeeded)
					)
				} catch {
					return false
				} finally {
					countOutcomeCollectors.delete(requests)
				}
			},
			send(record, sendOptions) {
				try {
					let organizationId: string | undefined
					try {
						organizationId =
							sendOptions?.withoutOrganization === true ? undefined : cleanOrganizationId(options.organizationId?.())
					} catch {
						organizationId = undefined
					}
					if (record.class === "issue") {
						client.captureEvent(toEvent(record, { organizationId }), {}, scope)
						return
					}
					const log = toLog(record, { organizationId })
					if (log.level === "error") logger.error(log.message, log.attributes, { scope })
					else logger.warn(log.message, log.attributes, { scope })
				} catch {
					// A failed capture is lost without affecting the observed run.
				}
			},
			async sendFeedback(report, timeoutMs) {
				let removeListener: (() => void) | undefined
				let timer: NodeJS.Timeout | undefined
				try {
					const event = scrubFeedback(toFeedback(report))
					if (event === null) return "failed"
					const attachments = [
						{
							filename: "diagnostics.json",
							contentType: "application/json",
							data: JSON.stringify(diagnosticAttachment(report)),
						},
						...(report.conversation === undefined
							? []
							: [
									{
										filename: CONVERSATION_FILENAME,
										contentType: "application/x-ndjson",
										data: report.conversation.text,
									},
								]),
						...(report.log === undefined
							? []
							: [
									{
										filename: HARNESS_LOG_FILENAME,
										contentType: "text/plain",
										data: report.log.text,
									},
								]),
					]
					return await new Promise<"sent" | "sent_conversation_unsure" | "failed">((resolve) => {
						let eventId: string | undefined
						let countsAsFeedback = true
						let countsAsConversation = report.conversation !== undefined
						const finish = (result: "sent" | "sent_conversation_unsure" | "failed") => {
							if (countsAsFeedback) {
								activeFeedback = Math.max(0, activeFeedback - 1)
								countsAsFeedback = false
							}
							if (countsAsConversation) {
								activeConversationFeedback = Math.max(0, activeConversationFeedback - 1)
								countsAsConversation = false
							}
							removeListener?.()
							removeListener = undefined
							if (timer !== undefined) clearTimeout(timer)
							timer = undefined
							resolve(result)
						}
						removeListener = client.on("afterSendEvent", (sentEvent, response) => {
							if (eventId === undefined || sentEvent.event_id !== eventId) return
							const status = response.statusCode
							const sent = typeof status === "number" && status >= 200 && status < 300
							finish(
								sent
									? report.conversation !== undefined && attachmentRefused(response.headers)
										? "sent_conversation_unsure"
										: "sent"
									: "failed",
							)
						})
						timer = setTimeout(() => finish("failed"), Math.max(0, timeoutMs))
						timer.unref()
						try {
							// Only the timeout, not envelope content, distinguishes conversation feedback.
							activeFeedback++
							if (countsAsConversation) activeConversationFeedback++
							// Feedback skips beforeSend in the SDK, so the explicit scrub above is required.
							eventId = client.captureEvent(event, { attachments }, scope)
						} catch {
							finish("failed")
						}
					})
				} catch {
					return "failed"
				} finally {
					removeListener?.()
					if (timer !== undefined) clearTimeout(timer)
				}
			},
			async flush(timeoutMs) {
				const budget = Math.max(0, timeoutMs)
				flushDeadline = Date.now() + budget
				for (const request of reportRequests()) armRequest(request)
				let timer: NodeJS.Timeout | undefined
				const expired = new Promise<false>((resolve) => {
					timer = setTimeout(() => {
						abortReports()
						resolve(false)
					}, budget)
					timer.unref()
				})
				try {
					const flushed = await Promise.race([Promise.resolve(client.flush(budget)).catch(() => false), expired])
					if (!flushed || reportRequests().length > 0) abortReports()
					if (reportRequests().length > 0) {
						await Promise.race([Promise.allSettled(reportRequests().map((request) => request.done)), expired])
					}
					return (
						flushed &&
						outcomes
							.filter((outcome) => !outcome.runCounts)
							.every((outcome) => outcome.complete && outcome.succeeded) &&
						reportRequests().length === 0
					)
				} catch {
					abortReports()
					return false
				} finally {
					if (timer !== undefined) clearTimeout(timer)
					flushDeadline = undefined
					outcomes = []
				}
			},
			inFlightRequests() {
				return inFlight.size
			},
		}
	} catch {
		return {
			send() {},
			sendFeedback: async () => "failed",
			flush: async () => false,
			inFlightRequests: () => 0,
		}
	}
}
