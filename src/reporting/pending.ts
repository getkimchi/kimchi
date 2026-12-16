import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { writeJson } from "../config/json.js"
import { type ProblemRecord, parseRecord } from "./record.js"

export const MAX_PENDING = 20
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const MAX_FILE_BYTES = 256 * 1024
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000

function isCurrent(record: ProblemRecord, now: number): boolean {
	const at = Date.parse(record.at)
	return at >= now - PENDING_MAX_AGE_MS && at <= now + MAX_FUTURE_MS
}

function readRecords(path: string, now: number): ProblemRecord[] {
	try {
		if (statSync(path).size > MAX_FILE_BYTES) {
			rmSync(path, { force: true })
			return []
		}
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"))
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return []
		const file = parsed as Record<string, unknown>
		if (file.v !== 1 || !Array.isArray(file.reports)) return []
		const records: ProblemRecord[] = []
		for (const raw of file.reports) {
			const record = parseRecord(raw)
			if (record && isCurrent(record, now)) records.push(record)
		}
		return records
	} catch {
		return []
	}
}

export function appendPending(path: string, records: readonly ProblemRecord[], now: number = Date.now()): void {
	if (records.length === 0) return
	try {
		const all = readRecords(path, now)
		for (const raw of records) {
			const record = parseRecord(raw)
			if (record && isCurrent(record, now)) all.push(record)
		}
		if (all.length === 0) return
		writeJson(path, { v: 1, reports: all.slice(-MAX_PENDING) })
	} catch {
		// Reporting storage must never affect the process that produced the report.
	}
}

export function takePending(path: string, now: number = Date.now()): ProblemRecord[] {
	let claim: string
	try {
		claim = `${path}.${process.pid}.${randomUUID()}.claim`
		if (statSync(path).size > MAX_FILE_BYTES) {
			rmSync(path, { force: true })
			return []
		}
		// Renaming gives exactly one process ownership of these reports.
		renameSync(path, claim)
	} catch {
		return []
	}
	try {
		return readRecords(claim, now)
	} finally {
		try {
			rmSync(claim, { force: true })
		} catch {
			// The claim is already unusable by other reporters.
		}
	}
}

export function clearPending(path: string): void {
	try {
		rmSync(path, { force: true })
	} catch {
		// Reporting storage must never affect the process that produced the report.
	}
}
