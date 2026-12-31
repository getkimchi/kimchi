import { rememberedConsoleLines, stopConsoleLineCapture } from "./console-lines.js"
import { describeError, describeErrorText } from "./error-facts.js"
import type { GateState, ReportingGate } from "./gate.js"
import { renderConsoleLines } from "./log-texts.js"
import { appendPending, takePending } from "./pending.js"
import { type Channel, cleanSessionId, cleanTraceId, type ProblemRecord, type ProcessFacts } from "./record.js"
import {
	discardRunCounts,
	noteRunCountsOnlyAttempt,
	noteRunEnded,
	peekRunCounts,
	type RunBucket,
	runCountsOnlyAttemptDue,
	takeRunCounts,
} from "./run-counts.js"
import { endSessionTrail, recordStep, sessionSnapshot } from "./session-trail.js"
import {
	isReason,
	isSite,
	type ReasonOf,
	type ReportClass,
	SITES,
	type SiteId,
	sanitizeValues,
	type ValuesOf,
} from "./sites.js"
import type { DiagnosticValue, SendResult, UserReport } from "./user-report.js"

export interface ReportDestination {
	send(record: ProblemRecord, options?: { withoutOrganization?: boolean }): void
	sendFeedback(report: UserReport, timeoutMs: number): Promise<"sent" | "sent_conversation_unsure" | "failed">
	sendRunCounts?(buckets: readonly RunBucket[]): Promise<boolean>
	flush(timeoutMs: number): Promise<boolean>
}

export interface ReportingOptions {
	gate: ReportingGate
	facts: () => ProcessFacts
	pendingDir: string
	runCountsDir: string
	release: string
	channel: Channel
	/** Loaded on the first send, so a run without problems never pays for it. */
	loadDestination: (canSend: () => boolean) => Promise<ReportDestination>
	now?: () => number
	/** Starts a background process that sends the waiting reports. Called at most once per process, right after a record is written for a dying process. */
	startSender?: () => void
}

interface ProblemBase<S extends SiteId> {
	sessionId?: string
	site: S
	reason: ReasonOf<S>
	class: ReportClass
	traceId?: string
	/** Gate revision captured when the observed request began. */
	epoch?: number
	values?: ValuesOf<S>
}

export type Problem<S extends SiteId> = ProblemBase<S> &
	({ error?: unknown; errorText?: never } | { error?: never; errorText: { stack: string; message?: string } })

export interface ReportProblemOptions {
	/** Write synchronously for a process that will not get another flush. */
	persist?: boolean
}

interface PairState {
	site: SiteId
	reason: string
	class: ReportClass
	repeats: number
	count: number
	revision: number
	values: ProblemRecord["values"]
	session: ProblemRecord["session"]
	lastTraceId?: string
}

interface SessionState {
	pairs: Map<string, PairState>
	lastTraceId?: string
}

interface HeldReport {
	account: string | undefined
	record: ProblemRecord
}

interface Runtime {
	options: ReportingOptions
	chain: Promise<void>
	waitingChain: Promise<void>
	waitingStarted: boolean
	queued: number
	reportsQueued: boolean
	destination?: { destination: ReportDestination; revision: number }
}

const HELD_LIMIT = 50
const PAIRS_PER_SESSION = 20
const SESSION_LIMIT = 200
const SHARED_SESSION = ""
const RATE_WINDOW_MS = 60_000
const RATE_LIMIT = 100
const COOLDOWN_MS = 5_000
const WAITING_FLUSH_TIMEOUT_MS = 30_000
const RUN_COUNTS_MAX_AGE_MS = 24 * 60 * 60 * 1000

let runtime: Runtime | undefined
let disabled = false
let runCrashed = false
let runHadIssue = false
let sessionRun = false
let senderStarted = false
let exitListenerRegistered = false
let held: HeldReport[] = []
let sessions = new Map<string, SessionState>()
let handledTimes: number[] = []
let lastHandled = new Map<string, number>()
let unsubscribeGate: (() => void) | undefined
const firstIssueListeners = new Set<
	(report: {
		sessionId?: string
		site: SiteId
		reason: string
		values: Readonly<Record<string, DiagnosticValue>>
	}) => void
>()
const dropped = { undeclaredValues: 0, overCap: 0, rateLimited: 0 }

function clock(options = runtime?.options): number {
	try {
		return options?.now?.() ?? Date.now()
	} catch {
		return Date.now()
	}
}

export function isReportingConfigured(): boolean {
	return !disabled && runtime !== undefined
}

export function reportingGateState(): GateState {
	const active = runtime
	if (disabled || !active) return "denied"
	try {
		return active.options.gate.state()
	} catch {
		return "denied"
	}
}

export function userReportGateState(): GateState {
	const active = runtime
	if (disabled || !active) return "denied"
	try {
		return active.options.gate.userReportState()
	} catch {
		return "denied"
	}
}

export function onFirstIssue(
	listener: (report: {
		sessionId?: string
		site: SiteId
		reason: string
		values: Readonly<Record<string, DiagnosticValue>>
	}) => void,
): () => void {
	firstIssueListeners.add(listener)
	return () => firstIssueListeners.delete(listener)
}

function deniedUserReportResult(state: GateState): SendResult {
	return state === "unknown" ? "policy_unknown" : "denied"
}

export async function sendUserReport(report: UserReport, timeoutMs?: number): Promise<SendResult> {
	const active = runtime
	if (disabled || !active) return "unavailable"
	try {
		const initialState = userReportGateState()
		if (initialState !== "allowed") return deniedUserReportResult(initialState)
		const revision = active.options.gate.revision()
		const canSend = () => {
			try {
				return (
					runtime === active &&
					active.options.gate.userReportState() === "allowed" &&
					active.options.gate.revision() === revision
				)
			} catch {
				return false
			}
		}
		// This destination is deliberately never shared with automatic reporting or pending storage.
		const destination = await active.options.loadDestination(canSend)
		if (!canSend()) {
			const state = userReportGateState()
			return state === "allowed" ? "failed" : deniedUserReportResult(state)
		}
		return await destination.sendFeedback(report, timeoutMs ?? (report.conversation === undefined ? 8000 : 65_000))
	} catch {
		return "failed"
	}
}

export function markRunCrashed(): void {
	runCrashed = true
}

/** Mark a terminal, ACP, print, JSON, or RPC session run for exit counting. */
export function markSessionRun(): void {
	sessionRun = true
}

function recordRunAtExit(): void {
	try {
		const active = runtime
		if (!active || !sessionRun || disabled || active.options.gate.state() !== "allowed") return
		const outcome = runCrashed ? "crashed" : runHadIssue ? "errored" : "exited"
		noteRunEnded(
			active.options.runCountsDir,
			active.options.gate.account(),
			{ release: active.options.release, channel: active.options.channel, outcome },
			clock(active.options),
		)
	} catch {
		// Run counting must never affect process exit.
	}
}

/** Invokes the process-exit path without ending the test runner. */
export function recordRunAtExitForTests(): void {
	recordRunAtExit()
}

function withFacts(record: ProblemRecord, options: ReportingOptions): ProblemRecord {
	if (record.facts !== undefined) return record
	try {
		return { ...record, facts: options.facts() }
	} catch {
		return record
	}
}

function hold(record: ProblemRecord, account: string | undefined): void {
	if (held.length < HELD_LIMIT) held.push({ account, record })
}

function canRouteHandled(record: ProblemRecord, options?: ReportingOptions): boolean {
	if (record.class !== "handled") return true
	const now = clock(options)
	handledTimes = handledTimes.filter((time) => time > now - RATE_WINDOW_MS)
	if (handledTimes.length >= RATE_LIMIT) {
		dropped.rateLimited++
		return false
	}
	if (record.repeatCount !== undefined) {
		handledTimes.push(now)
		return true
	}

	const key = `${record.site}:${record.reason}:${JSON.stringify(record.values)}`
	const last = lastHandled.get(key)
	if (last !== undefined && now - last < COOLDOWN_MS) {
		dropped.rateLimited++
		return false
	}
	for (const [candidate, time] of lastHandled) {
		if (time <= now - COOLDOWN_MS) lastHandled.delete(candidate)
	}
	lastHandled.set(key, now)
	handledTimes.push(now)
	return true
}

async function destinationFor(active: Runtime, revision: number): Promise<ReportDestination | undefined> {
	let activeDestination = active.destination
	if (!activeDestination || activeDestination.revision !== revision) {
		let destination: ReportDestination
		try {
			destination = await active.options.loadDestination(
				() => active.options.gate.state() === "allowed" && active.options.gate.revision() === revision,
			)
		} catch {
			return undefined
		}
		activeDestination = { destination, revision }
	}
	active.destination = activeDestination
	return activeDestination.destination
}

async function dispatch(
	runtimeForRecord: Runtime,
	record: ProblemRecord,
	revision: number,
	withoutOrganization = false,
): Promise<boolean> {
	try {
		if (
			runtime !== runtimeForRecord ||
			runtimeForRecord.options.gate.state() !== "allowed" ||
			runtimeForRecord.options.gate.revision() !== revision
		)
			return false
		const destination = await destinationFor(runtimeForRecord, revision)
		if (destination === undefined) return false
		if (
			runtime !== runtimeForRecord ||
			runtimeForRecord.options.gate.state() !== "allowed" ||
			runtimeForRecord.options.gate.revision() !== revision
		)
			return false
		try {
			await destination.send(record, withoutOrganization ? { withoutOrganization: true } : undefined)
			return true
		} catch {
			// A broken destination is retried from construction on the next record.
			if (runtimeForRecord.destination?.destination === destination) runtimeForRecord.destination = undefined
			return false
		}
	} catch {
		// A failed report is intentionally unrecoverable.
		return false
	}
}

function queue(runtimeForRecord: Runtime, record: ProblemRecord, withoutOrganization = false): Promise<boolean> {
	const revision = runtimeForRecord.options.gate.revision()
	const ready = withFacts(record, runtimeForRecord.options)
	runtimeForRecord.reportsQueued = true
	runtimeForRecord.queued++
	const result = runtimeForRecord.chain
		.catch(() => {})
		.then(() => dispatch(runtimeForRecord, ready, revision, withoutOrganization))
	runtimeForRecord.chain = result
		.then(
			() => {},
			() => {},
		)
		.finally(() => {
			runtimeForRecord.queued--
		})
	return result.catch(() => false)
}

function persistRecord(active: Runtime, record: ProblemRecord): void {
	appendPending(
		active.options.pendingDir,
		[{ account: active.options.gate.account(), record: withFacts(record, active.options) }],
		clock(active.options),
	)
}

function startSenderOnce(active: Runtime): void {
	if (senderStarted) return
	senderStarted = true
	try {
		active.options.startSender?.()
	} catch {
		// The record is on disk; a later start sends it.
	}
}

function route(record: ProblemRecord, persist = false): void {
	if (disabled) return
	const active = runtime
	if (active?.options.gate.state() === "denied" || !canRouteHandled(record)) return
	if (!active) {
		hold(record, undefined)
		return
	}
	switch (active.options.gate.state()) {
		case "allowed":
			if (record.class === "issue") runHadIssue = true
			if (persist) {
				persistRecord(active, record)
				startSenderOnce(active)
			} else queue(active, record)
			break
		case "unknown":
			if (persist) {
				persistRecord(active, record)
				startSenderOnce(active)
			} else hold(record, active.options.gate.account())
			break
		case "denied":
			break
	}
}

function gateChanged(changedRuntime: Runtime): void {
	if (runtime !== changedRuntime) return
	try {
		switch (changedRuntime.options.gate.state()) {
			case "allowed": {
				const account = changedRuntime.options.gate.account()
				const waiting = held
				held = []
				for (const entry of waiting) {
					if (entry.account === account) {
						if (entry.record.class === "issue") runHadIssue = true
						queue(changedRuntime, entry.record)
					}
				}
				if (changedRuntime.waitingStarted) void sendWaitingReports()
				break
			}
			case "denied": {
				if (!changedRuntime.options.gate.policyKnown()) break
				const account = changedRuntime.options.gate.account()
				held = held.filter((entry) => entry.account !== account)
				// One take returns at most 20 reports and re-homes the others, so repeat until none is left.
				for (let round = 0; round < 50; round++) {
					const batch = takePending(changedRuntime.options.pendingDir, account, clock(changedRuntime.options))
					batch.done(true)
					if (batch.entries.length === 0) break
				}
				discardRunCounts(changedRuntime.options.runCountsDir, account, clock(changedRuntime.options))
				break
			}
			case "unknown":
				break
		}
	} catch {
		// Policy changes must not surface through reporting.
	}
}

export function initReporting(options: ReportingOptions): void {
	try {
		disabled = false
		try {
			unsubscribeGate?.()
		} catch {
			// The previous gate is already unreachable.
		}
		try {
			runtime?.options.gate.dispose()
		} catch {
			// The previous gate is already unreachable.
		}
		const next: Runtime = {
			options,
			chain: Promise.resolve(),
			waitingChain: Promise.resolve(),
			waitingStarted: false,
			queued: 0,
			reportsQueued: false,
		}
		runtime = next
		if (!exitListenerRegistered) {
			process.once("exit", recordRunAtExit)
			exitListenerRegistered = true
		}
		for (const entry of held) {
			if (entry.account === undefined) entry.account = options.gate.account()
		}
		unsubscribeGate = options.gate.onChange(() => gateChanged(next))
		gateChanged(next)
	} catch {
		disableReporting()
	}
}

function sessionFor(id: string): SessionState {
	const existing = sessions.get(id)
	if (existing) {
		sessions.delete(id)
		sessions.set(id, existing)
		return existing
	}
	if (sessions.size >= SESSION_LIMIT) {
		const oldest = sessions.keys().next().value
		if (typeof oldest === "string") sessions.delete(oldest)
	}
	const created: SessionState = { pairs: new Map() }
	sessions.set(id, created)
	return created
}

export interface SessionReportSummary {
	site: SiteId
	reason: string
	class: ReportClass
	count: number
}

export function getSessionReports(sessionId: string): readonly SessionReportSummary[] {
	const cleaned = cleanSessionId(sessionId)
	const session = sessions.get(cleaned ?? SHARED_SESSION)
	if (!session) return []
	return [...session.pairs.values()].map((pair) => ({
		site: pair.site,
		reason: pair.reason,
		class: pair.class,
		count: pair.count,
	}))
}

export function getLastTraceId(sessionId: string): string | undefined {
	const cleaned = cleanSessionId(sessionId)
	return sessions.get(cleaned ?? SHARED_SESSION)?.lastTraceId
}

export function reportProblem<S extends SiteId>(problem: Problem<S>, options: ReportProblemOptions = {}): void {
	try {
		if (disabled || runtime?.options.gate.state() === "denied") return
		if (problem.epoch !== undefined && problem.epoch !== reportingEpoch()) return
		if (!isSite(problem.site) || !isReason(problem.site, problem.reason)) return
		if (problem.class !== "issue" && problem.class !== "handled") return
		const sessionId = cleanSessionId(problem.sessionId)
		const traceId = cleanTraceId(problem.traceId)
		const sanitized = sanitizeValues(problem.site, problem.values)
		const snapshot = sessionSnapshot(sessionId)
		dropped.undeclaredValues += sanitized.dropped
		const distinct = SITES[problem.site].distinctBy.map((key) => sanitized.values[key])
		if (problem.site !== "crash") {
			const sessionKey = sessionId ?? SHARED_SESSION
			const session = sessionFor(sessionKey)
			if (traceId !== undefined) session.lastTraceId = traceId
			const key = JSON.stringify([problem.site, problem.reason, problem.class, distinct])
			const existing = session.pairs.get(key)
			if (existing) {
				existing.values = sanitized.values
				existing.session = snapshot.session
				if (traceId !== undefined) existing.lastTraceId = traceId
				existing.repeats++
				existing.count++
				return
			}
			if (session.pairs.size >= PAIRS_PER_SESSION) {
				dropped.overCap++
				return
			}
			session.pairs.set(key, {
				site: problem.site,
				reason: problem.reason,
				class: problem.class,
				repeats: 0,
				count: 1,
				revision: reportingEpoch(),
				values: sanitized.values,
				session: snapshot.session,
				lastTraceId: traceId,
			})
		}

		const error =
			problem.errorText !== undefined
				? describeErrorText(problem.errorText.stack, undefined, problem.errorText.message)
				: problem.error !== undefined
					? describeError(problem.error)
					: undefined
		const logs = problem.class === "issue" ? renderConsoleLines(rememberedConsoleLines()) : undefined
		const record: ProblemRecord = {
			v: 1,
			at: new Date(clock()).toISOString(),
			site: problem.site,
			reason: problem.reason,
			class: problem.class,
			...(sessionId !== undefined ? { sessionId } : {}),
			...(traceId !== undefined ? { traceId } : {}),
			values: sanitized.values,
			...(error !== undefined ? { error } : {}),
			...(snapshot.session !== undefined ? { session: snapshot.session } : {}),
			...(problem.class === "issue" && snapshot.trail !== undefined && snapshot.trail.length > 0
				? { trail: snapshot.trail }
				: {}),
			...(logs !== undefined ? { logLines: logs.logLines, unmatchedLogLines: logs.unmatchedLogLines } : {}),
		}
		route(record, options.persist === true)
		recordStep(sessionId, "report", { scope: problem.site, errorCode: problem.reason })
		if (problem.class === "issue" && reportingGateState() === "allowed") {
			for (const listener of [...firstIssueListeners]) {
				try {
					listener({
						...(sessionId !== undefined ? { sessionId } : {}),
						site: problem.site,
						reason: problem.reason,
						values: sanitized.values,
					})
				} catch {
					// A card listener must never affect the failure it observes.
				}
			}
		}
	} catch {
		// Reporting must never change the run it observes.
	}
}

export function endReportingSession(sessionId: string): void {
	try {
		const cleaned = cleanSessionId(sessionId)
		const key = cleaned ?? SHARED_SESSION
		const session = sessions.get(key)
		if (!session) return
		sessions.delete(key)
		sessions.set(key, session)
		for (const pair of session.pairs.values()) {
			if (pair.repeats > 0 && pair.revision === reportingEpoch()) {
				route({
					v: 1,
					at: new Date(clock()).toISOString(),
					site: pair.site,
					reason: pair.reason,
					class: "handled",
					...(cleaned !== undefined ? { sessionId: cleaned } : {}),
					...(pair.lastTraceId !== undefined ? { traceId: pair.lastTraceId } : {}),
					values: pair.values,
					...(pair.session !== undefined ? { session: pair.session } : {}),
					repeatCount: pair.repeats,
				})
			}
			// Resumed subagents keep deduplication state after their run shutdown.
			pair.repeats = 0
		}
	} catch {
		// Reporting must never delay or break session shutdown.
	} finally {
		endSessionTrail(sessionId)
	}
}

/** A dark build discards reports instead of retaining process state for them. */
export function disableReporting(): void {
	disabled = true
	stopConsoleLineCapture()
	held = []
	try {
		unsubscribeGate?.()
	} catch {
		// The gate is already unreachable.
	}
	unsubscribeGate = undefined
	try {
		runtime?.options.gate.dispose()
	} catch {
		// The gate is already unreachable.
	}
	runtime = undefined
	sessions = new Map()
}

export function reportingEpoch(): number {
	try {
		return runtime?.options.gate.revision() ?? -1
	} catch {
		return -1
	}
}

export async function flushReporting(timeoutMs = 2000): Promise<boolean> {
	try {
		const active = runtime
		if (!active) return false
		endReportingSession(SHARED_SESSION)
		const state = active.options.gate.state()
		if (state === "unknown" && held.length > 0) {
			const pending = held.map((entry) => ({
				account: entry.account ?? active.options.gate.account(),
				record: withFacts(entry.record, active.options),
			}))
			appendPending(active.options.pendingDir, pending, clock(active.options))
			held = []
		}
		if (state !== "allowed") return false
		if (active.queued === 0 && (!active.reportsQueued || active.destination === undefined)) return true

		const started = Date.now()
		const work = (async () => {
			await active.chain
			if (runtime !== active) return false
			if (!active.destination) return false
			return active.destination.destination.flush(Math.max(0, timeoutMs - (Date.now() - started)))
		})().catch(() => false)
		let timer: NodeJS.Timeout | undefined
		try {
			return await Promise.race([
				work,
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
					timer.unref()
				}),
			])
		} finally {
			if (timer) clearTimeout(timer)
		}
	} catch {
		// Flushing is best-effort and always fulfills.
		return false
	}
}

async function deliverWaiting(active: Runtime, timeoutMs: number, includeRunCounts: boolean): Promise<void> {
	if (runtime !== active || active.options.gate.state() !== "allowed") return
	const account = active.options.gate.account()
	const taken = takePending(active.options.pendingDir, account, clock(active.options), { anonymous: true })
	let delivered = false
	let timer: NodeJS.Timeout | undefined
	try {
		const dispatched = taken.entries.map((entry) => queue(active, entry.record, entry.account === ""))
		const work = (async () => {
			const sent = await Promise.all(dispatched)
			if (!sent.every(Boolean) || runtime !== active || active.options.gate.state() !== "allowed") return false
			if (!includeRunCounts && dispatched.length === 0) return true
			if (includeRunCounts) {
				const now = clock(active.options)
				const waitingCounts = peekRunCounts(active.options.runCountsDir, account, now)
				const countsOnly = dispatched.length === 0
				const shouldAttempt =
					waitingCounts.complete &&
					(!countsOnly ||
						(waitingCounts.oldestAgeMs > RUN_COUNTS_MAX_AGE_MS &&
							runCountsOnlyAttemptDue(active.options.runCountsDir, account, now)))
				if (shouldAttempt) {
					if (countsOnly) noteRunCountsOnlyAttempt(active.options.runCountsDir, account, now)
					const revision = active.options.gate.revision()
					const destination = await destinationFor(active, revision)
					if (
						destination === undefined ||
						runtime !== active ||
						active.options.gate.state() !== "allowed" ||
						active.options.gate.revision() !== revision
					)
						return false
					const sendRunCounts = destination.sendRunCounts
					if (sendRunCounts) {
						// The peek just cleaned the folder; take the same complete buckets without cleaning again.
						const counts = takeRunCounts(active.options.runCountsDir, account, clock(active.options), false)
						const outcome = Promise.resolve()
							.then(() => sendRunCounts.call(destination, counts.buckets))
							.catch(() => false)
						void outcome.then(
							(succeeded) => counts.done(succeeded),
							() => counts.done(false),
						)
					}
				}
				// Run-count sends have their own delivery promise and never require an exit flush.
				if (countsOnly) return true
			}
			if (runtime !== active || active.options.gate.state() !== "allowed" || !active.destination) return false
			// A background timeout must not abort requests queued by the active session.
			return active.destination.destination.flush(WAITING_FLUSH_TIMEOUT_MS)
		})().catch(() => false)
		const expired = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs))
			timer.unref()
		})
		delivered = await Promise.race([work, expired])
	} catch {
		// Any uncertainty leaves the claims available for a later session.
	} finally {
		if (timer !== undefined) clearTimeout(timer)
		taken.done(delivered)
	}
}

/** Start sending files left by earlier processes. Calls before this never claim waiting files. */
export function sendWaitingReports(timeoutMs = 2000, options: { runCounts?: boolean } = {}): Promise<void> {
	const active = runtime
	if (!active || disabled) return Promise.resolve()
	active.waitingStarted = true
	active.waitingChain = active.waitingChain
		.catch(() => {})
		.then(() => deliverWaiting(active, timeoutMs, options.runCounts !== false))
		.catch(() => {})
	return active.waitingChain
}

export function droppedReportCounts(): Readonly<{
	undeclaredValues: number
	overCap: number
	rateLimited: number
}> {
	return { ...dropped }
}

export function resetReportingForTests(): void {
	disableReporting()
	disabled = false
	firstIssueListeners.clear()
	handledTimes = []
	lastHandled = new Map()
	dropped.undeclaredValues = 0
	dropped.overCap = 0
	dropped.rateLimited = 0
	runCrashed = false
	runHadIssue = false
	sessionRun = false
	senderStarted = false
}
