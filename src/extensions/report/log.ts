import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import type { ReportLog } from "../../reporting/user-report.js"
import { type ConversationDeps, cleanReportText } from "./conversation.js"

const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_LOG_BYTES = 256 * 1024
const MAX_STRING_CHARS = 200_000
const WRITE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (\d+) (.*)$/
const REDACTION_MARKER_RE = /\[REDACTED-[^\]\r\n]+\]/g

/** The lines this process wrote to the shared log since `sinceMs`, oldest first, without the process id. */
export function readRunLogLines(path: string, pid: number, sinceMs: number): string[] {
	let descriptor: number | undefined
	try {
		descriptor = openSync(path, "r")
		const size = fstatSync(descriptor).size
		const start = Math.max(0, size - MAX_READ_BYTES)
		const buffer = Buffer.alloc(size - start)
		if (buffer.length > 0) readSync(descriptor, buffer, 0, buffer.length, start)
		const text = buffer.toString("utf8")
		const lines = text.split(/\r?\n/)
		if (text.endsWith("\n") || text.endsWith("\r")) lines.pop()
		const kept: string[] = []
		let keep = false
		for (const line of lines) {
			const match = WRITE_PREFIX_RE.exec(line)
			if (match) {
				keep = Number(match[2]) === pid && Date.parse(match[1] ?? "") >= sinceMs
				if (keep) kept.push(`${match[1]} ${match[3]}`)
			} else if (keep) {
				kept.push(line)
			}
		}
		return kept
	} catch {
		return []
	} finally {
		if (descriptor !== undefined) {
			try {
				closeSync(descriptor)
			} catch {
				// Reading a report log never affects the running session.
			}
		}
	}
}

/** Clean the lines and build the log a report can carry; undefined when there is nothing to carry. */
export async function buildReportLog(lines: readonly string[], deps: ConversationDeps): Promise<ReportLog | undefined> {
	if (lines.length === 0) return undefined
	const kept: string[] = []
	let bytes = 0
	let leftOut = 0
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] ?? ""
		const lineBytes = Buffer.byteLength(line, "utf8") + 1
		const budgetBytes = line.length > MAX_STRING_CHARS ? Math.min(lineBytes, MAX_STRING_CHARS) : lineBytes
		if (bytes + budgetBytes > MAX_LOG_BYTES) {
			leftOut = index + 1
			break
		}
		kept.push(line)
		bytes += budgetBytes
	}
	kept.reverse()
	const cleaned = await cleanReportText(kept, deps)
	const text = `${cleaned.join("\n")}\n`
	return Object.freeze({
		text,
		bytes: Buffer.byteLength(text, "utf8"),
		lines: cleaned.length,
		leftOut,
		redactions: text.match(REDACTION_MARKER_RE)?.length ?? 0,
	})
}
