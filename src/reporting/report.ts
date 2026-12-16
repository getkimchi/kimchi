import { describeError, describeErrorText } from "./error-facts.js"
import type { ReportingGate } from "./gate.js"
import { appendPending, clearPending, takePending } from "./pending.js"
import { cleanSessionId, cleanTraceId, type ProblemRecord, type ProcessFacts } from "./record.js"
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

export interface ReportDestination {
	send(record: ProblemRecord): void
	flush(timeoutMs: number): Promise<boolean>
}

export interface ReportingOptions {
	gate: ReportingGate
	facts: () => ProcessFacts
	pendingDir: string
	/** Loaded on the first send, so a run without problems never pays for it. */
	loadDestination: (canSend: () => boolean) => Promise<ReportDestination>
	now?: () => number
}

interface ProblemBase<S extends SiteId> {
	sessionId?: string
	site: S
	reason: ReasonOf<S>
	class: ReportClass
	traceId?: string
	values?: ValuesOf<S>
}

export type Problem<S extends SiteId> = ProblemBase<S> &
	({ error?: unknown; errorText?: never } | { error?: never; errorText: { message: unknown; stack: unknown } })

export interface ReportProblemOptions {
	/** Write synchronously for a process that will not get another flush. */
	persist?: boolean
}

interface PairState {
	site: SiteId
	reason: string
	repeats: number
	lastTraceId?: string
	values: ProblemRecord["values"]
}

interface SessionState {
	pairs: Map<string, PairState>
}

interface HeldReport {
	account: string | undefined
	record: ProblemRecord
}

interface Runtime {
	options: ReportingOptions
	chain: Promise<void>
	queued: number
	destination?: { destination: ReportDestination; revision: number }
}

const HELD_LIMIT = 50
const PAIRS_PER_SESSION = 20
const SESSION_LIMIT = 200
const SHARED_SESSION = ""
const RATE_WINDOW_MS = 60_000
const RATE_LIMIT = 100
const COOLDOWN_MS = 5_000

let runtime: Runtime | undefined
let disabled = false
let held: HeldReport[] = []
let sessions = new Map<string, SessionState>()
let handledTimes: number[] = []
let lastHandled = new Map<string, number>()
let unsubscribeGate: (() => void) | undefined
const dropped = { undeclaredValues: 0, overCap: 0, rateLimited: 0 }

function clock(options = runtime?.options): number {
	try {
		return options?.now?.() ?? Date.now()
	} catch {
		return Date.now()
	}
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

async function dispatch(runtimeForRecord: Runtime, record: ProblemRecord, revision: number): Promise<void> {
	try {
		if (
			runtime !== runtimeForRecord ||
			runtimeForRecord.options.gate.state() !== "allowed" ||
			runtimeForRecord.options.gate.revision() !== revision
		)
			return
		let activeDestination = runtimeForRecord.destination
		if (!activeDestination || activeDestination.revision !== revision) {
			let destination: ReportDestination
			try {
				destination = await runtimeForRecord.options.loadDestination(
					() =>
						runtimeForRecord.options.gate.state() === "allowed" &&
						runtimeForRecord.options.gate.revision() === revision,
				)
			} catch {
				return
			}
			activeDestination = { destination, revision }
		}
		if (
			runtime !== runtimeForRecord ||
			runtimeForRecord.options.gate.state() !== "allowed" ||
			runtimeForRecord.options.gate.revision() !== revision
		)
			return
		runtimeForRecord.destination = activeDestination
		try {
			await activeDestination.destination.send(record)
		} catch {
			// A broken destination is retried from construction on the next record.
			if (runtimeForRecord.destination === activeDestination) runtimeForRecord.destination = undefined
		}
	} catch {
		// A failed report is intentionally unrecoverable.
	}
}

function queue(runtimeForRecord: Runtime, record: ProblemRecord): void {
	const revision = runtimeForRecord.options.gate.revision()
	const ready = withFacts(record, runtimeForRecord.options)
	runtimeForRecord.queued++
	runtimeForRecord.chain = runtimeForRecord.chain
		.catch(() => {})
		.then(() => dispatch(runtimeForRecord, ready, revision))
		.catch(() => {})
		.finally(() => {
			runtimeForRecord.queued--
		})
}

function persistRecord(active: Runtime, record: ProblemRecord): void {
	appendPending(
		active.options.pendingDir,
		[{ account: active.options.gate.account(), record: withFacts(record, active.options) }],
		clock(active.options),
	)
}

function route(record: ProblemRecord, persist = false): void {
	if (disabled || !canRouteHandled(record)) return
	const active = runtime
	if (!active) {
		hold(record, undefined)
		return
	}
	switch (active.options.gate.state()) {
		case "allowed":
			if (persist) persistRecord(active, record)
			else queue(active, record)
			break
		case "unknown":
			if (persist) persistRecord(active, record)
			else hold(record, active.options.gate.account())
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
					if (entry.account === account) queue(changedRuntime, entry.record)
				}
				for (const entry of takePending(changedRuntime.options.pendingDir, clock(changedRuntime.options))) {
					if (entry.account === account) queue(changedRuntime, entry.record)
				}
				break
			}
			case "denied":
				held = []
				clearPending(changedRuntime.options.pendingDir)
				break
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
		const next: Runtime = { options, chain: Promise.resolve(), queued: 0 }
		runtime = next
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

export function reportProblem<S extends SiteId>(problem: Problem<S>, options: ReportProblemOptions = {}): void {
	try {
		if (disabled) return
		if (!isSite(problem.site) || !isReason(problem.site, problem.reason)) return
		if (problem.class !== "issue" && problem.class !== "handled") return
		const sessionId = cleanSessionId(problem.sessionId)
		const traceId = cleanTraceId(problem.traceId)
		const sanitized = sanitizeValues(problem.site, problem.values)
		dropped.undeclaredValues += sanitized.dropped
		const distinct = SITES[problem.site].distinctBy.map((key) => sanitized.values[key])
		const distinctValues = Object.fromEntries(
			SITES[problem.site].distinctBy.flatMap((key) => {
				const value = sanitized.values[key]
				return value === undefined ? [] : [[key, value]]
			}),
		)
		const sessionKey = sessionId ?? SHARED_SESSION
		const session = sessionFor(sessionKey)
		const key = JSON.stringify([problem.site, problem.reason, problem.class, distinct])
		const existing = session.pairs.get(key)
		if (existing) {
			if (traceId !== undefined) existing.lastTraceId = traceId
			existing.repeats++
			return
		}
		if (session.pairs.size >= PAIRS_PER_SESSION) {
			dropped.overCap++
			return
		}
		session.pairs.set(key, {
			site: problem.site,
			reason: problem.reason,
			repeats: 0,
			lastTraceId: traceId,
			values: distinctValues,
		})

		const error =
			problem.errorText !== undefined
				? describeErrorText(problem.errorText.message, problem.errorText.stack)
				: problem.error !== undefined
					? describeError(problem.error)
					: undefined
		route(
			{
				v: 1,
				at: new Date(clock()).toISOString(),
				site: problem.site,
				reason: problem.reason,
				class: problem.class,
				...(sessionId !== undefined ? { sessionId } : {}),
				...(traceId !== undefined ? { traceId } : {}),
				values: sanitized.values,
				...(error !== undefined ? { error } : {}),
			},
			options.persist === true,
		)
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
			if (pair.repeats > 0) {
				route({
					v: 1,
					at: new Date(clock()).toISOString(),
					site: pair.site,
					reason: pair.reason,
					class: "handled",
					...(cleaned !== undefined ? { sessionId: cleaned } : {}),
					...(pair.lastTraceId !== undefined ? { traceId: pair.lastTraceId } : {}),
					values: pair.values,
					repeatCount: pair.repeats,
				})
			}
			// Resumed subagents keep deduplication state after their run shutdown.
			pair.repeats = 0
		}
	} catch {
		// Reporting must never delay or break session shutdown.
	}
}

/** A dark build discards reports instead of retaining process state for them. */
export function disableReporting(): void {
	disabled = true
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

export async function flushReporting(timeoutMs = 2000): Promise<void> {
	try {
		const active = runtime
		if (!active) return
		if (active.options.gate.state() === "unknown" && held.length > 0) {
			const pending = held.map((entry) => ({
				account: entry.account ?? active.options.gate.account(),
				record: withFacts(entry.record, active.options),
			}))
			appendPending(active.options.pendingDir, pending, clock(active.options))
			held = []
		}
		if (active.queued === 0 && active.destination === undefined) return

		const started = Date.now()
		const work = (async () => {
			await active.chain
			if (runtime !== active || !active.destination) return
			await active.destination.destination.flush(Math.max(0, timeoutMs - (Date.now() - started)))
		})().catch(() => {})
		let timer: NodeJS.Timeout | undefined
		try {
			await Promise.race([
				work,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, Math.max(0, timeoutMs))
					timer.unref()
				}),
			])
		} finally {
			if (timer) clearTimeout(timer)
		}
	} catch {
		// Flushing is best-effort and always fulfills.
	}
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
	handledTimes = []
	lastHandled = new Map()
	dropped.undeclaredValues = 0
	dropped.overCap = 0
	dropped.rateLimited = 0
}
