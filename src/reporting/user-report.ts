import { cleanOrganizationId, cleanSessionId, cleanSystemFacts, type SystemFacts } from "./record.js"
import { scrubSecrets } from "./scrub.js"
import { cleanSessionFacts, cleanTrail, type SessionFacts, type TrailStep } from "./session-trail.js"

export const MAX_NOTE_CHARS = 4000

export type ReportSource = "command" | "card"
export type OfferKind = "tool_failures" | "model_failure" | "bad_rating" | "crash"
export type DiagnosticValue = string | number | boolean

export interface DiagnosticLine {
	key: string
	label: string
	value: DiagnosticValue
}

export interface UserReport {
	readonly at: string
	readonly sessionId?: string
	readonly previousSessionId?: string
	readonly source: ReportSource
	readonly trigger?: OfferKind
	readonly message: string
	readonly diagnostics: readonly DiagnosticLine[]
	readonly organizationId?: string
	readonly system?: SystemFacts
	readonly session?: SessionFacts
	readonly trail?: readonly TrailStep[]
}

export type SendResult = "sent" | "failed" | "denied" | "policy_unknown" | "unavailable"

export interface PreparedNote {
	message: string
	truncated: boolean
}

export type NotePreparation = string | PreparedNote

export function preparedNoteText(prepared: NotePreparation): string {
	return typeof prepared === "string" ? prepared : prepared.message
}

function capNote(value: string): string {
	if (value.length <= MAX_NOTE_CHARS) return value
	// Truncation must not leave an unmatched high surrogate at the end.
	const end = /[\uD800-\uDBFF]/.test(value[MAX_NOTE_CHARS - 1] ?? "") ? MAX_NOTE_CHARS - 1 : MAX_NOTE_CHARS
	return value.slice(0, end)
}

const NOTE_CHECK_TIMEOUT_MS = 30_000

async function checkWithTimeout(check: Promise<string>): Promise<string> {
	let timer: NodeJS.Timeout | undefined
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("The note check timed out")), NOTE_CHECK_TIMEOUT_MS)
		timer.unref()
	})
	try {
		return await Promise.race([check, timeout])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

export async function prepareNote(text: string, redact?: (text: string) => Promise<string>): Promise<PreparedNote> {
	const redactor =
		redact ??
		(async (value: string) => {
			// Keep the reporting core independent of the Pi-facing redaction extension.
			const { redactObjectStringsStrict } = await import("../extensions/pii-redaction/redactor.js")
			return redactObjectStringsStrict(value)
		})
	let truncated = false
	const cap = (value: string): string => {
		const capped = capNote(value)
		if (capped.length !== value.length) truncated = true
		return capped
	}
	// Remove whole key blocks before line-oriented redaction, then settle any
	// replacements that expose another secret or cross the length cap.
	let note = scrubSecrets(cap(text.trim()))
	note = await checkWithTimeout(Promise.resolve().then(() => redactor(note)))
	for (let attempt = 0; attempt < 5; attempt++) {
		const scrubbed = scrubSecrets(cap(note))
		let next = cap(scrubbed)
		if (scrubbed !== next && scrubbed.startsWith(next)) {
			// A cap can split a redaction marker, which the next scrub completes
			// and expands again. Leave the final partial word out instead.
			const boundary = next.lastIndexOf(" ")
			if (boundary >= 0) next = next.slice(0, boundary)
		}
		if (next === note && scrubSecrets(note) === note) return { message: note, truncated }
		note = next
	}
	throw new Error("The note could not be checked for secrets")
}

export function buildUserReport(input: {
	at?: string
	sessionId?: string
	previousSessionId?: string
	source: ReportSource
	trigger?: OfferKind
	message: string
	diagnostics: readonly DiagnosticLine[]
	organizationId?: string
	system?: SystemFacts
	session?: SessionFacts
	trail?: readonly TrailStep[]
}): UserReport {
	const sessionId = cleanSessionId(input.sessionId)
	const previousSessionId = cleanSessionId(input.previousSessionId)
	const organizationId = cleanOrganizationId(input.organizationId)
	const system = cleanSystemFacts(input.system)
	const session = cleanSessionFacts(input.session)
	const trail = cleanTrail(input.trail)
	const diagnostics = input.diagnostics.map((line) => Object.freeze({ ...line }))
	return Object.freeze({
		at: new Date(input.at ?? Date.now()).toISOString(),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(previousSessionId !== undefined ? { previousSessionId } : {}),
		source: input.source,
		...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
		message: input.message,
		diagnostics: Object.freeze(diagnostics),
		...(organizationId !== undefined ? { organizationId } : {}),
		...(system !== undefined ? { system: Object.freeze(system) } : {}),
		...(session !== undefined ? { session: Object.freeze(session) } : {}),
		...(trail !== undefined && trail.length > 0
			? {
					trail: Object.freeze(
						trail.map((step) => Object.freeze({ ...step, values: Object.freeze({ ...step.values }) })),
					),
				}
			: {}),
	})
}

function systemLines(system: SystemFacts | undefined): string[] {
	if (system === undefined) return []
	const lines: string[] = []
	if (system.osRelease !== undefined) lines.push(`Kernel release: ${system.osRelease}`)
	if (system.cpuCount !== undefined) lines.push(`Processors: ${system.cpuCount}`)
	if (system.memoryGb !== undefined) lines.push(`Memory: ${system.memoryGb} GB`)
	const runtime = [system.runtime, system.runtimeVersion].filter((value) => value !== undefined).join(" ")
	if (runtime !== "") lines.push(`Runtime: ${runtime}`)
	if (system.uptimeSeconds !== undefined) lines.push(`Uptime: ${system.uptimeSeconds} s`)
	if (system.rssMb !== undefined) lines.push(`Memory in use: ${system.rssMb} MB`)
	if (system.heapUsedMb !== undefined) lines.push(`Heap in use: ${system.heapUsedMb} MB`)
	if (system.terminalColumns !== undefined && system.terminalRows !== undefined) {
		lines.push(`Terminal: ${system.terminalColumns} x ${system.terminalRows}`)
	}
	return lines
}

function sessionLines(session: SessionFacts | undefined): string[] {
	if (session === undefined) return []
	const lines: string[] = []
	if (session.model !== undefined) lines.push(`Model: ${session.model}`)
	if (session.thirdPartyProvider !== undefined)
		lines.push(`Other provider: ${session.thirdPartyProvider ? "yes" : "no"}`)
	if (session.thinkingLevel !== undefined) lines.push(`Thinking level: ${session.thinkingLevel}`)
	if (session.subagent !== undefined) lines.push(`Subagent: ${session.subagent ? "yes" : "no"}`)
	if (session.turnCount !== undefined) lines.push(`Turns: ${session.turnCount}`)
	if (session.toolCount !== undefined) lines.push(`Tool runs: ${session.toolCount}`)
	if (session.toolFailures !== undefined) lines.push(`Tool failures: ${session.toolFailures}`)
	if (session.compactions !== undefined) lines.push(`Compactions: ${session.compactions}`)
	if (session.contextPercent !== undefined) lines.push(`Context used: ${session.contextPercent}%`)
	return lines
}

function formatTrailStep(step: TrailStep): string {
	const time = new Date(step.at).toISOString().slice(11, 19)
	let text: string
	switch (step.kind) {
		case "turn_started":
			text = "turn started"
			break
		case "run_settled":
			text = `run settled${step.values.aborted === true ? ", aborted" : ""}`
			break
		case "tool": {
			const name = typeof step.values.name === "string" ? ` ${step.values.name}` : ""
			const result = step.values.ok === true ? "ok" : "failed"
			const duration = step.values.durationMs !== undefined ? `, ${step.values.durationMs} ms` : ""
			text = `tool${name} ${result}${duration}`
			break
		}
		case "model_response": {
			const status = step.values.status !== undefined ? ` ${step.values.status}` : ""
			text = `provider answered${status}`
			break
		}
		case "model_changed":
			text = "model changed"
			break
		case "compaction": {
			const reason = step.values.reason !== undefined ? ` (${step.values.reason})` : ""
			const retry = step.values.willRetry === true ? ", will retry" : ""
			text = `compaction${reason}${retry}`
			break
		}
		case "compaction_failed":
			text = "compaction failed"
			break
		case "report": {
			const scope = step.values.scope
			const errorCode = step.values.errorCode
			text = scope !== undefined && errorCode !== undefined ? `report ${scope}: ${errorCode}` : "report"
			break
		}
	}
	return `${time} ${text}`
}

export function formatUserReport(report: UserReport): string[] {
	const system = systemLines(report.system)
	const session = sessionLines(report.session)
	const trail = report.trail ?? []
	return [
		`Reported at: ${report.at}`,
		`Session: ${report.sessionId ?? "not available"}`,
		...(report.organizationId !== undefined ? [`Organization: ${report.organizationId}`] : []),
		...(report.previousSessionId !== undefined ? [`Previous session: ${report.previousSessionId}`] : []),
		`Source: ${report.source}`,
		...(report.trigger !== undefined ? [`Trigger: ${report.trigger}`] : []),
		"",
		"Note:",
		...report.message.split(/\r?\n/),
		"",
		"Diagnostics:",
		...report.diagnostics.map((line) => `${line.label}: ${String(line.value)}`),
		...(system.length > 0 ? ["", "System:", ...system] : []),
		...(session.length > 0 ? ["", "Session so far:", ...session] : []),
		...(trail.length > 0 ? ["", "Recent steps (oldest first):", ...trail.map(formatTrailStep)] : []),
	]
}
