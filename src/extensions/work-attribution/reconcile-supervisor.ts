import { AsyncLocalStorage } from "node:async_hooks"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { acquireLedgerWriterEpoch } from "@getkimchi/kimchi-bridge/ledger"
import {
	debugWorkAttribution as debug,
	hydrateWorkPullRequestUpdates,
	type PassInput,
	type PassProgress,
	readWorkPullRequestChanges,
	runReconciliationPass,
	type WorkPullRequestUpdate,
	workPullRequestSnapshot,
} from "@getkimchi/kimchi-bridge/reconcile"
import type { PassChannels } from "@getkimchi/kimchi-bridge/worker-protocol"
import { lock } from "proper-lockfile"
import { getVersion } from "../../utils.js"
import { readE2eSeam } from "../e2e-seam.js"
import { type PRCostMetric, trackPRCostMetric } from "../telemetry/pr-cost.js"
import { bridgeE2eSeams, kimchiHostPorts } from "./host-ports.js"
import {
	isReconciliationFailureChannel,
	type ReconciliationChannelFailure,
	type ReconciliationStatus,
	writeReconciliationStatus,
} from "./reconcile-status.js"
import { ReconcileWorker, WorkerFailure, type WorkerLaunch } from "./reconcile-worker.js"
import { resolveWorkerLaunchOrReason, type WorkerUnavailableReason } from "./reconcile-worker-launch.js"

const DEFAULT_RECONCILIATION_INTERVAL_MS = 30_000
/**
 * Test-only interval override, dead outside the test harness (readE2eSeam
 * gate). Evaluated once at module load so callers keep treating
 * RECONCILIATION_INTERVAL_MS as a value.
 */
export function resolveReconciliationIntervalMs(): number {
	const value = Number(readE2eSeam("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS") ?? Number.NaN)
	return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_RECONCILIATION_INTERVAL_MS
}
export const RECONCILIATION_INTERVAL_MS = resolveReconciliationIntervalMs()

const DEFAULT_FIRST_TICK_DELAY_MS = 5000
/**
 * A fresh supervisor holds its first pass for the startup window: the initial
 * ledger import and first delivery are the most expensive reconciliation
 * work, and running them synchronously at subscribe time races the
 * interactive startup path (keystroke echo stalls ~1.8 s into the session).
 * Later subscribers on the live supervisor still refresh immediately, and an
 * explicit requestWorkReconciliation() bypasses the delay as before.
 */
export function resolveFirstTickDelayMs(): number {
	// A present-but-blank value is unset (CI matrices export empty strings): Number("") is 0,
	// which would silently run the first pass at subscribe time.
	const raw = readE2eSeam("KIMCHI_E2E_FIRST_TICK_DELAY_MS")
	const value = raw !== undefined && raw.trim() !== "" ? Number(raw) : Number.NaN
	return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_FIRST_TICK_DELAY_MS
}
/**
 * How long stop() waits for the work it cancelled. A pass runs every channel in
 * one body and a request already in flight does not end with the abort, so an
 * unbounded wait holds a quitting or switching session for as long as the
 * slowest request. The pass was aborted before the wait and keeps the lease
 * until it exits: it stops at its next check, and nothing can overlap it.
 */
export const STOP_DRAIN_WAIT_MS = 2000

/** A pass's total budget in the worker; the in-process pass has none. */
export const WORKER_PASS_DEADLINE_MS = 5 * 60_000
/** This many worker crashes inside the window turn the worker off until its retry delay passes. */
export const WORKER_CRASH_LIMIT = 3
// Three consecutive pass timeouts (5 minutes plus the 10 s grace each) span about 620 s between
// their first and last completions, so the window is wide enough to count them.
export const WORKER_CRASH_WINDOW_MS = 15 * 60_000
/** How many consecutive passes with late heartbeats are rerun silently. */
export const WORKER_STALL_RERUN_LIMIT = 2
/** A contended ledger writer never blocks the event loop; the pass retries asynchronously. */
export const WRITER_BUSY_RETRY_MS = 1_000
export const WRITER_BUSY_RETRY_LIMIT = 5

/** A packaged build that cannot use its worker waits and retries, first after this long, doubling up to the cap. */
export const WORKER_RETRY_BASE_MS = 30_000
export const WORKER_RETRY_MAX_MS = 10 * 60_000

/** Worker health for this process: off after a failed start or too many crashes, until its retry time. */
const workerHealth = {
	disabled: false,
	disabledReason: undefined as "spawn" | "handshake" | "crashes" | undefined,
	crashes: [] as number[],
	backoffMs: 0,
	retryAt: 0,
}
/** Test-only: forget recorded worker failures. */
export function resetReconcileWorkerHealthForTests(): void {
	workerHealth.disabled = false
	workerHealth.disabledReason = undefined
	workerHealth.crashes = []
	workerHealth.backoffMs = 0
	workerHealth.retryAt = 0
}

function disableWorker(reason: "spawn" | "handshake" | "crashes"): void {
	workerHealth.disabled = true
	workerHealth.disabledReason = reason
	workerHealth.backoffMs = Math.min(WORKER_RETRY_MAX_MS, Math.max(WORKER_RETRY_BASE_MS, workerHealth.backoffMs * 2))
	workerHealth.retryAt = Date.now() + workerHealth.backoffMs
}

/** Gives a disabled worker another chance once its backoff has passed. */
function reviveWorkerWhenDue(): void {
	if (!workerHealth.disabled || Date.now() < workerHealth.retryAt) return
	workerHealth.disabled = false
	workerHealth.disabledReason = undefined
	workerHealth.crashes = []
}

/** Waits for cancelled work to exit, for at most STOP_DRAIN_WAIT_MS. */
async function drainedWithinBound(work: Promise<unknown> | undefined): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const expired = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, STOP_DRAIN_WAIT_MS)
	})
	try {
		await Promise.race([work, expired])
	} finally {
		clearTimeout(timer)
	}
}
type ChannelKind = "pull-requests" | "costs" | "reporting"
/** Optional work with its own cancellation; unsubscribing waits only for that channel's pass. */
interface Channel {
	controller: AbortController
	running?: Promise<void>
}
interface Supervisor {
	subscribers: Set<ReconciliationSubscriber>
	controller: AbortController
	startedAt: number
	lastPassAt?: number
	timer?: ReturnType<typeof setInterval>
	firstTick?: ReturnType<typeof setTimeout>
	hadPass?: boolean
	running?: Promise<void>
	worker?: ReconcileWorker
	/** Consecutive stalled passes already rerun without reporting their failures. */
	stallReruns?: number
	requested?: boolean
	nextRepository?: string
	/** Continuation repair progress, carried across passes (PassResult.progress). */
	progress?: PassProgress
	channels: Map<ChannelKind, Channel>
	/** True while an in-flight pass has built its PassInput: the subscriber snapshot is frozen. */
	passFrozen?: boolean
	hydrated?: boolean
	hydration?: Promise<void>
	busyRetries?: number
	busyRetry?: ReturnType<typeof setTimeout>
}
interface ReconciliationSubscriber {
	kind: "files" | ChannelKind
	onPullRequest?: (update: WorkPullRequestUpdate) => void
	onError?: (error: unknown) => void
	/** The reporting session's cwd for this pass; undefined skips the reporting channel. */
	reportingCwd?: () => string | undefined
}
const supervisors = new Map<string, Supervisor>()

export function reconciliationStartedAt(agentDir = getAgentDir()): number | undefined {
	const owner = supervisors.get(resolve(agentDir))
	return owner && !owner.controller.signal.aborted ? owner.startedAt : undefined
}

function trackWorkerMetric(metric: Extract<PRCostMetric, { kind: "workerFailure" | "workerFallback" }>): void {
	try {
		trackPRCostMetric(metric)
	} catch {
		// Metrics are diagnostic only and must never fail reconciliation.
	}
}

/** The failed pass channels as status records them, normalizing the worker wire's channel names. */
function channelFailures(channels: object | undefined): ReconciliationChannelFailure[] | undefined {
	if (!channels) return undefined
	const failures: ReconciliationChannelFailure[] = []
	for (const [wireName, value] of Object.entries(channels)) {
		const outcome = value as { outcome?: unknown; error?: unknown } | undefined
		if (outcome?.outcome !== "failed") continue
		const error = typeof outcome.error === "string" ? outcome.error : undefined
		let channel = wireName === "pullRequests" ? "pull-requests" : wireName
		// The worker folds continuation repair into its files channel; the message names which one.
		if (channel === "files" && error?.startsWith("Work continuation reconciliation")) channel = "continuations"
		if (!isReconciliationFailureChannel(channel)) continue
		failures.push({ channel, ...(error === undefined ? {} : { error }) })
	}
	return failures.length ? failures : undefined
}

/**
 * True when the worker failed the pass as a whole: it stamps one error on every requested channel,
 * including the local files channel a network outage cannot fail. Network channels sharing one
 * transport error while files succeeded or was not requested are separate failures.
 */
function passLevelFailure(channels: object | undefined): boolean {
	if (!channels || !("files" in channels)) return false
	const outcomes = Object.values(channels).map((value) => value as { outcome?: unknown; error?: unknown } | undefined)
	const error = outcomes[0]?.error
	return (
		outcomes.length > 1 &&
		typeof error === "string" &&
		outcomes.every((outcome) => outcome?.outcome === "failed" && outcome.error === error)
	)
}

/** The grant failed because another process held the ledger writer for the whole bounded wait. */
function isLedgerWriterBusy(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	if (error.name === "LedgerBusyError") return true
	const code = "code" in error ? String(error.code) : ""
	return code === "pr-cost-ledger/busy" || code.startsWith("SQLITE_BUSY")
}

async function scan(agentDir: string, owner: Supervisor): Promise<void> {
	const directory = join(agentDir, "work-attribution")
	await mkdir(directory, { recursive: true, mode: 0o700 })
	let compromised: Error | undefined
	const leaseLost = new AbortController()
	const signal = AbortSignal.any([owner.controller.signal, leaseLost.signal])
	let release: () => Promise<void>
	try {
		release = await lock(directory, {
			retries: 0,
			stale: 5000,
			update: 1000,
			onCompromised: (error) => {
				compromised = error
				leaseLost.abort()
			},
		})
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ELOCKED") return
		throw error
	}
	const assertLease = () => {
		signal.throwIfAborted()
		if (compromised) throw compromised
	}
	let epoch: number | undefined
	let reachedPass = false
	let mode: ReconciliationStatus["mode"] = "inline"
	let lastPassOutcome: ReconciliationStatus["lastPassOutcome"] = "failed"
	let failures: ReconciliationChannelFailure[] | undefined
	let launch: WorkerLaunch | undefined
	let launchReason: WorkerUnavailableReason | undefined
	try {
		try {
			epoch = acquireLedgerWriterEpoch(agentDir, { busyMs: 0 })
			owner.busyRetries = 0
		} catch (error) {
			if (isLedgerWriterBusy(error)) {
				owner.busyRetries = Math.min(WRITER_BUSY_RETRY_LIMIT, (owner.busyRetries ?? 0) + 1)
				if (owner.busyRetries < WRITER_BUSY_RETRY_LIMIT) {
					owner.busyRetry = setTimeout(() => {
						owner.busyRetry = undefined
						if (owner.running) owner.requested = true
						else tick(agentDir, owner)
					}, WRITER_BUSY_RETRY_MS)
					owner.busyRetry.unref()
				}
				debug("The ledger writer is busy; skipping this reconciliation pass")
				return
			}
			debug("Could not grant a ledger writer epoch: %o", error)
		}
		reachedPass = true
		const files = [...owner.subscribers].some((subscriber) => subscriber.kind === "files")
		// The reporting channel runs for the reporting session's cwd, read fresh at
		// every pass the way the old onReport closure read its captured context.
		const reportingCwd = owner.channels.has("reporting")
			? [...owner.subscribers].find((subscriber) => subscriber.kind === "reporting")?.reportingCwd?.()
			: undefined
		// Captured before the pass exists. Subscriber callbacks run in it, so work they start does
		// not inherit the pass's ledger write fence and outlive it.
		const outsidePass = AsyncLocalStorage.snapshot()
		const input: PassInput = {
			files: files || undefined,
			pullRequests: owner.channels.has("pull-requests")
				? {
						onUpdate: (update) =>
							outsidePass(() => {
								for (const subscriber of owner.subscribers) subscriber.onPullRequest?.(update)
							}),
						onError: (error) => outsidePass(() => reportError(owner, error)),
						signal: owner.channels.get("pull-requests")?.controller.signal,
					}
				: undefined,
			costs: owner.channels.has("costs") ? { signal: owner.channels.get("costs")?.controller.signal } : undefined,
			reporting:
				reportingCwd !== undefined
					? {
							cwd: reportingCwd,
							signal: owner.channels.get("reporting")?.controller.signal,
						}
					: undefined,
			nextRepository: owner.nextRepository,
			// The epoch fences this pass's ledger writes against a pass granted later by another
			// lease holder. A pass runs unfenced only when the grant failed for a reason other than
			// a busy writer, or the ledger has no cross-process store.
			...(epoch === undefined ? {} : { epoch }),
			// Cross-pass continuation progress: the pass materializes it once and returns
			// it in PassResult.progress, exactly how the old scan() body threaded `owner`.
			progress: owner.progress,
		}
		// The snapshot is frozen from here: subscriber changes during this pass no
		// longer reach the input (the old scan() read the reporting set just before
		// its channel ran, so such changes cancel and requeue below instead).
		owner.passFrozen = true
		const runInProcess = async () => {
			const pass = runReconciliationPass(input, kimchiHostPorts(), { signal, assertLease })
			// The pass runs every enabled channel in one body, so a cancelled channel's
			// work drains no later than that pass. Track it on each enabled channel (the
			// old runChannel wrapper's per-channel promise) so a partial unsubscribe keeps
			// stop() pending until the aborted channel has actually exited.
			const drained = pass.then(
				(result) => {
					owner.nextRepository = result.nextRepository
					owner.progress = result.progress
				},
				() => {},
			)
			for (const [kind, channel] of owner.channels)
				if (
					(kind === "pull-requests" && input.pullRequests) ||
					(kind === "costs" && input.costs) ||
					(kind === "reporting" && input.reporting)
				)
					channel.running = drained
			return await pass
		}
		const recordWorkerCrash = (error: WorkerFailure) => {
			if (error.kind !== "crash" && error.kind !== "protocol" && error.kind !== "timeout") return
			trackWorkerMetric({ kind: "workerFailure", outcome: error.kind })
			workerHealth.crashes.push(Date.now())
			const cutoff = Date.now() - WORKER_CRASH_WINDOW_MS
			workerHealth.crashes = workerHealth.crashes.filter((crash) => crash >= cutoff)
			debug("Reconcile worker crashed (%d of %d): %s", workerHealth.crashes.length, WORKER_CRASH_LIMIT, error.message)
			if (workerHealth.crashes.length >= WORKER_CRASH_LIMIT) {
				if (workerHealth.crashes.length === WORKER_CRASH_LIMIT)
					trackWorkerMetric({ kind: "workerFallback", outcome: "crashes" })
				disableWorker("crashes")
				debug("Reconcile worker failed %d times; deferring passes", WORKER_CRASH_LIMIT)
			}
			owner.worker?.kill()
		}
		reviveWorkerWhenDue()
		const resolution = epoch === undefined || workerHealth.disabled ? undefined : resolveWorkerLaunchOrReason(agentDir)
		launch = resolution && "launch" in resolution ? resolution.launch : undefined
		launchReason = resolution && "reason" in resolution ? resolution.reason : undefined
		// Only a source run, the test seam, or a ledger that cannot grant an epoch reconcile in the session.
		// Every other packaged-build failure waits for the worker: a pass on the keystroke thread is the stall
		// the worker exists to remove.
		const inProcessAllowed = epoch === undefined || launchReason === "seam" || launchReason === "source-run"
		if (launch === undefined && !inProcessAllowed) {
			owner.worker?.kill()
			mode = "deferred"
			lastPassOutcome = "canceled"
			debug("Reconcile worker unavailable (%s); deferring this pass", workerHealth.disabledReason ?? launchReason)
		} else if (launch === undefined || epoch === undefined) {
			owner.worker?.kill()
			const result = await runInProcess()
			const outcomes = Object.values(result.channels).map((channel) => channel?.outcome)
			lastPassOutcome = signal.aborted
				? "canceled"
				: outcomes.includes("failed")
					? "failed"
					: outcomes.includes("canceled")
						? "canceled"
						: "completed"
			failures = channelFailures(result.channels)
		} else {
			if (owner.worker?.alive && owner.worker.build !== launch.build) owner.worker.kill()
			if (!owner.worker?.alive)
				owner.worker = new ReconcileWorker({
					launch,
					agentDir,
					host: kimchiHostPorts(),
					seams: bridgeE2eSeams(),
					userAgent: `kimchi/${getVersion()}`,
					onUnexpectedExit: recordWorkerCrash,
				})
			const worker = owner.worker
			const channels: PassChannels = {
				...(input.files ? { files: true } : {}),
				...(input.pullRequests ? { pullRequests: true } : {}),
				...(input.costs ? { costs: true } : {}),
				...(input.reporting ? { reporting: true } : {}),
			}
			const enabledChannels = [...owner.channels].filter(
				([kind]) =>
					(kind === "pull-requests" && input.pullRequests) ||
					(kind === "costs" && input.costs) ||
					(kind === "reporting" && input.reporting),
			)
			// The worker protocol cancels a whole pass, not one channel, so any enabled
			// channel aborting cancels the pass.
			const passSignal = AbortSignal.any([signal, ...enabledChannels.map(([, channel]) => channel.controller.signal)])
			// A lost lease means another process may already be reconciling, so the worker is not
			// given time to unwind.
			const onLeaseLost = () => worker.kill({ force: true })
			leaseLost.signal.addEventListener("abort", onLeaseLost, { once: true })
			try {
				mode = "worker"
				const pass = worker.runPass(
					{
						channels,
						nextRepository: owner.nextRepository,
						reportingCwd,
						epoch,
						deadlineMs: WORKER_PASS_DEADLINE_MS,
					},
					passSignal,
				)
				const drained = pass.then(
					() => {},
					() => {},
				)
				for (const [, channel] of enabledChannels) channel.running = drained
				try {
					const result = await pass
					lastPassOutcome =
						result.outcome === "canceled" || signal.aborted
							? "canceled"
							: result.outcome === "failed"
								? "failed"
								: "completed"
					failures = channelFailures(result.channels)
					// The parent missed heartbeats (a stalled main thread), so the worker may have refused its
					// writes. That is not a failure of the lookup: retry silently up to the consecutive-rerun limit.
					const stalledPass =
						result.heartbeatStalled === true &&
						Object.values(result.channels).some((channel) => channel?.outcome === "failed")
					const stalled = stalledPass && (owner.stallReruns ?? 0) < WORKER_STALL_RERUN_LIMIT
					owner.stallReruns = stalled ? (owner.stallReruns ?? 0) + 1 : 0
					if (stalled) debug("Reconcile worker pass ran with late heartbeats; running it again")
					else if (stalledPass) debug("Reconcile worker pass ran with late heartbeats; silent rerun limit reached")
					if (result.nextRepository !== undefined) owner.nextRepository = result.nextRepository
					if (result.channels.pullRequests?.outcome === "failed" && !stalled && !passLevelFailure(result.channels))
						reportError(owner, new Error(result.channels.pullRequests.error ?? "Reconciliation unavailable"))
					drainDurableUpdates(agentDir, owner)
					if (
						(result.outcome === "canceled" || stalled) &&
						!owner.controller.signal.aborted &&
						!leaseLost.signal.aborted
					)
						owner.requested = true
				} catch (error) {
					if (!(error instanceof WorkerFailure)) throw error
					if (leaseLost.signal.aborted) {
						assertLease()
						return
					}
					if (owner.controller.signal.aborted || error.kind === "stopped") {
						if (error.kind === "stopped") lastPassOutcome = "canceled"
						return
					}
					if (error.kind === "spawn" || error.kind === "handshake") {
						trackWorkerMetric({ kind: "workerFallback", outcome: error.kind })
						disableWorker(error.kind)
						debug("Reconcile worker unavailable (%s): %s; deferring passes", error.kind, error.message)
					} else {
						recordWorkerCrash(error)
					}
					owner.worker?.kill()
					if (workerHealth.disabled && !signal.aborted) {
						mode = "deferred"
						lastPassOutcome = "canceled"
					}
				}
			} finally {
				leaseLost.signal.removeEventListener("abort", onLeaseLost)
			}
		}
	} finally {
		owner.passFrozen = false
		if (reachedPass && !compromised && !owner.controller.signal.aborted) {
			if (lastPassOutcome === "completed") owner.lastPassAt = Date.now()
			if (lastPassOutcome === "completed" && mode === "worker") workerHealth.backoffMs = 0
			workerHealth.crashes = workerHealth.crashes.filter((crash) => crash >= Date.now() - WORKER_CRASH_WINDOW_MS)
			const workerPid = owner.worker?.pid
			const unavailableReason = epoch === undefined ? "no-epoch" : (workerHealth.disabledReason ?? launchReason)
			const deferredReason = mode === "deferred" && unavailableReason !== "no-epoch" ? unavailableReason : undefined
			writeReconciliationStatus(agentDir, {
				version: 1,
				pid: process.pid,
				mode,
				...(mode === "inline" && unavailableReason ? { inlineReason: unavailableReason } : {}),
				...(deferredReason && deferredReason !== "seam" && deferredReason !== "source-run" ? { deferredReason } : {}),
				...(mode === "worker" && workerPid !== undefined && launch
					? { worker: { pid: workerPid, build: launch.build } }
					: {}),
				...(owner.lastPassAt === undefined ? {} : { lastPassAt: owner.lastPassAt }),
				lastPassOutcome,
				...(failures?.length ? { failedChannels: failures } : {}),
				recentCrashes: workerHealth.crashes.length,
				updatedAt: Date.now(),
			})
		}
		if (!compromised) await release()
	}
}

function reportError(owner: Supervisor, error: unknown): void {
	let reported = false
	for (const subscriber of owner.subscribers) {
		if (!subscriber.onError) continue
		subscriber.onError(error)
		reported = true
	}
	if (!reported) debug("Reconciliation unavailable:", error)
}

/** Surface durable pull-request updates without a historical scan on the input event loop. */
function drainDurableUpdates(agentDir: string, owner: Supervisor): void {
	if (owner.controller.signal.aborted || !owner.channels.has("pull-requests")) return
	if (!owner.hydrated) {
		owner.hydration ??= hydrateWorkPullRequestUpdates(agentDir, owner.controller.signal)
			.then(() => {
				owner.hydrated = true
				if (owner.controller.signal.aborted || !owner.channels.has("pull-requests")) return
				for (const update of workPullRequestSnapshot(agentDir))
					for (const subscriber of owner.subscribers) subscriber.onPullRequest?.(update)
				drainDurableUpdates(agentDir, owner)
			})
			.catch((error) => {
				// A new supervisor may inherit the previous generation's already-aborted
				// hydration. Its cancellation is not an error for the new session.
				const aborted = error instanceof Error && error.name === "AbortError"
				if (!aborted && !owner.controller.signal.aborted) reportError(owner, error)
			})
			.finally(() => {
				owner.hydration = undefined
			})
		return
	}
	try {
		for (const update of readWorkPullRequestChanges(agentDir))
			for (const subscriber of owner.subscribers) subscriber.onPullRequest?.(update)
	} catch (error) {
		reportError(owner, error)
	}
}

function tick(agentDir: string, owner: Supervisor): void {
	if (owner.controller.signal.aborted) return
	// Every process can display durable results, even while another process owns
	// the lease for Git and GitHub queries.
	drainDurableUpdates(agentDir, owner)
	if (owner.running || owner.busyRetry) return
	owner.hadPass = true
	// A pass has run: the delayed first tick is moot. Clearing it (not just guarding it) lets a
	// subscriber joining now tick immediately — the startup window is over in substance.
	if (owner.firstTick !== undefined) {
		clearTimeout(owner.firstTick)
		owner.firstTick = undefined
	}
	owner.running = scan(agentDir, owner)
		.catch((error) => {
			if (!owner.controller.signal.aborted) debug("Reconciliation unavailable: %o", error)
		})
		.finally(() => {
			owner.running = undefined
			if (owner.requested) {
				owner.requested = false
				tick(agentDir, owner)
			}
		})
}

/** Refresh existing subscribers now, or once the current leased pass finishes. */
export function requestWorkReconciliation(): void {
	const agentDir = resolve(getAgentDir())
	const owner = supervisors.get(agentDir)
	if (!owner || owner.controller.signal.aborted) return
	if (owner.running) owner.requested = true
	else tick(agentDir, owner)
}

/**
 * A reporting session joining or leaving while a pass is in flight must not
 * deliver with a retired session's cwd or skip a live session's report: the
 * pass froze its reporting snapshot when it built its input. Abort the
 * in-flight pass's reporting work and requeue; the next pass resolves the
 * reporting set fresh, exactly where the old scan() selected onReport
 * immediately before the reporting channel ran.
 */
function refreshReportingChannel(owner: Supervisor): void {
	if (!owner.running || !owner.passFrozen) return
	const channel = owner.channels.get("reporting")
	if (!channel) return
	channel.controller.abort()
	// Keep any in-flight pass tracked on the replacement channel so a later
	// unsubscribe of the remaining session still waits that pass out.
	owner.channels.set("reporting", {
		controller: new AbortController(),
		running: channel.running,
	})
	owner.requested = true
}

/** One optional worker per harness directory. Local children never subscribe. */
function subscribeReconciliation(subscriber: ReconciliationSubscriber): () => Promise<void> {
	const agentDir = resolve(getAgentDir())
	let owner = supervisors.get(agentDir)
	if (!owner || owner.controller.signal.aborted) {
		owner = {
			subscribers: new Set(),
			controller: new AbortController(),
			startedAt: Date.now(),
			channels: new Map(),
		}
		supervisors.set(agentDir, owner)
		const current = owner
		current.timer = setInterval(() => tick(agentDir, current), RECONCILIATION_INTERVAL_MS)
		current.timer.unref()
		const delay = resolveFirstTickDelayMs()
		if (delay > 0) {
			current.firstTick = setTimeout(() => {
				current.firstTick = undefined
				// An explicit requestWorkReconciliation() or interval tick may have
				// already run a pass inside the window; the delayed one is then moot.
				if (!current.hadPass) tick(agentDir, current)
			}, delay)
			current.firstTick.unref()
		}
	}
	const subscription = { ...subscriber }
	owner.subscribers.add(subscription)
	if (subscriber.kind !== "files" && !owner.channels.has(subscriber.kind))
		owner.channels.set(subscriber.kind, { controller: new AbortController() })
	// A channel-kind subscriber joining mid-pass was absent from the frozen input: requeue it.
	if (owner.passFrozen && subscriber.kind !== "files") owner.requested = true
	if (subscriber.kind === "reporting") refreshReportingChannel(owner)
	// A late PR subscriber needs the current state once, before the shared tick. Its own
	// snapshot must not rebroadcast that state to subscribers already attached.
	if (subscription.kind === "pull-requests" && owner.hydrated) {
		try {
			for (const update of workPullRequestSnapshot(agentDir)) subscription.onPullRequest?.(update)
		} catch (error) {
			reportError(owner, error)
		}
	}
	if (owner.firstTick === undefined || owner.hadPass) tick(agentDir, owner)
	// A subscriber joining inside the delayed first-pass window — before any pass has run — skips
	// the expensive scan (that is the point of the delay) but still receives the durable pull-request
	// updates the session already knows about. Once a pass has run (explicit request or otherwise)
	// the startup window is over in substance: the joiner ticks like any later subscriber.
	else drainDurableUpdates(agentDir, owner)
	const current = owner
	let stopped = false
	return async () => {
		if (stopped) return
		stopped = true
		current.subscribers.delete(subscription)
		// A reporting session leaving while another remains must not leave the
		// in-flight pass delivering with the retired session's cwd: requeue too.
		if (subscription.kind === "reporting" && [...current.subscribers].some((entry) => entry.kind === "reporting"))
			refreshReportingChannel(current)
		const pending: (Promise<void> | undefined)[] = []
		for (const [kind, channel] of current.channels)
			if (![...current.subscribers].some((entry) => entry.kind === kind)) {
				channel.controller.abort()
				current.channels.delete(kind)
				pending.push(channel.running)
			}
		if (current.subscribers.size) {
			await drainedWithinBound(Promise.all(pending))
			return
		}
		clearInterval(current.timer)
		clearTimeout(current.busyRetry)
		current.busyRetry = undefined
		if (current.firstTick !== undefined) {
			clearTimeout(current.firstTick)
			current.firstTick = undefined
		}
		current.controller.abort()
		const worker = current.worker
		current.worker = undefined
		// A pass still running after the bound finishes on its own; a later subscriber starts a
		// new supervisor, whose passes skip until this one releases the lease.
		await drainedWithinBound(Promise.all([current.running, worker?.stop()]))
		if (supervisors.get(agentDir) === current) supervisors.delete(agentDir)
	}
}

/** Work tracking only reconciles local Git history. */
export function subscribeFileReconciliation(): () => Promise<void> {
	return subscribeReconciliation({ kind: "files" })
}
/** PR discovery is optional and owns its network subscription separately. */
export function subscribePullRequestReconciliation(subscriber: {
	onPullRequest: (update: WorkPullRequestUpdate) => void
	onError?: (error: unknown) => void
}): () => Promise<void> {
	return subscribeReconciliation({ ...subscriber, kind: "pull-requests" })
}

/** Price lookups share the timer and lease; only main work-tracking sessions subscribe. */
export function subscribeCostReconciliation(): () => Promise<void> {
	return subscribeReconciliation({ kind: "costs" })
}
/**
 * An optional extension supplies delivery; work tracking has no reporting dependency.
 * The cwd getter is read fresh at every pass: it is the reporting session's
 * cwd, replacing the old onReport closure that read its captured context.
 */
export function subscribeReportingReconciliation(reportingCwd: () => string | undefined): () => Promise<void> {
	return subscribeReconciliation({ kind: "reporting", reportingCwd })
}
