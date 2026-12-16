import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeJson } from "../config/json.js"
import { type ProblemRecord, parseRecord } from "./record.js"

export const MAX_PENDING = 20
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const MAX_FILE_BYTES = 256 * 1024
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000
const MAX_CLAIM_AGE_MS = 60 * 60 * 1000
const ACCOUNT = /^[A-Za-z0-9]{0,128}$/
const REPORT_FILE = /^(\d+)-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json(\.claim)?$/i

export interface PendingEntry {
	account: string
	record: ProblemRecord
}

function isCurrent(record: ProblemRecord, now: number): boolean {
	const at = Date.parse(record.at)
	return at >= now - PENDING_MAX_AGE_MS && at <= now + MAX_FUTURE_MS
}

function validAccount(value: unknown): value is string {
	return typeof value === "string" && ACCOUNT.test(value)
}

function readEntries(path: string, now: number): PendingEntry[] {
	try {
		if (statSync(path).size > MAX_FILE_BYTES) return []
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"))
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return []
		const file = parsed as Record<string, unknown>
		if (file.v !== 1 || !Array.isArray(file.reports)) return []
		const entries: PendingEntry[] = []
		for (const raw of file.reports) {
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue
			const candidate = raw as Record<string, unknown>
			const record = parseRecord(candidate.report)
			if (validAccount(candidate.account) && record && isCurrent(record, now)) {
				entries.push({ account: candidate.account, record })
			}
		}
		return entries
	} catch {
		return []
	}
}

function reportFileTime(name: string): number | undefined {
	const match = REPORT_FILE.exec(name)
	return match ? Number(match[1]) : undefined
}

export function appendPending(dir: string, records: readonly PendingEntry[], now: number = Date.now()): void {
	if (records.length === 0) return
	try {
		const entries: PendingEntry[] = []
		for (const raw of records) {
			const record = parseRecord(raw.record)
			if (validAccount(raw.account) && record && isCurrent(record, now)) {
				entries.push({ account: raw.account, record })
			}
		}
		const reports = entries.slice(-MAX_PENDING).map((entry) => ({ account: entry.account, report: entry.record }))
		while (
			reports.length > 0 &&
			Buffer.byteLength(`${JSON.stringify({ v: 1, reports }, null, 2)}\n`) > MAX_FILE_BYTES
		) {
			reports.shift()
		}
		if (reports.length === 0) return

		mkdirSync(dir, { recursive: true, mode: 0o700 })
		writeJson(join(dir, `${now}-${process.pid}-${randomUUID()}.json`), { v: 1, reports })
		const files = readdirSync(dir)
			.filter((name) => reportFileTime(name) !== undefined && !name.endsWith(".claim"))
			.sort()
		for (const name of files.slice(0, Math.max(0, files.length - MAX_PENDING))) {
			rmSync(join(dir, name), { force: true })
		}
	} catch {
		// Reporting storage must never affect the process that produced the report.
	}
}

export function takePending(dir: string, now: number = Date.now()): PendingEntry[] {
	try {
		for (const name of readdirSync(dir)) {
			const timestamp = reportFileTime(name)
			if (timestamp !== undefined && name.endsWith(".claim") && timestamp < now - MAX_CLAIM_AGE_MS) {
				rmSync(join(dir, name), { force: true })
			}
		}

		const names = readdirSync(dir)
			.filter((name) => reportFileTime(name) !== undefined && !name.endsWith(".claim"))
			.sort()
			.reverse()
		const batches: PendingEntry[][] = []
		for (const name of names) {
			const path = join(dir, name)
			const claim = join(dir, `${name}.claim`)
			try {
				// Renaming gives exactly one process ownership of this file.
				renameSync(path, claim)
			} catch {
				continue
			}
			try {
				batches.push(readEntries(claim, now))
			} finally {
				try {
					rmSync(claim, { force: true })
				} catch {
					// The claim is already unusable by other reporters.
				}
			}
		}

		const newest: PendingEntry[] = []
		for (const batch of batches) {
			for (const entry of [...batch].reverse()) {
				if (newest.length < MAX_PENDING) newest.push(entry)
			}
		}
		return newest.reverse()
	} catch {
		return []
	}
}

export function clearPending(dir: string): void {
	try {
		for (const name of readdirSync(dir)) {
			if (reportFileTime(name) !== undefined) rmSync(join(dir, name), { force: true })
		}
		rmdirSync(dir)
	} catch {
		// Reporting storage must never affect the process that produced the report.
	}
}
