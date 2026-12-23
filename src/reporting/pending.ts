import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeJson } from "../config/json.js"
import { type ProblemRecord, parseRecord } from "./record.js"

export const MAX_PENDING = 20
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const MAX_FILE_BYTES = 256 * 1024
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000
const MAX_CLAIM_AGE_MS = 10 * 60 * 1000
const MAX_TMP_AGE_MS = 60 * 60 * 1000
const ACCOUNT = /^[A-Za-z0-9]{0,128}$/
const REPORT_FILE =
	/^(\d+)-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json(?:\.(\d+)\.claim|(\.claim)?)$/i

export interface PendingEntry {
	account: string
	record: ProblemRecord
}

export interface PendingTake {
	entries: PendingEntry[]
	done(delivered: boolean): void
}

interface ClaimedFile {
	claim: string
	original: string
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

function reportClaimTime(name: string): number | undefined {
	const match = REPORT_FILE.exec(name)
	const value = match?.[2] === undefined ? Number.NaN : Number(match[2])
	return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function originalReportName(name: string): string | undefined {
	const match = REPORT_FILE.exec(name)
	if (!match?.[2] && !match?.[3]) return undefined
	const suffix = match[2] === undefined ? ".claim" : `.${match[2]}.claim`
	return name.slice(0, -suffix.length)
}

function enforceFileLimit(dir: string): void {
	try {
		const files = readdirSync(dir)
			.filter((name) => reportFileTime(name) !== undefined)
			.sort()
		for (const name of files.slice(0, Math.max(0, files.length - MAX_PENDING))) {
			rmSync(join(dir, name), { force: true })
		}
	} catch {
		// Storage cleanup is best-effort.
	}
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
		enforceFileLimit(dir)
	} catch {
		// Reporting storage must never affect the process that produced the report.
	}
}

function cleanup(dir: string, now: number): void {
	try {
		for (const name of readdirSync(dir)) {
			try {
				const path = join(dir, name)
				const timestamp = reportFileTime(name)
				if (timestamp !== undefined && timestamp < now - PENDING_MAX_AGE_MS) {
					rmSync(path, { force: true })
					continue
				}
				if (name.endsWith(".tmp") && statSync(path).mtimeMs < now - MAX_TMP_AGE_MS) {
					rmSync(path, { force: true })
					continue
				}
				if (name.endsWith(".claim")) {
					const originalName = originalReportName(name)
					const claimed = reportClaimTime(name)
					if (originalName !== undefined && (claimed === undefined || claimed < now - MAX_CLAIM_AGE_MS)) {
						// A crashed sender releases its claim; the records are taken again below.
						renameSync(path, join(dir, originalName))
					}
				}
			} catch {
				// Another process may have claimed or removed this file first.
			}
		}
		enforceFileLimit(dir)
	} catch {
		// A missing or unreadable pending directory simply has no work.
	}
}

export function takePending(
	dir: string,
	account: string,
	now: number = Date.now(),
	options: { anonymous?: boolean } = {},
): PendingTake {
	const claims: ClaimedFile[] = []
	const newest: PendingEntry[] = []
	cleanup(dir, now)
	try {
		const names = readdirSync(dir)
			.filter((name) => reportFileTime(name) !== undefined && !name.endsWith(".claim"))
			.sort()
			.reverse()
		for (const name of names) {
			if (newest.length >= MAX_PENDING) break
			const original = join(dir, name)
			const claim = `${original}.${now}.claim`
			try {
				// Renaming gives exactly one process ownership of this file.
				renameSync(original, claim)
			} catch {
				continue
			}
			claims.push({ claim, original })
			const batch = readEntries(claim, now)
			const own: PendingEntry[] = []
			const other: PendingEntry[] = []
			for (const entry of batch) {
				const isOwn = entry.account === account || (options.anonymous === true && entry.account === "")
				;(isOwn ? own : other).push(entry)
			}
			// Foreign reports become independently waitable before this sender finishes.
			if (other.length > 0) appendPending(dir, other, now)
			const queued = new Set<PendingEntry>()
			const retained: PendingEntry[] = []
			for (const entry of [...own].reverse()) {
				if (newest.length < MAX_PENDING) {
					newest.push(entry)
					queued.add(entry)
				} else {
					retained.push(entry)
				}
			}
			// Reports outside this batch retain an independent waiting-file home.
			if (retained.length > 0) appendPending(dir, retained.reverse(), now)
			// Rollback restores only queued entries; all others now have a new home.
			try {
				const reports = own.filter((entry) => queued.has(entry))
				writeJson(claim, {
					v: 1,
					reports: reports.map((entry) => ({ account: entry.account, report: entry.record })),
				})
			} catch {
				// A failed rewrite leaves the original claim safe on disk.
			}
		}
	} catch {
		// Any claims already acquired remain owned by this result.
	}

	let finished = false
	return {
		entries: newest.reverse(),
		done(delivered: boolean): void {
			if (finished) return
			finished = true
			for (const file of claims) {
				try {
					if (delivered) rmSync(file.claim, { force: true })
					else renameSync(file.claim, file.original)
				} catch {
					// A retained claim is recoverable after the ten-minute lease expires.
				}
			}
		},
	}
}
