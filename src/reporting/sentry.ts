import { appendFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import {
	createTransport,
	type Event,
	type Log,
	logger,
	Scope,
	SDK_VERSION,
	type TransportMakeRequestResponse,
} from "@sentry/core"
import { ServerRuntimeClient } from "@sentry/core/server"
import { cleanSessionId, cleanTraceId, type ProblemRecord, recordMessage } from "./record.js"
import type { ReportDestination } from "./report.js"
import { scrubSecrets, scrubText, toBasename } from "./scrub.js"
import { isCatalogId, SITES } from "./sites.js"
import type { DiagnosticValue, UserReport } from "./user-report.js"

export interface SentryDestinationOptions {
	dsn: string
	release: string
	environment: string
	canSend: () => boolean
	/** Writes every request body to this file instead of sending it. Tests and replays only. */
	sinkPath?: string
}

const CATALOG_VALUE_KEYS = new Set(
	Object.values(SITES).flatMap((site) =>
		Object.entries(site.values)
			.filter(([, spec]) => spec.kind === "catalogId")
			.map(([key]) => key),
	),
)
// Sentry derives a location from the sender's address unless it is told never to look at it.
const SENTRY_SDK = { name: "kimchi.harness", version: SDK_VERSION, settings: { infer_ip: "never" as const } }
const CONVERSATION_FILENAME = "session.jsonl"

const KNOWN_ATTRIBUTES = new Set([
	"scope",
	"errorCode",
	"sessionId",
	"previousSessionId",
	"traceId",
	"reportSource",
	"trigger",
	"sessionLogsIncluded",
	"runMode",
	"os",
	"arch",
	"acpClient",
	"errorType",
	"nodeErrorCode",
	"harnessVersion",
	"eventType",
	"repeatCount",
	"release",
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
	for (const [key, value] of Object.entries(record.values)) attributes[key] = value
	if (record.error?.type !== undefined) attributes.errorType = record.error.type
	if (record.error?.code !== undefined) attributes.nodeErrorCode = record.error.code
	return attributes
}

export function toEvent(record: ProblemRecord): Event {
	const tags = Object.fromEntries(Object.entries(recordAttributes(record)).map(([key, value]) => [key, String(value)]))
	const error = record.error
	return {
		platform: "node",
		level: "error",
		timestamp: Date.parse(record.at) / 1000,
		...(record.facts?.version !== undefined ? { release: record.facts.version } : {}),
		...(error === undefined
			? { message: recordMessage(record) }
			: {
					exception: {
						values: [
							{
								type: error.type,
								value: error.message ?? error.code ?? "",
								...(error.frames !== undefined
									? {
											stacktrace: {
												frames: [...error.frames].reverse().map((frame) => ({ ...frame })),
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
	}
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
	return {
		type: "feedback",
		level: "info",
		platform: "node",
		timestamp: Date.parse(report.at) / 1000,
		contexts: { feedback: { message: report.message, source: "kimchi-report" } },
		tags,
	}
}

export function toLog(record: ProblemRecord): {
	level: "warn" | "error"
	message: string
	attributes: Record<string, string | number | boolean>
} {
	const status = record.values.httpStatusCode
	const attributes = recordAttributes(record)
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

function cleanAttribute(name: string, value: unknown): string | number | boolean | undefined {
	if (name === "sessionId") return cleanSessionId(value)
	if (name === "traceId") return cleanTraceId(value)
	if (name === "release") return typeof value === "string" ? value : undefined
	if (CATALOG_VALUE_KEYS.has(name)) return isCatalogId(value) ? value : undefined
	if (typeof value === "string") return scrubText(value)
	if (typeof value === "boolean") return value
	if (typeof value === "number" && Number.isFinite(value)) return value
	return undefined
}

function cleanTag(name: string, value: unknown): string | undefined {
	if (name === "sessionId" || name === "previousSessionId") return cleanSessionId(value)
	if (name === "traceId") return cleanTraceId(value)
	if (name === "release") return typeof value === "string" ? value : undefined
	if (CATALOG_VALUE_KEYS.has(name)) return isCatalogId(value) ? value : undefined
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

function cleanContextValue(value: unknown, depth: number): unknown {
	if (typeof value === "string") return scrubText(value)
	if (typeof value === "boolean" || value === null) return value
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined
	if (Array.isArray(value)) {
		if (depth >= 8) return []
		return value.slice(0, 100).map((item) => cleanContextValue(item, depth + 1))
	}
	if (typeof value !== "object" || value === null || depth >= 8) return undefined
	const cleaned: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(value).slice(0, 100)) {
		const clean = cleanContextValue(item, depth + 1)
		if (clean !== undefined) cleaned[key] = clean
	}
	return cleaned
}

function cleanContext<T extends Record<string, unknown>>(context: T): T {
	return cleanContextValue(context, 0) as T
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

export function scrubEvent(event: Event): Event | null {
	try {
		const cleaned: Event = {}
		if (typeof event.event_id === "string") cleaned.event_id = event.event_id
		if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) cleaned.timestamp = event.timestamp
		if (typeof event.platform === "string") cleaned.platform = event.platform
		if (event.level !== undefined) cleaned.level = event.level
		if (typeof event.release === "string") cleaned.release = event.release
		if (typeof event.environment === "string") cleaned.environment = event.environment
		cleaned.sdk = { ...SENTRY_SDK, settings: { ...SENTRY_SDK.settings } }
		if (event.type !== undefined) cleaned.type = event.type
		if (typeof event.message === "string") cleaned.message = scrubText(event.message)
		if (event.exception !== undefined) {
			cleaned.exception = {
				values: (event.exception.values ?? []).map((exception) => ({
					...(typeof exception.type === "string" ? { type: exception.type } : {}),
					...(typeof exception.value === "string" ? { value: scrubText(exception.value) } : {}),
					...(exception.stacktrace !== undefined
						? {
								stacktrace: {
									frames: (exception.stacktrace.frames ?? []).slice(0, 50).map((frame) => ({
										...(typeof frame.filename === "string" ? { filename: toBasename(frame.filename) } : {}),
										...(typeof frame.function === "string" ? { function: frame.function } : {}),
										...(typeof frame.lineno === "number" && Number.isFinite(frame.lineno)
											? { lineno: frame.lineno }
											: {}),
										...(typeof frame.colno === "number" && Number.isFinite(frame.colno) ? { colno: frame.colno } : {}),
									})),
								},
							}
						: {}),
				})),
			}
		}
		if (event.contexts !== undefined) {
			const contexts: NonNullable<Event["contexts"]> = {}
			if (event.contexts.os) contexts.os = cleanContext(event.contexts.os)
			if (event.contexts.device) contexts.device = cleanContext(event.contexts.device)
			if (event.contexts.app) contexts.app = cleanContext(event.contexts.app)
			if (event.contexts.trace) {
				const trace = cleanTraceContext(event.contexts.trace)
				// The SDK type requires span_id, but an invalid span ID must be omitted.
				if (trace !== undefined) contexts.trace = trace as NonNullable<Event["contexts"]>["trace"]
			}
			cleaned.contexts = contexts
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
		const cleaned: Event = {
			type: "feedback",
			sdk: { ...SENTRY_SDK, settings: { ...SENTRY_SDK.settings } },
			contexts: { feedback: { message, source: "kimchi-report" } },
		}
		if (typeof event.event_id === "string") cleaned.event_id = event.event_id
		if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) cleaned.timestamp = event.timestamp
		if (typeof event.platform === "string") cleaned.platform = event.platform
		if (event.level !== undefined) cleaned.level = event.level
		if (typeof event.release === "string") cleaned.release = event.release
		if (typeof event.environment === "string") cleaned.environment = event.environment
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

export function createSentryDestination(options: SentryDestinationOptions): ReportDestination {
	try {
		let activeConversationFeedback = 0
		const client = new ServerRuntimeClient({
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
				createTransport(transportOptions, async (request): Promise<TransportMakeRequestResponse> => {
					try {
						if (!options.canSend()) return {}
						const plainBody = Buffer.from(request.body)
						const hasConversation = activeConversationFeedback > 0
						if (options.sinkPath !== undefined) {
							appendFileSync(options.sinkPath, `${JSON.stringify({ body: plainBody.toString("utf8") })}\n`, {
								mode: 0o600,
							})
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
							signal: AbortSignal.timeout(hasConversation ? 60_000 : 5000),
						})
						return {
							statusCode: response.status,
							headers: {
								"x-sentry-rate-limits": response.headers.get("x-sentry-rate-limits"),
								"retry-after": response.headers.get("retry-after"),
							},
						}
					} catch {
						return {}
					}
				}),
		})
		const scope = new Scope()
		scope.setClient(client)
		client.init()
		return {
			send(record) {
				try {
					if (record.class === "issue") {
						client.captureEvent(toEvent(record), {}, scope)
						return
					}
					const log = toLog(record)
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
							data: JSON.stringify(diagnosticValues(report)),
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
					]
					return await new Promise<"sent" | "sent_conversation_unsure" | "failed">((resolve) => {
						let eventId: string | undefined
						let countsAsConversation = report.conversation !== undefined
						const finish = (result: "sent" | "sent_conversation_unsure" | "failed") => {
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
				try {
					return await client.flush(timeoutMs)
				} catch {
					return false
				}
			},
		}
	} catch {
		return { send() {}, sendFeedback: async () => "failed", flush: async () => false }
	}
}
