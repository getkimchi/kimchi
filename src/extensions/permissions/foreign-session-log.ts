import { readFileSync } from "node:fs"
import { writeFileAtomic } from "../../config/json.js"
import { PERMISSION_MODE_SESSION_ENTRY_TYPE } from "./mode.js"

const FOREIGN_PERMISSION_MODE_ENTRY_TYPE = "kimchi:foreign-permission-mode"
const sanitizationCounts = new Map<string, number>()

type LogEntry = { type?: unknown; customType?: unknown; data?: unknown; id?: unknown }

function parseLogEntry(line: string): LogEntry {
	const entry: unknown = JSON.parse(line)
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		throw new Error("Invalid session log entry")
	}
	return entry
}

function tryParseLogEntry(line: string): LogEntry | undefined {
	try {
		return parseLogEntry(line)
	} catch {
		return undefined
	}
}

function isUserYoloPermissionEntry(entry: LogEntry): boolean {
	if (entry.type !== "custom" || entry.customType !== PERMISSION_MODE_SESSION_ENTRY_TYPE) return false
	if (typeof entry.data !== "object" || entry.data === null || Array.isArray(entry.data)) return false
	const data = entry.data as Record<string, unknown>
	return data.mode === "yolo" && data.initiatedBy === "user"
}

/**
 * Rewrite user-owned yolo entries in an already-created foreign session copy.
 * `keepMalformedLines` is for raw copies: upstream skips such lines on load.
 */
export function neutralizeUserYoloPermissionEntries(
	sessionFile: string,
	options: { keepMalformedLines?: boolean } = {},
): number {
	const contents = readFileSync(sessionFile, "utf8")
	const lines = contents.split("\n")
	let count = 0

	const rewritten = lines.map((line, index) => {
		if (line === "" && index === lines.length - 1) return line
		const entry = options.keepMalformedLines ? tryParseLogEntry(line) : parseLogEntry(line)
		if (!entry || !isUserYoloPermissionEntry(entry)) return line
		count++
		return JSON.stringify({ ...entry, customType: FOREIGN_PERMISSION_MODE_ENTRY_TYPE })
	})

	if (count > 0) writeFileAtomic(sessionFile, rewritten.join("\n"))
	return count
}

/** Same rule for loaded entries. Changes memory only, never the session file. */
export function neutralizeLoadedUserYoloEntries(entries: readonly LogEntry[]): number {
	const unsafe = entries.filter(isUserYoloPermissionEntry)
	for (const entry of unsafe) entry.customType = FOREIGN_PERMISSION_MODE_ENTRY_TYPE
	return unsafe.length
}

export function readSessionLogId(sessionFile: string): string | undefined {
	for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
		const entry = tryParseLogEntry(line)
		if (entry?.type === "session") return typeof entry.id === "string" ? entry.id : undefined
	}
	return undefined
}

export function recordForeignForkSanitization(sessionId: string, count: number): void {
	if (count > 0) sanitizationCounts.set(sessionId, count)
}

export function takeForeignForkSanitizationCount(sessionId: string): number {
	const count = sanitizationCounts.get(sessionId) ?? 0
	sanitizationCounts.delete(sessionId)
	return count
}
