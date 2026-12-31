import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { writeJson } from "../config/json.js"
import type { Channel } from "./record.js"

export type RunOutcome = "exited" | "errored" | "crashed"

export interface RunBucket {
	/** Start of the hour the runs ended in, ISO time, minutes and seconds zero. */
	hour: string
	release: string
	channel: Channel
	exited: number
	errored: number
	crashed: number
}

interface StoredRun {
	v: 1
	account: string
	hour: string
	release: string
	channel: Channel
	outcome: RunOutcome
}

interface ReadRun {
	run?: StoredRun
	account?: string
}

interface ClaimedFile {
	claim: string
	original: string
}

const HOUR_MS = 60 * 60 * 1000
const MAX_RUN_FILES = 2_000
const RUN_MAX_AGE_MS = 30 * 24 * HOUR_MS
const COUNTS_ONLY_INTERVAL_MS = 24 * HOUR_MS
const MAX_CLAIM_AGE_MS = 10 * 60 * 1000
const MAX_TMP_AGE_MS = HOUR_MS
const ACCOUNT = /^[A-Za-z0-9]{0,128}$/
const VERSION = /^[\w.+-]{1,64}$/
const RUN_FILE =
	/^(\d+)-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json(?:\.(\d+)\.claim|(\.claim)?)$/i
const COUNTS_ATTEMPT_SUFFIX = ".counts-attempt"
const CHANNELS = new Set<Channel>(["release", "canary", "dev", "unknown"])
const OUTCOMES = new Set<RunOutcome>(["exited", "errored", "crashed"])
const STORED_KEYS = "account,channel,hour,outcome,release,v"

function validAccount(value: unknown): value is string {
	return typeof value === "string" && ACCOUNT.test(value)
}

function cleanHour(value: unknown): string | undefined {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined
	const date = new Date(value)
	if (
		date.toISOString() !== value ||
		date.getUTCMinutes() !== 0 ||
		date.getUTCSeconds() !== 0 ||
		date.getUTCMilliseconds() !== 0
	)
		return undefined
	return value
}

function readRun(path: string): ReadRun {
	try {
		if (statSync(path).size > 4 * 1024) return {}
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"))
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
		const file = parsed as Record<string, unknown>
		const account = validAccount(file.account) ? file.account : undefined
		if (
			Object.keys(file).sort().join(",") !== STORED_KEYS ||
			file.v !== 1 ||
			account === undefined ||
			cleanHour(file.hour) === undefined ||
			typeof file.release !== "string" ||
			!VERSION.test(file.release) ||
			typeof file.channel !== "string" ||
			!CHANNELS.has(file.channel as Channel) ||
			typeof file.outcome !== "string" ||
			!OUTCOMES.has(file.outcome as RunOutcome)
		)
			return { account }
		return { account, run: file as unknown as StoredRun }
	} catch {
		return {}
	}
}

function runFileTime(name: string): number | undefined {
	const match = RUN_FILE.exec(name)
	return match ? Number(match[1]) : undefined
}

function runClaimTime(name: string): number | undefined {
	const match = RUN_FILE.exec(name)
	const value = match?.[2] === undefined ? Number.NaN : Number(match[2])
	return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function originalRunName(name: string): string | undefined {
	const match = RUN_FILE.exec(name)
	if (!match?.[2] && !match?.[3]) return undefined
	const suffix = match[2] === undefined ? ".claim" : `.${match[2]}.claim`
	return name.slice(0, -suffix.length)
}

function attemptMarker(dir: string, account: string): string {
	return join(dir, `${account}${COUNTS_ATTEMPT_SUFFIX}`)
}

function readCountsOnlyAttempt(dir: string, account: string): number | undefined {
	try {
		const marker: unknown = JSON.parse(readFileSync(attemptMarker(dir, account), "utf8"))
		if (typeof marker !== "object" || marker === null) return undefined
		const at = (marker as { at?: unknown }).at
		return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 ? at : undefined
	} catch {
		return undefined
	}
}

function enforceFileLimit(dir: string): void {
	try {
		const files = readdirSync(dir)
			.filter((name) => runFileTime(name) !== undefined)
			.sort()
		for (const name of files.slice(0, Math.max(0, files.length - MAX_RUN_FILES))) {
			rmSync(join(dir, name), { force: true })
		}
	} catch {
		// Storage cleanup is best-effort.
	}
}

function cleanup(dir: string, now: number): void {
	try {
		for (const name of readdirSync(dir)) {
			try {
				const path = join(dir, name)
				const timestamp = runFileTime(name)
				if (timestamp !== undefined && timestamp < now - RUN_MAX_AGE_MS) {
					rmSync(path, { force: true })
					continue
				}
				if (name.endsWith(".tmp") && statSync(path).mtimeMs < now - MAX_TMP_AGE_MS) {
					rmSync(path, { force: true })
					continue
				}
				if (name.endsWith(COUNTS_ATTEMPT_SUFFIX)) {
					const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
					const at = typeof parsed === "object" && parsed !== null ? (parsed as { at?: unknown }).at : undefined
					if (typeof at !== "number" || !Number.isSafeInteger(at) || at < now - RUN_MAX_AGE_MS) {
						rmSync(path, { force: true })
					}
					continue
				}
				if (name.endsWith(".claim")) {
					const originalName = originalRunName(name)
					const claimed = runClaimTime(name)
					if (originalName !== undefined && (claimed === undefined || claimed < now - MAX_CLAIM_AGE_MS)) {
						renameSync(path, join(dir, originalName))
					}
				}
			} catch {
				// Another process may have claimed or removed this file first.
			}
		}
		enforceFileLimit(dir)
	} catch {
		// A missing or unreadable run-count directory simply has no work.
	}
}

/** Count one ended run. Synchronous, for use while the process exits. Never throws. */
export function noteRunEnded(
	dir: string,
	account: string,
	run: { release: string; channel: Channel; outcome: RunOutcome },
	now: number = Date.now(),
): void {
	try {
		if (
			!validAccount(account) ||
			!VERSION.test(run.release) ||
			!CHANNELS.has(run.channel) ||
			!OUTCOMES.has(run.outcome)
		)
			return
		const hourDate = new Date(now)
		hourDate.setUTCMinutes(0, 0, 0)
		const stored: StoredRun = {
			v: 1,
			account,
			hour: hourDate.toISOString(),
			release: run.release,
			channel: run.channel,
			outcome: run.outcome,
		}
		mkdirSync(dir, { recursive: true, mode: 0o700 })
		writeJson(join(dir, `${now}-${process.pid}-${randomUUID()}.json`), stored)
		enforceFileLimit(dir)
	} catch {
		// Run counting must never affect the process exit it observes.
	}
}

/** Whether this account has a complete bucket, and the age of its oldest one, without claiming. Never throws. */
export function peekRunCounts(
	dir: string,
	account: string,
	now: number = Date.now(),
): { complete: boolean; oldestAgeMs: number } {
	try {
		cleanup(dir, now)
		const currentHour = Math.floor(now / HOUR_MS) * HOUR_MS
		let oldest = Number.POSITIVE_INFINITY
		for (const name of readdirSync(dir)) {
			if (runFileTime(name) === undefined || name.endsWith(".claim")) continue
			const { run } = readRun(join(dir, name))
			if (run === undefined || run.account !== account) continue
			const hour = Date.parse(run.hour)
			if (hour < currentHour) oldest = Math.min(oldest, hour)
		}
		return Number.isFinite(oldest)
			? { complete: true, oldestAgeMs: Math.max(0, now - oldest) }
			: { complete: false, oldestAgeMs: 0 }
	} catch {
		return { complete: false, oldestAgeMs: 0 }
	}
}

/** Delete this account's waiting run files without touching other accounts. */
export function discardRunCounts(dir: string, account: string, now: number = Date.now()): void {
	try {
		cleanup(dir, now)
		for (const name of readdirSync(dir)) {
			if (runFileTime(name) === undefined || name.endsWith(".claim")) continue
			const original = join(dir, name)
			try {
				if (readRun(original).account !== account) continue
				const claim = `${original}.${now}.claim`
				renameSync(original, claim)
				rmSync(claim, { force: true })
			} catch {
				// Another process may have claimed or removed this file first.
			}
		}
	} catch {
		// Policy cleanup is best-effort.
	}
}

/** Whether a counts-only attempt for this account is more than a day old. */
export function runCountsOnlyAttemptDue(dir: string, account: string, now: number = Date.now()): boolean {
	const attempted = readCountsOnlyAttempt(dir, account)
	return attempted === undefined || attempted < now - COUNTS_ONLY_INTERVAL_MS
}

/** Record every counts-only attempt, successful or not. */
export function noteRunCountsOnlyAttempt(dir: string, account: string, now: number = Date.now()): void {
	try {
		if (!validAccount(account) || !Number.isSafeInteger(now) || now < 0) return
		mkdirSync(dir, { recursive: true, mode: 0o700 })
		writeJson(attemptMarker(dir, account), { at: now })
	} catch {
		// Attempt tracking is best-effort and must not affect reporting.
	}
}

/** Claim the buckets of this account that are complete (their hour is over). Never throws. */
export function takeRunCounts(
	dir: string,
	account: string,
	now: number = Date.now(),
	cleanFiles = true,
): { buckets: RunBucket[]; oldestAgeMs: number; done(delivered: boolean): void } {
	const claims: ClaimedFile[] = []
	const grouped = new Map<string, RunBucket>()
	try {
		if (cleanFiles) cleanup(dir, now)
		const currentHour = Math.floor(now / HOUR_MS) * HOUR_MS
		const names = readdirSync(dir)
			.filter((name) => runFileTime(name) !== undefined && !name.endsWith(".claim"))
			.sort()
		for (const name of names) {
			const original = join(dir, name)
			const claim = `${original}.${now}.claim`
			try {
				const candidate = readRun(original)
				if (
					candidate.account !== account ||
					(candidate.run !== undefined && Date.parse(candidate.run.hour) >= currentHour)
				)
					continue
				// Renaming gives exactly one process ownership of this file.
				renameSync(original, claim)
				const claimed = readRun(claim)
				if (claimed.run === undefined || claimed.account !== account || Date.parse(claimed.run.hour) >= currentHour) {
					if (claimed.account === account && claimed.run === undefined) rmSync(claim, { force: true })
					else renameSync(claim, original)
					continue
				}
				claims.push({ claim, original })
				const run = claimed.run
				const key = JSON.stringify([run.hour, run.release, run.channel])
				let bucket = grouped.get(key)
				if (bucket === undefined) {
					bucket = { hour: run.hour, release: run.release, channel: run.channel, exited: 0, errored: 0, crashed: 0 }
					grouped.set(key, bucket)
				}
				bucket[run.outcome]++
			} catch {
				// A concurrent claimant or an unreadable file leaves no work for this take.
			}
		}
	} catch {
		// Any claims already acquired remain owned by this result.
	}

	const buckets = [...grouped.values()].sort((left, right) => left.hour.localeCompare(right.hour))
	const oldest = buckets.length === 0 ? undefined : Date.parse(buckets[0].hour)
	let finished = false
	return {
		buckets,
		oldestAgeMs: oldest === undefined ? 0 : Math.max(0, now - oldest),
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
