import { cleanSessionId } from "./record.js"
import { scrubSecrets } from "./scrub.js"

export const MAX_NOTE_CHARS = 4000

export type ReportSource = "command" | "card"
export type OfferKind = "tool_failures" | "model_failure" | "bad_rating" | "crash"
export type DiagnosticValue = string | number | boolean

export interface DiagnosticLine {
	key: string
	label: string
	value: DiagnosticValue
}

export interface ReportConversation {
	readonly text: string
	readonly bytes: number
	readonly entries: number
	readonly leftOut: number
	readonly tooOld: number
	readonly redactions: number
}

export interface UserReport {
	readonly at: string
	readonly sessionId?: string
	readonly previousSessionId?: string
	readonly source: ReportSource
	readonly trigger?: OfferKind
	readonly message: string
	readonly diagnostics: readonly DiagnosticLine[]
	readonly conversation?: ReportConversation
}

export type SendResult = "sent" | "sent_conversation_unsure" | "failed" | "denied" | "policy_unknown" | "unavailable"

function capNote(value: string): string {
	if (value.length <= MAX_NOTE_CHARS) return value
	// Truncation must not leave an unmatched high surrogate at the end.
	const end = /[\uD800-\uDBFF]/.test(value[MAX_NOTE_CHARS - 1] ?? "") ? MAX_NOTE_CHARS - 1 : MAX_NOTE_CHARS
	return value.slice(0, end)
}

export async function prepareNote(text: string, redact?: (text: string) => Promise<string>): Promise<string> {
	const redactor =
		redact ??
		(async (value: string) => {
			// Keep the reporting core independent of the Pi-facing redaction extension.
			const { redactObjectStringsMostPrivate } = await import("../extensions/pii-redaction/redactor.js")
			return redactObjectStringsMostPrivate(value)
		})
	// Remove whole key blocks before line-oriented redaction, then settle any
	// replacements that expose another secret or cross the length cap.
	let note = scrubSecrets(capNote(text.trim()))
	note = await redactor(note)
	for (let attempt = 0; attempt < 5; attempt++) {
		const scrubbed = scrubSecrets(capNote(note))
		let next = capNote(scrubbed)
		if (scrubbed !== next && scrubbed.startsWith(next)) {
			// A cap can split a redaction marker, which the next scrub completes
			// and expands again. Leave the final partial word out instead.
			const boundary = next.lastIndexOf(" ")
			if (boundary >= 0) next = next.slice(0, boundary)
		}
		if (next === note && scrubSecrets(note) === note) return note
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
	conversation?: ReportConversation
}): UserReport {
	const sessionId = cleanSessionId(input.sessionId)
	const previousSessionId = cleanSessionId(input.previousSessionId)
	const diagnostics = input.diagnostics.map((line) => Object.freeze({ ...line }))
	return Object.freeze({
		at: new Date(input.at ?? Date.now()).toISOString(),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(previousSessionId !== undefined ? { previousSessionId } : {}),
		source: input.source,
		...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
		message: input.message,
		diagnostics: Object.freeze(diagnostics),
		...(input.conversation !== undefined ? { conversation: Object.freeze({ ...input.conversation }) } : {}),
	})
}

function conversationSize(bytes: number): string {
	return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function conversationLines(report: UserReport): string[] {
	const conversation = report.conversation
	if (conversation === undefined) return ["Conversation: not included"]
	const lines = [
		`Conversation: included, ${conversation.entries} ${conversation.entries === 1 ? "entry" : "entries"}, ${conversationSize(conversation.bytes)}, ${conversation.redactions} ${conversation.redactions === 1 ? "value" : "values"} redacted`,
	]
	const leftOut = [
		...(conversation.leftOut > 0
			? [`${conversation.leftOut} internal ${conversation.leftOut === 1 ? "record" : "records"}`]
			: []),
		...(conversation.tooOld > 0
			? [`${conversation.tooOld} oldest ${conversation.tooOld === 1 ? "entry" : "entries"} over the size limit`]
			: []),
	]
	if (leftOut.length > 0) lines.push(`Left out: ${leftOut.join(", ")}`)
	return lines
}

export function formatUserReport(report: UserReport): string[] {
	return [
		`Reported at: ${report.at}`,
		`Session: ${report.sessionId ?? "not available"}`,
		...(report.previousSessionId !== undefined ? [`Previous session: ${report.previousSessionId}`] : []),
		`Source: ${report.source}`,
		...(report.trigger !== undefined ? [`Trigger: ${report.trigger}`] : []),
		"",
		"Note:",
		...report.message.split(/\r?\n/),
		"",
		"Diagnostics:",
		...report.diagnostics.map((line) => `${line.label}: ${String(line.value)}`),
		"",
		...conversationLines(report),
	]
}
