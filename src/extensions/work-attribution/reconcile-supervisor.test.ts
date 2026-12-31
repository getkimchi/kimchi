import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { acquireLedgerWriterEpoch } from "@getkimchi/kimchi-bridge/ledger"
import type {
	ContinuationProgress,
	PassInput,
	PassRun,
	ReconcileChannel,
	WorkPullRequestUpdate,
} from "@getkimchi/kimchi-bridge/reconcile"
import {
	debugWorkAttribution,
	hydrateWorkPullRequestUpdates,
	readWorkPullRequestChanges,
	runReconciliationPass,
	workPullRequestSnapshot,
} from "@getkimchi/kimchi-bridge/reconcile"
import type { PassResult } from "@getkimchi/kimchi-bridge/worker-protocol"
import * as locks from "proper-lockfile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { trackPRCostMetric } from "../telemetry/pr-cost.js"
import {
	type ReconciliationStatus,
	readReconciliationStatus,
	reconciliationStatusPath,
	writeReconciliationStatus,
} from "./reconcile-status.js"
import {
	RECONCILIATION_INTERVAL_MS,
	reconciliationStartedAt,
	requestWorkReconciliation,
	resetReconcileWorkerHealthForTests,
	resolveFirstTickDelayMs,
	resolveReconciliationIntervalMs,
	STOP_DRAIN_WAIT_MS,
	subscribeCostReconciliation,
	subscribeFileReconciliation,
	subscribePullRequestReconciliation,
	subscribeReportingReconciliation,
	WORKER_CRASH_WINDOW_MS,
	WORKER_PASS_DEADLINE_MS,
	WORKER_RETRY_BASE_MS,
	WORKER_RETRY_MAX_MS,
	WRITER_BUSY_RETRY_LIMIT,
	WRITER_BUSY_RETRY_MS,
} from "./reconcile-supervisor.js"
import {
	type ReconcileWorkerOptions,
	WorkerFailure,
	type WorkerLaunch,
	type WorkerPass,
	type WorkerPassResult,
} from "./reconcile-worker.js"
import { resolveWorkerLaunchOrReason } from "./reconcile-worker-launch.js"

const workerMock = vi.hoisted(() => {
	const instances: ReconcileWorker[] = []
	class ReconcileWorker {
		alive = false
		runPass = vi.fn(async (pass: WorkerPass, signal: AbortSignal): Promise<WorkerPassResult> => {
			this.alive = true
			if (workerBody) return workerBody(pass, signal)
			if (workerError !== undefined) throw workerError
			return workerResult
		})
		kill = vi.fn(() => {
			this.alive = false
		})
		stop = vi.fn(async () => {
			this.alive = false
		})
		get pid(): number | undefined {
			return this.alive ? process.pid : undefined
		}
		get build(): string {
			return this.options.launch.build
		}

		constructor(readonly options: ReconcileWorkerOptions) {
			instances.push(this)
		}
	}
	return { ReconcileWorker, instances }
})

/**
 * The channel order, budgets and lease semantics live in the bridge pass
 * (kimchi-bridge test/reconcile — "the pass equals the supervisor's scan() end
 * state"). This suite pins what stayed in Kimchi: the timer, the first-tick
 * delay, the cross-process lease, the subscriber registry and per-channel
 * cancellation, and the PassInput the supervisor hands the pass (enabled
 * channels, the reporting session's cwd, the nextRepository rotation and the
 * cross-pass continuation progress).
 */
vi.mock("@getkimchi/kimchi-bridge/ledger", async (original) => ({
	...(await original<typeof import("@getkimchi/kimchi-bridge/ledger")>()),
	acquireLedgerWriterEpoch: vi.fn(),
}))
vi.mock("@getkimchi/kimchi-bridge/reconcile", async (original) => ({
	...(await original<typeof import("@getkimchi/kimchi-bridge/reconcile")>()),
	debugWorkAttribution: vi.fn(),
	hydrateWorkPullRequestUpdates: vi.fn(),
	readWorkPullRequestChanges: vi.fn(),
	runReconciliationPass: vi.fn(),
	workPullRequestSnapshot: vi.fn(),
	setDefaultHostPorts: vi.fn(),
}))
vi.mock("proper-lockfile", async (original) => ({ ...(await original<typeof locks>()) }))
vi.mock("./reconcile-worker-launch.js", async (original) => ({
	...(await original<typeof import("./reconcile-worker-launch.js")>()),
	resolveWorkerLaunchOrReason: vi.fn(),
}))
vi.mock("../telemetry/pr-cost.js", () => ({ trackPRCostMetric: vi.fn() }))
vi.mock("./reconcile-worker.js", async (original) => ({
	...(await original<typeof import("./reconcile-worker.js")>()),
	ReconcileWorker: workerMock.ReconcileWorker,
}))

const mockedAcquireEpoch = vi.mocked(acquireLedgerWriterEpoch)
const mockedDebug = vi.mocked(debugWorkAttribution)
const mockedHydrate = vi.mocked(hydrateWorkPullRequestUpdates)
const mockedReadChanges = vi.mocked(readWorkPullRequestChanges)
const mockedSnapshot = vi.mocked(workPullRequestSnapshot)
const mockedResolveWorkerLaunch = vi.mocked(resolveWorkerLaunchOrReason)
const mockedTrackPRCostMetric = vi.mocked(trackPRCostMetric)
const mockedRunPass = vi.mocked(runReconciliationPass)

const workerLaunch: WorkerLaunch = {
	command: "/opt/kimchi/bin/kimchi",
	args: ["--no-env-file", "/share/kimchi/bridge/lib/worker.mjs"],
	cwd: "/share/kimchi/bridge/lib",
	env: {},
	build: "a".repeat(40),
}
let workerResult: WorkerPassResult
let workerError: unknown
let workerBody: ((pass: WorkerPass, signal: AbortSignal) => Promise<WorkerPassResult>) | undefined

function enableWorker(): void {
	mockedAcquireEpoch.mockReturnValue(7)
	mockedResolveWorkerLaunch.mockReturnValue({ launch: workerLaunch })
}

function workerPassCalls(): number {
	return workerMock.instances.reduce((count, worker) => count + worker.runPass.mock.calls.length, 0)
}

/** Every PassInput the supervisor handed the (mocked) pass, in pass order. */
const passInputs: PassInput[] = []
/** The fake pass's result; tests steer rotation and progress threading through it. */
let passResult: PassRun
/** Per-test pass body: gates and channel aborts live here, not in the supervisor. */
let passBody: ((input: PassInput, io: { signal: AbortSignal; assertLease: () => void }) => Promise<void>) | undefined
/** First-error injection: one failing pass, then healthy passes again. */
let passError: unknown

function okChannels(): Record<ReconcileChannel, { outcome: "ok" }> {
	return {
		files: { outcome: "ok" },
		"pull-requests": { outcome: "ok" },
		costs: { outcome: "ok" },
		continuations: { outcome: "ok" },
		reporting: { outcome: "ok" },
	}
}

/** Resolves when signal aborts. */
function aborted(signal: AbortSignal): Promise<void> {
	return signal.aborted
		? Promise.resolve()
		: new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

let directory: string
// Below the 5 s test timeout so a missing pass fails as a call-count assertion, not a bare timeout.
const RECONCILIATION_WAIT_TIMEOUT_MS = 4_000
const stops: (() => Promise<void>)[] = []
function subscribe() {
	const stop = subscribeFileReconciliation()
	stops.push(stop)
	return stop
}
function subscribePr() {
	const stop = subscribePullRequestReconciliation({ onPullRequest: () => {} })
	stops.push(stop)
	return stop
}
/**
 * Counts the supervisor's finished lock releases. The lock directory can disappear
 * before the release callback runs (a busy libuv thread posts its completion late),
 * so a free lock does not prove that the pass has ended.
 */
function trackPassReleases(): () => number {
	const lock = locks.lock
	let released = 0
	vi.spyOn(locks, "lock").mockImplementation(async (...args) => {
		const release = await lock(...args)
		return async () => {
			await release()
			released++
		}
	})
	return () => released
}
beforeEach(() => {
	resetReconcileWorkerHealthForTests()
	workerMock.instances.length = 0
	workerResult = { outcome: "ok", channels: {} }
	workerError = undefined
	workerBody = undefined
	mockedAcquireEpoch.mockReset().mockReturnValue(undefined)
	mockedDebug.mockReset()
	mockedResolveWorkerLaunch.mockReset().mockReturnValue({ reason: "source-run" })
	mockedTrackPRCostMetric.mockReset()
	directory = mkdtempSync(join(tmpdir(), "kimchi-reconcile-"))
	vi.stubEnv("PI_CODING_AGENT_DIR", directory)
	// Existing behaviour tests subscribe and expect a pass immediately.
	vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "0")
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
	passInputs.length = 0
	passBody = undefined
	passError = undefined
	passResult = { channels: okChannels(), progress: {} }
	mockedHydrate.mockReset().mockResolvedValue(undefined)
	mockedSnapshot.mockReset().mockReturnValue([])
	mockedReadChanges.mockReset().mockReturnValue([])
	mockedRunPass.mockReset().mockImplementation(async (input, _host, io) => {
		passInputs.push(input)
		if (passBody) await passBody(input, io)
		if (passError) {
			const error = passError
			passError = undefined
			throw error
		}
		return passResult
	})
})
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop()
	resetReconcileWorkerHealthForTests()
	workerMock.instances.length = 0
	mockedAcquireEpoch.mockReset()
	mockedDebug.mockReset()
	mockedResolveWorkerLaunch.mockReset()
	mockedTrackPRCostMetric.mockReset()
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	rmSync(directory, { recursive: true, force: true })
})

describe("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS seam", () => {
	it("returns the 30 s default when the seam is unset", () => {
		expect(resolveReconciliationIntervalMs()).toBe(30_000)
	})

	it("honors a positive integer override inside the test harness", () => {
		vi.stubEnv("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS", "1000")
		expect(resolveReconciliationIntervalMs()).toBe(1000)
	})

	it.each(["0", "-5", "1.5", "abc"])("falls back to 30 s for %s", (value) => {
		vi.stubEnv("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS", value)
		expect(resolveReconciliationIntervalMs()).toBe(30_000)
	})

	it("the exported const is bound once at module load", async () => {
		expect(RECONCILIATION_INTERVAL_MS).toBe(30_000)
		vi.stubEnv("KIMCHI_E2E_RECONCILIATION_INTERVAL_MS", "500")
		vi.resetModules()
		try {
			const fresh = await import("./reconcile-supervisor.js")
			expect(fresh.RECONCILIATION_INTERVAL_MS).toBe(500)
		} finally {
			vi.resetModules()
		}
	})
})

describe("KIMCHI_E2E_FIRST_TICK_DELAY_MS seam", () => {
	it("returns the 5 s default when the seam is unset", () => {
		vi.unstubAllEnvs()
		expect(resolveFirstTickDelayMs()).toBe(5000)
	})

	it("honors zero and positive integer overrides", () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "200")
		expect(resolveFirstTickDelayMs()).toBe(200)
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "0")
		expect(resolveFirstTickDelayMs()).toBe(0)
	})

	it.each(["-5", "1.5", "abc"])("falls back to 5 s for %s", (value) => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", value)
		expect(resolveFirstTickDelayMs()).toBe(5000)
	})

	it("treats a present-but-blank seam value as unset, not as zero", () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "")
		expect(resolveFirstTickDelayMs()).toBe(5000)
	})

	it("defers the first pass until the delay elapses (real short delay; interval stays faked)", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		stops.push(subscribeReportingReconciliation(() => "/session-cwd"))
		await Promise.resolve()
		expect(mockedRunPass).not.toHaveBeenCalled()
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
	})

	it("an explicit request inside the window runs the pass once without a duplicate first tick", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		stops.push(subscribeReportingReconciliation(() => "/session-cwd"))
		requestWorkReconciliation()
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
		// Well past the window: the delayed first tick must not re-run a pass.
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(mockedRunPass).toHaveBeenCalledOnce()
	})

	it("a subscriber joining after the window's first pass ticks a fresh pass, not the interval", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		const releases = trackPassReleases()
		stops.push(subscribeReportingReconciliation(() => "/session-cwd"))
		// An explicit request runs the window's first pass while the delayed tick is pending.
		requestWorkReconciliation()
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
		// Let that pass finish before a second view mounts.
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		// The joiner ticks at once — the startup window is over in substance once a pass has run —
		// and the fresh pass serves the reporting channel again instead of waiting for the interval.
		stops.push(subscribeCostReconciliation())
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledTimes(2))
		// The cleared delayed tick never adds a third pass.
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(mockedRunPass).toHaveBeenCalledTimes(2)
	})

	it("unsubscribing the last subscriber before the delay cancels the first pass", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		const stop = subscribeReportingReconciliation(() => "/session-cwd")
		await stop()
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(mockedRunPass).not.toHaveBeenCalled()
	})

	it("a subscriber joining inside the window drains durable updates without kicking off the scan", async () => {
		// The window must stay open for the whole test, even on a slow runner.
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "60000")
		const first = vi.fn()
		const second = vi.fn()
		mockedReadChanges.mockReturnValue([
			{
				workId: "11111111-1111-4111-8111-111111111111",
				sessionId: "session-1",
				cwd: "/repository-a",
				repository: "/repository-a/.git",
				worktree: "/repository-a",
				sha: "a".repeat(40),
				pullRequests: [],
			},
		])
		stops.push(subscribePullRequestReconciliation({ onPullRequest: first }))
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(first).toHaveBeenCalledOnce()
		// Joining mid-window: still no scan, but the durable drain broadcasts to
		// every current subscriber — the first hears the update again.
		stops.push(subscribePullRequestReconciliation({ onPullRequest: second }))
		await Promise.resolve()
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(second).toHaveBeenCalledOnce()
		expect(first).toHaveBeenCalledTimes(2)
	})

	it("a subscriber joining after the window still gets an immediate tick", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "60")
		const releases = trackPassReleases()
		const report = vi.fn(() => "/session-cwd")
		stops.push(
			subscribeReportingReconciliation(() => {
				report()
				return "/session-cwd"
			}),
		)
		// Wait for the pass, not a fixed time: after a stall the test timer can
		// run before the pass's first disk call has finished.
		await vi.waitFor(() => expect(report).toHaveBeenCalled(), { timeout: 4_000 })
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).toHaveBeenCalled()
		vi.clearAllMocks()
		stops.push(subscribeReportingReconciliation(report))
		await vi.waitFor(() => expect(report).toHaveBeenCalled(), { timeout: 4_000 })
	})
})

describe("shared file reconciliation", () => {
	it("coalesces immediate refreshes during a running pass without overlap or waiting for the interval", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let active = 0
		let maximum = 0
		passBody = async () => {
			maximum = Math.max(maximum, ++active)
			await gate
			active--
		}
		stops.push(subscribeReportingReconciliation(() => "/session-cwd"))
		try {
			await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
			requestWorkReconciliation()
			requestWorkReconciliation()
			requestWorkReconciliation()
			expect(mockedRunPass).toHaveBeenCalledOnce()
			finish()
			await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledTimes(2))
			expect(maximum).toBe(1)
		} finally {
			finish()
		}
	})
	it("requeues a channel subscriber that joins a frozen pass", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		passBody = async () => gate
		subscribe()
		try {
			await vi.waitFor(() => expect(passInputs.length).toBe(1))
			stops.push(subscribeCostReconciliation())
			expect(passInputs[0].costs).toBeUndefined()
			finish()
			await vi.waitFor(() => expect(passInputs.length).toBe(2))
			expect(passInputs[1].costs).toEqual({ signal: expect.any(AbortSignal) })
		} finally {
			finish()
		}
	})
	it("discards a requested refresh when the last subscriber shuts down", async () => {
		passBody = async (_input, io) => {
			await aborted(io.signal)
		}
		const stop = subscribeReportingReconciliation(() => "/session-cwd")
		stops.push(stop)
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
		requestWorkReconciliation()
		await stop()
		requestWorkReconciliation()
		expect(mockedRunPass).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})
	it("enables exactly the subscribed channels and reads the reporting cwd fresh every pass", async () => {
		let cwd: string | undefined = "/first-cwd"
		subscribe()
		stops.push(subscribeCostReconciliation())
		const stopReporting = subscribeReportingReconciliation(() => cwd)
		stops.push(stopReporting)
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		expect(passInputs[0].files).toBe(true)
		expect(passInputs[0].costs).toEqual({ signal: expect.any(AbortSignal) })
		expect(passInputs[0].pullRequests).toBeUndefined()
		expect(passInputs[0].reporting).toEqual({ cwd: "/first-cwd", signal: expect.any(AbortSignal) })
		// The old onReport closure read its captured context at every pass; the
		// cwd getter is read fresh at every pass the same way.
		cwd = "/second-cwd"
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
		expect(passInputs[1].reporting).toEqual({ cwd: "/second-cwd", signal: expect.any(AbortSignal) })
		// A reporting subscriber leaving without its cwd stops the channel entirely.
		cwd = undefined
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(3))
		expect(passInputs[2].reporting).toBeUndefined()
		expect(passInputs[2].files).toBe(true)
	})
	it("aborts only the reporting subscription's channel and keeps the supervisor running", async () => {
		subscribe()
		let reportSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.reporting?.signal) {
				reportSignal = input.reporting.signal
				await aborted(input.reporting.signal)
			}
		}
		const stop = subscribeReportingReconciliation(() => "/session-cwd")
		stops.push(stop)
		await vi.waitFor(() => expect(reportSignal).toBeDefined())
		await stop()
		expect(reportSignal?.aborted).toBe(true)
		expect(vi.getTimerCount()).toBe(1)
	})
	it("keeps a partial stop pending until the cancelled channel's pass has drained", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let costSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.costs && typeof input.costs === "object" && input.costs.signal) {
				costSignal = input.costs.signal
				await gate
				// Drain after the abort: the cancelled channel's body is still running.
				expect(input.costs.signal.aborted).toBe(true)
			}
		}
		subscribe()
		const stopCost = subscribeCostReconciliation()
		try {
			await vi.waitFor(() => expect(costSignal).toBeDefined())
			let stopped = false
			const draining = stopCost().then(() => {
				stopped = true
			})
			await vi.waitFor(() => expect(costSignal?.aborted).toBe(true))
			// A buggy stop() that skips the drain settles within a few microtasks;
			// settle those before asserting the stop is still pending.
			await new Promise((resolve) => setTimeout(resolve, 10))
			expect(stopped).toBe(false)
			finish()
			await draining
			expect(stopped).toBe(true)
		} finally {
			finish()
			await stopCost()
		}
	})
	it("requeues the reporting channel when a reporting session leaves mid-pass", async () => {
		let reportingCwd: string | undefined
		passBody = async (input) => {
			if (input.reporting?.signal) {
				reportingCwd = input.reporting.cwd
				await aborted(input.reporting.signal)
			}
		}
		subscribe()
		const stopA = subscribeReportingReconciliation(() => "/a-cwd")
		const stopB = subscribeReportingReconciliation(() => "/b-cwd")
		try {
			await vi.waitFor(() => expect(passInputs.length).toBe(1))
			expect(passInputs[0].reporting?.cwd).toBe("/a-cwd")
			// A leaves while its pass is still in flight and B remains subscribed: the
			// in-flight pass must stop delivering with A's cwd, and the requeued pass
			// resolves B's cwd — the old scan() selected onReport just before the
			// reporting channel ran.
			await stopA()
			expect(reportingCwd).toBe("/a-cwd")
			await vi.waitFor(() => expect(passInputs.length).toBe(2))
			expect(passInputs[1].reporting?.cwd).toBe("/b-cwd")
		} finally {
			await stopA()
			await stopB()
		}
	})
	it("requeues a pass for a reporting session that joins mid-pass", async () => {
		let finishFirst!: () => void
		const gate = new Promise<void>((resolve) => {
			finishFirst = resolve
		})
		passBody = async () => {
			await gate
		}
		subscribe()
		try {
			await vi.waitFor(() => expect(passInputs.length).toBe(1))
			expect(passInputs[0].reporting).toBeUndefined()
			// A reporting session joining mid-pass is not in the frozen snapshot: the
			// next pass must deliver for it instead of waiting a whole interval.
			const stopB = subscribeReportingReconciliation(() => "/b-cwd")
			try {
				finishFirst()
				await vi.waitFor(() => expect(passInputs.length).toBe(2))
				expect(passInputs[1].reporting?.cwd).toBe("/b-cwd")
			} finally {
				await stopB()
			}
		} finally {
			finishFirst()
		}
	})
	it("routes pull-request channel errors to the PR subscribers only", async () => {
		const onError = vi.fn()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const lookupError = new Error("PR lookup unavailable")
		subscribe()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		// The pass calls the channel's onError; the supervisor forwards it to the
		// PR subscribers (the old reportError owner routing).
		await passInputs[0].pullRequests?.onError?.(lookupError)
		expect(onError).toHaveBeenCalledExactlyOnceWith(lookupError)
		expect(warn).not.toHaveBeenCalled()
	})
	it("runs in-process subscriber callbacks and their follow-up work outside the pass context", async () => {
		const marker = new AsyncLocalStorage<string>()
		const observations: { label: string; store: string | undefined }[] = []
		const observe = (label: string) => observations.push({ label, store: marker.getStore() })
		const update: WorkPullRequestUpdate = {
			workId: "11111111-1111-4111-8111-111111111111",
			sessionId: "session-1",
			cwd: "/repository-a",
			repository: "/repository-a/.git",
			worktree: "/repository-a",
			sha: "a".repeat(40),
			pullRequests: [],
		}
		passBody = async (input) => {
			await marker.run("inside-pass", async () => {
				await input.pullRequests?.onUpdate?.(update)
				await input.pullRequests?.onError?.(new Error("x"))
			})
		}
		stops.push(
			subscribePullRequestReconciliation({
				onPullRequest: () => {
					observe("update direct")
					void Promise.resolve().then(() => observe("update promise"))
					setTimeout(() => observe("update timer"), 0)
				},
				onError: () => {
					observe("error direct")
					void Promise.resolve().then(() => observe("error promise"))
					setTimeout(() => observe("error timer"), 0)
				},
			}),
		)
		await vi.waitFor(() => expect(observations).toHaveLength(6))
		expect(observations.map((observation) => observation.label).sort()).toEqual(
			["update direct", "update promise", "update timer", "error direct", "error promise", "error timer"].sort(),
		)
		expect(observations.every((observation) => observation.store === undefined)).toBe(true)
		marker.run("inside-pass", () => expect(marker.getStore()).toBe("inside-pass"))
	})

	it("retries a failed pass on the next interval without console warnings", async () => {
		const onError = vi.fn()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		passError = new Error("Could not save cost report")
		const releases = trackPassReleases()
		subscribe()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		stops.push(subscribeCostReconciliation())
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(onError).not.toHaveBeenCalled()
		expect(warn).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
	})
	it("threads the pass result's rotation and continuation progress into the next pass", async () => {
		const progress: ContinuationProgress = { nextContinuation: "journal-a" }
		passResult = { nextRepository: "/repository-b", channels: okChannels(), progress }
		subscribe()
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		expect(passInputs[0].nextRepository).toBeUndefined()
		expect(passInputs[0].progress).toBeUndefined()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
		// The supervisor persisted the returned rotation and progress and handed
		// them back — the old owner.nextRepository / owner-as-ContinuationProgress.
		expect(passInputs[1].nextRepository).toBe("/repository-b")
		expect(passInputs[1].progress).toBe(progress)
	})
	it("passes lease loss into the pass and prevents work after the compromise", async () => {
		let compromised: locks.LockOptions["onCompromised"]
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return async () => {}
		})
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let assertLease: (() => void) | undefined
		const published = vi.fn()
		passBody = async (_input, io) => {
			assertLease = io.assertLease
			await gate
			io.assertLease()
			published()
		}
		const stop = subscribe()
		try {
			await vi.waitFor(() => expect(assertLease).toBeDefined())
			compromised?.(Object.assign(new Error("Lease lost"), { code: "ECOMPROMISED" }))
			finish()
			await stop()
			expect(published).not.toHaveBeenCalled()
		} finally {
			finish()
		}
	})
	it("uses the same worker for costs and aborts only cost work when its subscriber leaves", async () => {
		let costSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.costs && typeof input.costs === "object" && input.costs.signal) {
				costSignal = input.costs.signal
				await aborted(input.costs.signal)
			}
		}
		const releases = trackPassReleases()
		subscribe()
		const stop = subscribeCostReconciliation()
		stops.push(stop)
		await vi.waitFor(() => expect(costSignal).toBeDefined())
		await stop()
		expect(costSignal?.aborted).toBe(true)
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
		// The cost channel left with its subscriber; files reconciliation continues.
		expect(passInputs[1].costs).toBeUndefined()
		expect(passInputs[1].files).toBe(true)
	})
	it("does not read PR records or enable the PR channel when only file reconciliation is subscribed", async () => {
		subscribe()
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		expect(passInputs[0].pullRequests).toBeUndefined()
		expect(mockedReadChanges).not.toHaveBeenCalled()
	})
	it("stops only PR network work while local reconciliation remains subscribed", async () => {
		let prSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.pullRequests?.signal) {
				prSignal = input.pullRequests.signal
				await aborted(input.pullRequests.signal)
			}
		}
		const releases = trackPassReleases()
		subscribe()
		const stopPr = subscribePr()
		await vi.waitFor(() => expect(prSignal).toBeDefined())
		await stopPr()
		expect(prSignal?.aborted).toBe(true)
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
		// The PR channel left with its subscriber; file reconciliation keeps running.
		expect(passInputs[1].pullRequests).toBeUndefined()
		expect(passInputs[1].files).toBe(true)
	})
	it("shows another process's saved results while that process owns the lookup lease", async () => {
		const path = join(directory, "work-attribution")
		mkdirSync(path)
		const release = await locks.lock(path)
		const update = {
			workId: "11111111-1111-4111-8111-111111111111",
			sessionId: "other-process",
			cwd: "/repo",
			repository: "/repo/.git",
			worktree: "/repo",
			sha: "a".repeat(40),
			pullRequests: [],
			prLookup: { status: "pending" as const, checkedAt: new Date().toISOString() },
		}
		mockedReadChanges.mockReturnValue([update])
		const onPullRequest = vi.fn()
		const stop = subscribePullRequestReconciliation({ onPullRequest })
		stops.push(stop)
		try {
			await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledWith(update))
			expect(mockedRunPass).not.toHaveBeenCalled()
			const failed = {
				...update,
				prLookup: { status: "error" as const, checkedAt: new Date().toISOString(), error: "Run gh auth login" },
			}
			mockedReadChanges.mockReturnValue([failed])
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
			await vi.waitFor(() => expect(onPullRequest).toHaveBeenLastCalledWith(failed))
			expect(mockedRunPass).not.toHaveBeenCalled()
		} finally {
			await stop()
			await release()
		}
	})

	it("enables the PR channel without file subscribers (Bash-only commits)", async () => {
		subscribePr()
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		expect(passInputs[0].pullRequests).toEqual({
			onUpdate: expect.any(Function),
			onError: expect.any(Function),
			signal: expect.any(AbortSignal),
		})
		expect(passInputs[0].files).toBeUndefined()
	})

	it("aborts and drains the GitHub lookup when its owner shuts down", async () => {
		let prSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.pullRequests?.signal) {
				prSignal = input.pullRequests.signal
				await aborted(input.pullRequests.signal)
			}
		}
		const stop = subscribePr()
		await vi.waitFor(() => expect(prSignal).toBeDefined())
		await stop()
		expect(prSignal?.aborted).toBe(true)
	})
	it("starts a new scan when another top-level session subscribes after the owner became idle", async () => {
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		subscribe()
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
	})

	it("uses one owner for startup and periodic scans and releases it after the last subscriber", async () => {
		const first = subscribe()
		const second = subscribe()
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
		await first()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(2))
		await second()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		expect(passInputs.length).toBe(2)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("does not overlap scans and aborts then drains only when the last subscriber leaves", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let passSignal: AbortSignal | undefined
		passBody = async (_input, io) => {
			passSignal = io.signal
			await gate
		}
		const first = subscribe()
		const last = subscribe()
		try {
			await vi.waitFor(() => expect(passSignal).toBeDefined())
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS * 2)
			expect(passInputs.length).toBe(1)
			await first()
			expect(passSignal?.aborted).toBe(false)
			let stopped = false
			const drained = last().then(() => {
				stopped = true
			})
			await Promise.resolve()
			expect(passSignal?.aborted).toBe(true)
			expect(stopped).toBe(false)
			finish()
			await drained
			expect(stopped).toBe(true)
		} finally {
			finish()
		}
	})

	it("stops waiting for a cancelled pass after the drain bound and does not overlap it", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let passSignal: AbortSignal | undefined
		// A request already in flight that does not end with the abort.
		passBody = async (_input, io) => {
			passSignal = io.signal
			await gate
		}
		const releases = trackPassReleases()
		const stop = subscribe()
		try {
			await vi.waitFor(() => expect(passSignal).toBeDefined())
			const started = performance.now()
			await stop()
			expect(performance.now() - started).toBeGreaterThanOrEqual(STOP_DRAIN_WAIT_MS - 50)
			expect(passSignal?.aborted).toBe(true)
			// The pass is still running and still holds the lease.
			expect(releases()).toBe(0)
			passBody = undefined
			subscribe()
			await vi.waitFor(() => expect(locks.lock).toHaveBeenCalledTimes(2))
			await expect(vi.mocked(locks.lock).mock.results[1].value).rejects.toMatchObject({ code: "ELOCKED" })
			expect(passInputs.length).toBe(1)
			finish()
			await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
			await vi.waitFor(() => expect(passInputs.length).toBe(2))
		} finally {
			finish()
		}
	}, 15_000)

	it("stops waiting for a cancelled channel after the drain bound while the supervisor keeps running", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let costSignal: AbortSignal | undefined
		passBody = async (input) => {
			if (input.costs && typeof input.costs === "object" && input.costs.signal) {
				costSignal = input.costs.signal
				await gate
			}
		}
		const releases = trackPassReleases()
		subscribe()
		const stopCost = subscribeCostReconciliation()
		try {
			await vi.waitFor(() => expect(costSignal).toBeDefined())
			const started = performance.now()
			await stopCost()
			expect(performance.now() - started).toBeGreaterThanOrEqual(STOP_DRAIN_WAIT_MS - 50)
			expect(costSignal?.aborted).toBe(true)
			expect(releases()).toBe(0)
		} finally {
			finish()
		}
	}, 15_000)

	it("skips another process's lease without waiting and retries on the next interval", async () => {
		const path = join(directory, "work-attribution")
		mkdirSync(path)
		const release = await locks.lock(path)
		const attempt = vi.spyOn(locks, "lock")
		subscribe()
		try {
			await vi.waitFor(() => expect(attempt).toHaveBeenCalledTimes(1))
			await vi.waitFor(() => expect(attempt.mock.results[0].value).rejects.toMatchObject({ code: "ELOCKED" }))
			expect(passInputs.length).toBe(0)
		} finally {
			await release()
		}
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs.length).toBe(1))
	})

	it("cancels and prevents publication if the cross-process lease is lost", async () => {
		let compromised: locks.LockOptions["onCompromised"]
		const release = vi.fn(async () => {})
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return release
		})
		const published = vi.fn()
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let passSignal: AbortSignal | undefined
		passBody = async (_input, io) => {
			passSignal = io.signal
			await gate
			io.assertLease()
			published()
		}
		const stop = subscribe()
		try {
			await vi.waitFor(() => expect(passSignal).toBeDefined())
			compromised?.(Object.assign(new Error("lease stolen"), { code: "ECOMPROMISED" }))
			expect(passSignal?.aborted).toBe(true)
			finish()
			await stop()
			expect(published).not.toHaveBeenCalled()
			expect(release).not.toHaveBeenCalled()
		} finally {
			finish()
		}
	})
})

describe("reconciliation status", () => {
	function savedStatus(): ReconciliationStatus {
		const status = readReconciliationStatus(directory)
		if (!status) throw new Error("Missing reconciliation status")
		return status
	}

	function storedStatus(fields: Partial<ReconciliationStatus> = {}): ReconciliationStatus {
		return {
			version: 1,
			pid: process.pid,
			mode: "inline",
			inlineReason: "source-run",
			lastPassOutcome: "completed",
			recentCrashes: 0,
			updatedAt: 123,
			...fields,
		}
	}

	it("records a completed worker pass with the worker pid and build", async () => {
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({
			version: 1,
			pid: process.pid,
			mode: "worker",
			worker: { pid: process.pid, build: workerLaunch.build },
			lastPassOutcome: "completed",
			lastPassAt: expect.any(Number),
			recentCrashes: 0,
			updatedAt: expect.any(Number),
		})
	})

	it.each(["seam", "source-run"] as const)("records inline mode for launch reason %s", async (reason) => {
		mockedAcquireEpoch.mockReturnValue(7)
		mockedResolveWorkerLaunch.mockReturnValue({ reason })
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({
			mode: "inline",
			inlineReason: reason,
			lastPassOutcome: "completed",
		})
	})

	it.each([
		"unpinned",
		"no-worker-file",
		"build-mismatch",
	] as const)("defers the pass instead of running it in the session for launch reason %s", async (reason) => {
		mockedAcquireEpoch.mockReturnValue(7)
		mockedResolveWorkerLaunch.mockReturnValue({ reason })
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).not.toHaveBeenCalled()
		const status = savedStatus()
		expect(status).toMatchObject({ mode: "deferred", deferredReason: reason, lastPassOutcome: "canceled" })
		expect(status.inlineReason).toBeUndefined()
	})

	it("records a spawn failure, its deferred pass, and its metric", async () => {
		enableWorker()
		workerError = new WorkerFailure("spawn", "spawn failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({
			mode: "deferred",
			deferredReason: "spawn",
			lastPassOutcome: "canceled",
		})
		expect(mockedTrackPRCostMetric).toHaveBeenCalledExactlyOnceWith({ kind: "workerFallback", outcome: "spawn" })
	})

	it("records a handshake fallback metric", async () => {
		enableWorker()
		workerError = new WorkerFailure("handshake", "handshake failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedTrackPRCostMetric).toHaveBeenCalledExactlyOnceWith({
			kind: "workerFallback",
			outcome: "handshake",
		})
	})

	it.each(["crash", "timeout"] as const)("records a worker %s failure metric and failed status", async (kind) => {
		enableWorker()
		workerError = new WorkerFailure(kind, `worker ${kind}`)
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({ mode: "worker", lastPassOutcome: "failed", recentCrashes: 1 })
		expect(mockedTrackPRCostMetric).toHaveBeenCalledExactlyOnceWith({ kind: "workerFailure", outcome: kind })
	})

	it("keeps the last completion after one crash and records crashes on the third", async () => {
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const lastPassAt = savedStatus().lastPassAt
		expect(lastPassAt).toBeDefined()
		workerError = new WorkerFailure("crash", "worker crashed")

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({
			mode: "worker",
			lastPassOutcome: "failed",
			lastPassAt,
			recentCrashes: 1,
		})

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(4), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(savedStatus()).toMatchObject({
			mode: "deferred",
			deferredReason: "crashes",
			lastPassOutcome: "canceled",
			lastPassAt,
			recentCrashes: 3,
		})
		expect(mockedTrackPRCostMetric).toHaveBeenCalledTimes(4)
		expect(mockedTrackPRCostMetric).toHaveBeenCalledWith({ kind: "workerFailure", outcome: "crash" })
		expect(mockedTrackPRCostMetric).toHaveBeenLastCalledWith({ kind: "workerFallback", outcome: "crashes" })
	})

	it("records a canceled worker pass without advancing the last completion", async () => {
		enableWorker()
		let calls = 0
		let finishThird!: () => void
		const third = new Promise<void>((resolve) => {
			finishThird = resolve
		})
		workerBody = async () => {
			calls++
			if (calls === 2) return { outcome: "canceled", channels: { files: { outcome: "canceled" } } }
			if (calls === 3) await third
			return { outcome: "ok", channels: {} }
		}
		const releases = trackPassReleases()
		subscribe()
		try {
			await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
			const lastPassAt = savedStatus().lastPassAt
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
			await vi.waitFor(() => expect(workerPassCalls()).toBe(3))
			expect(savedStatus()).toMatchObject({
				mode: "worker",
				lastPassOutcome: "canceled",
				lastPassAt,
			})
		} finally {
			finishThird()
		}
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
	})

	it("records a resolved failed worker pass without advancing the last completion", async () => {
		enableWorker()
		let calls = 0
		workerBody = async () => {
			calls++
			if (calls === 2) return { outcome: "failed", channels: { files: { outcome: "failed", error: "boom" } } }
			return { outcome: "ok", channels: {} }
		}
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const lastPassAt = savedStatus().lastPassAt
		expect(lastPassAt).toBeDefined()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({ mode: "worker", lastPassOutcome: "failed", lastPassAt })
	})

	it("records a resolved failed inline pass without advancing the last completion", async () => {
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const lastPassAt = savedStatus().lastPassAt
		expect(savedStatus()).toMatchObject({ mode: "inline", lastPassOutcome: "completed" })
		passResult = { channels: { ...okChannels(), files: { outcome: "failed", error: "boom" } }, progress: {} }
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({ mode: "inline", lastPassOutcome: "failed", lastPassAt })
		expect(savedStatus().failedChannels).toEqual([{ channel: "files", error: "boom" }])
	})

	it("does not overwrite another lease holder's status", async () => {
		const path = join(directory, "work-attribution")
		mkdirSync(path)
		const original = storedStatus()
		writeReconciliationStatus(directory, original)
		const release = await locks.lock(path)
		const attempt = vi.spyOn(locks, "lock")
		subscribe()
		try {
			await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce())
			await expect(attempt.mock.results[0].value).rejects.toMatchObject({ code: "ELOCKED" })
			expect(savedStatus()).toEqual(original)
		} finally {
			await release()
		}
	})

	it("keeps the previous status byte-for-byte when the ledger writer is busy", async () => {
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const statusPath = reconciliationStatusPath(directory)
		const original = readFileSync(statusPath)
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
		})

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readFileSync(statusPath)).toEqual(original)
	})

	it("does not create a status when a busy ledger writer skips the first pass", async () => {
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
		})
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(existsSync(reconciliationStatusPath(directory))).toBe(false)
	})

	it.each([
		"worker",
		"inline",
	] as const)("keeps the previous status byte-for-byte when the %s pass loses the lease", async (mode) => {
		let compromised: locks.LockOptions["onCompromised"]
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return async () => {}
		})
		const statusPath = reconciliationStatusPath(directory)
		writeReconciliationStatus(directory, storedStatus())
		const original = readFileSync(statusPath)
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		if (mode === "worker") {
			enableWorker()
			workerBody = async () => {
				await gate
				throw new WorkerFailure("stopped", "worker stopped")
			}
		} else {
			passBody = async (_input, io) => {
				await gate
				io.assertLease()
			}
		}
		subscribe()
		if (mode === "worker") await vi.waitFor(() => expect(workerPassCalls()).toBe(1))
		else await vi.waitFor(() => expect(passInputs).toHaveLength(1))

		compromised?.(Object.assign(new Error("lease lost"), { code: "ECOMPROMISED" }))
		finish()
		await vi.waitFor(
			() => expect(mockedDebug).toHaveBeenCalledWith("Reconciliation unavailable: %o", expect.any(Error)),
			{ timeout: RECONCILIATION_WAIT_TIMEOUT_MS },
		)
		expect(readFileSync(statusPath)).toEqual(original)
	})

	it("does not write or record a worker metric after losing the lease", async () => {
		let compromised: locks.LockOptions["onCompromised"]
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return async () => {}
		})
		enableWorker()
		const original = storedStatus()
		writeReconciliationStatus(directory, original)
		let rejectWorker!: (error: unknown) => void
		workerBody = () =>
			new Promise<PassResult>((_resolve, reject) => {
				rejectWorker = reject
			})
		const stop = subscribe()
		await vi.waitFor(() => expect(workerPassCalls()).toBe(1))
		compromised?.(Object.assign(new Error("lease lost"), { code: "ECOMPROMISED" }))
		rejectWorker(new WorkerFailure("crash", "worker crashed"))
		await stop()
		expect(savedStatus()).toEqual(original)
		expect(mockedTrackPRCostMetric).not.toHaveBeenCalled()
	})

	it("does not record a metric for a stopped worker", async () => {
		enableWorker()
		workerError = new WorkerFailure("stopped", "worker stopped")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedTrackPRCostMetric).not.toHaveBeenCalled()
	})

	it("records a stopped worker as a canceled pass without advancing the last completion", async () => {
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const lastPassAt = savedStatus().lastPassAt
		expect(lastPassAt).toBeDefined()
		workerError = new WorkerFailure("stopped", "worker stopped")

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(savedStatus()).toMatchObject({
			mode: "worker",
			lastPassOutcome: "canceled",
			lastPassAt,
		})
		expect(mockedTrackPRCostMetric).not.toHaveBeenCalled()
	})

	it("does not fail a pass when the status cannot be written", async () => {
		mkdirSync(reconciliationStatusPath(directory), { recursive: true })
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).toHaveBeenCalledOnce()
	})

	it("exposes the supervisor start time until the last subscriber stops", async () => {
		const stop = subscribe()
		expect(reconciliationStartedAt()).toEqual(expect.any(Number))
		await stop()
		expect(reconciliationStartedAt()).toBeUndefined()
	})
})

describe("worker mode", () => {
	it("passes an epoch in-process when granted and omits the key otherwise", async () => {
		mockedAcquireEpoch.mockReturnValue(11)
		subscribe()
		await vi.waitFor(() => expect(passInputs).toHaveLength(1))
		expect(passInputs[0].epoch).toBe(11)

		mockedAcquireEpoch.mockReturnValue(undefined)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(passInputs).toHaveLength(2))
		expect(passInputs[1]).not.toHaveProperty("epoch")
		expect(mockedResolveWorkerLaunch).toHaveBeenCalledOnce()
	})

	it("runs in-process without an epoch when granting one throws", async () => {
		mockedAcquireEpoch.mockImplementation(() => {
			throw new Error("epoch unavailable")
		})
		subscribe()
		await vi.waitFor(() => expect(passInputs).toHaveLength(1))
		expect(passInputs[0]).not.toHaveProperty("epoch")
		expect(mockedResolveWorkerLaunch).not.toHaveBeenCalled()
	})

	it.each([
		["SQLITE_BUSY", Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })],
		["LedgerBusyError", Object.assign(new Error("ledger busy"), { name: "LedgerBusyError" })],
	])("skips and releases a pass when the writer grant reports %s", async (_name, busyError) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw busyError
		})
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(workerPassCalls()).toBe(0)
		expect(mockedAcquireEpoch).toHaveBeenCalledOnce()

		await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS)
		await vi.waitFor(() => expect(passInputs).toHaveLength(1))
		expect(mockedAcquireEpoch).toHaveBeenCalledTimes(2)
	})

	it("keeps a live worker idle when a later writer grant is busy", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const worker = workerMock.instances[0]
		expect(worker.alive).toBe(true)
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
		})

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(1)
		expect(worker.alive).toBe(true)
		expect(worker.kill).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS)
		await vi.waitFor(() => expect(workerPassCalls()).toBe(2))
	})

	it("constructs one worker with the launch metadata and runs the subscribed channels", async () => {
		enableWorker()
		vi.stubEnv("KIMCHI_E2E_COST_REPORT_REFRESH_MS", "2500")
		subscribe()
		subscribePr()
		stops.push(subscribeCostReconciliation())
		stops.push(subscribeReportingReconciliation(() => "/session-cwd"))
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(1))
		const worker = workerMock.instances[0]
		expect(worker.options).toMatchObject({
			launch: workerLaunch,
			agentDir: directory,
			seams: { KIMCHI_E2E_COST_REPORT_REFRESH_MS: "2500" },
			userAgent: expect.stringMatching(/^kimchi\//),
		})
		expect(worker.runPass).toHaveBeenCalledExactlyOnceWith(
			{
				channels: { files: true, pullRequests: true, costs: true, reporting: true },
				nextRepository: undefined,
				reportingCwd: "/session-cwd",
				epoch: 7,
				deadlineMs: WORKER_PASS_DEADLINE_MS,
			},
			expect.any(AbortSignal),
		)
		expect(mockedRunPass).not.toHaveBeenCalled()
	})

	it("sends the nextRepository returned by one worker with the next pass", async () => {
		enableWorker()
		workerResult = { outcome: "ok", channels: {}, nextRepository: "/repository-b" }
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(workerPassCalls()).toBe(2))
		expect(workerMock.instances).toHaveLength(1)
		expect(workerMock.instances[0].runPass.mock.calls[1][0].nextRepository).toBe("/repository-b")
	})

	it("keeps the worker repository rotation when a canceled result omits nextRepository", async () => {
		enableWorker()
		let calls = 0
		workerBody = async () => {
			calls++
			if (calls === 1) return { outcome: "ok", channels: {}, nextRepository: "/repo-b" }
			if (calls === 2) return { outcome: "canceled", channels: { files: { outcome: "canceled" } } }
			return { outcome: "ok", channels: {} }
		}
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(workerPassCalls()).toBe(3))
		expect(workerMock.instances[0].runPass.mock.calls[2][0].nextRepository).toBe("/repo-b")
	})

	it("suppresses and requeues a heartbeat-stalled worker pass with a failed lookup", async () => {
		enableWorker()
		let calls = 0
		workerBody = async () => {
			calls++
			if (calls === 1)
				return {
					outcome: "ok",
					channels: { pullRequests: { outcome: "failed", error: "Refused after 2001 ms" } },
					heartbeatStalled: true,
				}
			return { outcome: "ok", channels: {} }
		}
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(2)
		expect(onError).not.toHaveBeenCalled()
	})

	it("does not record failedChannels for a heartbeat-stalled pass that is rerun silently", async () => {
		enableWorker()
		let calls = 0
		let observed: ReturnType<typeof readReconciliationStatus>
		workerBody = async () => {
			calls++
			if (calls === 1)
				return {
					outcome: "failed",
					channels: { files: { outcome: "failed", error: "Refused after 2001 ms" } },
					heartbeatStalled: true,
				}
			observed = readReconciliationStatus(directory)
			return { outcome: "ok", channels: { files: { outcome: "ok" } } }
		}
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(2)
		expect(observed?.lastPassOutcome).toBe("failed")
		expect(observed?.failedChannels).toBeUndefined()
	})

	it("reports the third consecutive heartbeat-stalled worker pass without requeueing it", async () => {
		enableWorker()
		workerBody = async () => ({
			outcome: "ok",
			channels: { pullRequests: { outcome: "failed", error: "Refused after 2001 ms" } },
			heartbeatStalled: true,
		})
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(3)
		expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("Refused after 2001 ms"))
	})

	it("resets the silent rerun count after an ordinary successful worker pass", async () => {
		enableWorker()
		let calls = 0
		workerBody = async () => {
			calls++
			if (calls === 1 || calls === 3 || calls === 4)
				return {
					outcome: "ok",
					channels: { pullRequests: { outcome: "failed", error: "Refused after 2001 ms" } },
					heartbeatStalled: true,
				}
			return { outcome: "ok", channels: {} }
		}
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(2)
		expect(onError).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(5), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(5)
		expect(onError).not.toHaveBeenCalled()
	})

	it("does not requeue a heartbeat-stalled worker pass whose channels are all ok", async () => {
		enableWorker()
		workerResult = { outcome: "ok", channels: { files: { outcome: "ok" } }, heartbeatStalled: true }
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(1)
	})

	it("reports a failed worker pull-request channel to its subscriber without requeueing", async () => {
		enableWorker()
		workerResult = {
			outcome: "ok",
			channels: { pullRequests: { outcome: "failed", error: "PR lookup unavailable" } },
		}
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("PR lookup unavailable")))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerPassCalls()).toBe(1)
		expect(readReconciliationStatus(directory)?.failedChannels).toEqual([
			{ channel: "pull-requests", error: "PR lookup unavailable" },
		])
	})

	it("records a pass-level worker failure by channel without reporting it as a pull-request error", async () => {
		enableWorker()
		const error = "the pass exceeded its deadline"
		workerResult = {
			outcome: "failed",
			channels: {
				files: { outcome: "failed", error },
				pullRequests: { outcome: "failed", error },
				costs: { outcome: "failed", error },
				reporting: { outcome: "failed", error },
			},
		}
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(onError).not.toHaveBeenCalled()
		expect(readReconciliationStatus(directory)?.failedChannels).toEqual([
			{ channel: "files", error },
			{ channel: "pull-requests", error },
			{ channel: "costs", error },
			{ channel: "reporting", error },
		])
	})

	it.each([
		["files succeeded", { files: { outcome: "ok" as const } }],
		["files was not requested", {}],
	])("reports a pull-request failure sharing a network error with reporting when %s", async (_, extra) => {
		enableWorker()
		const error = "fetch failed"
		workerResult = {
			outcome: "failed",
			channels: {
				...extra,
				pullRequests: { outcome: "failed", error },
				reporting: { outcome: "failed", error },
			},
		}
		const releases = trackPassReleases()
		const onError = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(new Error(error)))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
	})

	it("records files and continuation failures from one worker pass under their own channels", async () => {
		enableWorker()
		workerResult = {
			outcome: "failed",
			channels: {
				files: { outcome: "failed", error: "Work attribution reconciliation time limit exceeded" },
				continuations: { outcome: "failed", error: "Work continuation reconciliation time limit exceeded" },
			},
		}
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readReconciliationStatus(directory)?.failedChannels).toEqual([
			{ channel: "files", error: "Work attribution reconciliation time limit exceeded" },
			{ channel: "continuations", error: "Work continuation reconciliation time limit exceeded" },
		])
	})

	it("drains durable pull-request updates after a worker pass", async () => {
		enableWorker()
		let finish!: (result: PassResult) => void
		workerBody = () =>
			new Promise<PassResult>((resolve) => {
				finish = resolve
			})
		const onPullRequest = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest }))
		await vi.waitFor(() => expect(workerPassCalls()).toBe(1))
		expect(onPullRequest).not.toHaveBeenCalled()
		const update = {
			workId: "11111111-1111-4111-8111-111111111111",
			sessionId: "session-1",
			cwd: "/repository-a",
			repository: "/repository-a/.git",
			worktree: "/repository-a",
			sha: "a".repeat(40),
			pullRequests: [],
		}
		mockedReadChanges.mockReturnValue([update])
		finish({ outcome: "ok", channels: {} })
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
	})

	it("defers after a spawn failure and retries the worker once its backoff has passed", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("spawn", "spawn failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(workerMock.instances[0].kill).toHaveBeenCalledOnce()
		expect(mockedDebug).toHaveBeenCalledWith(
			"Reconcile worker unavailable (%s): %s; deferring passes",
			"spawn",
			"spawn failed",
		)

		requestWorkReconciliation()
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(1)
		expect(mockedResolveWorkerLaunch).toHaveBeenCalledOnce()
		expect(mockedRunPass).not.toHaveBeenCalled()

		workerError = undefined
		await vi.advanceTimersByTimeAsync(WORKER_RETRY_BASE_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(2)
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "worker", lastPassOutcome: "completed" })
	})

	it("doubles the retry delay after a failed retry", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("spawn", "spawn failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(WORKER_RETRY_BASE_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(2)

		await vi.advanceTimersByTimeAsync(WORKER_RETRY_BASE_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(2)

		await vi.advanceTimersByTimeAsync(WORKER_RETRY_BASE_MS)
		await vi.waitFor(() => expect(releases()).toBe(4), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(3)
		expect(mockedRunPass).not.toHaveBeenCalled()
	})

	it("stops doubling the retry delay at its cap", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("spawn", "spawn failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		const attempts = [Date.now()]
		let launched = workerMock.instances.length
		for (let tick = 1; tick <= 90 && attempts.length < 8; tick++) {
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
			await vi.waitFor(() => expect(releases()).toBe(tick + 1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
			if (workerMock.instances.length > launched) {
				launched = workerMock.instances.length
				attempts.push(Date.now())
			}
		}
		const gaps = attempts.slice(1).map((at, index) => at - attempts[index])
		const delays = [30_000, 60_000, 120_000, 240_000, 480_000, WORKER_RETRY_MAX_MS, WORKER_RETRY_MAX_MS]
		expect(gaps).toHaveLength(delays.length)
		// Polling advances the faked clock a little, so a retry lands on the first tick at or after its delay.
		gaps.forEach((gap, index) => {
			expect(gap).toBeGreaterThanOrEqual(delays[index])
			expect(gap).toBeLessThan(delays[index] + RECONCILIATION_INTERVAL_MS)
		})
		expect(mockedRunPass).not.toHaveBeenCalled()
	}, 15_000)

	it("restarts the retry delay from its base after a worker pass completes", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("spawn", "spawn failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })

		workerError = undefined
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(2)
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "worker", lastPassOutcome: "completed" })

		workerError = new WorkerFailure("spawn", "spawn failed")
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "deferred", deferredReason: "spawn" })

		// Without the reset this failure would wait twice the base delay and no worker would start here.
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(4), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(3)
	})

	it("defers after a handshake failure without running the pass in the session", async () => {
		enableWorker()
		workerError = new WorkerFailure("handshake", "handshake failed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances[0].kill).toHaveBeenCalledOnce()
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "deferred", deferredReason: "handshake" })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(1)
		expect(mockedRunPass).not.toHaveBeenCalled()
	})

	it("defers, rather than reconciling in the session, on the third crash in the window", async () => {
		enableWorker()
		workerError = new WorkerFailure("crash", "worker crashed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(mockedRunPass).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(2)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(workerMock.instances).toHaveLength(3)
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "deferred", deferredReason: "crashes" })
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker crashed (%d of %d): %s", 1, 3, "worker crashed")
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker crashed (%d of %d): %s", 2, 3, "worker crashed")
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker crashed (%d of %d): %s", 3, 3, "worker crashed")
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker failed %d times; deferring passes", 3)
	})

	it("does not count crashes older than the crash window", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("crash", "worker crashed")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		vi.setSystemTime(1_000_000 + WORKER_CRASH_WINDOW_MS + 1)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "worker", recentCrashes: 2 })
		expect(workerMock.instances).toHaveLength(3)
		expect(mockedRunPass).not.toHaveBeenCalled()
	})

	it("counts three timeout failures that each span most of the crash window", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
		vi.setSystemTime(1_000_000)
		enableWorker()
		workerError = new WorkerFailure("timeout", "worker timed out")
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		vi.setSystemTime(1_000_000 + 310_000)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(2), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		vi.setSystemTime(Date.now() + 310_000)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(releases()).toBe(3), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readReconciliationStatus(directory)).toMatchObject({
			mode: "deferred",
			deferredReason: "crashes",
			recentCrashes: 3,
		})
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker failed %d times; deferring passes", 3)
	})

	it("kills the worker on lease loss without counting a crash", async () => {
		let compromised: locks.LockOptions["onCompromised"]
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return async () => {}
		})
		enableWorker()
		let rejectWorker!: (error: unknown) => void
		workerBody = () =>
			new Promise<PassResult>((_resolve, reject) => {
				rejectWorker = reject
			})
		const stop = subscribe()
		await vi.waitFor(() => expect(workerPassCalls()).toBe(1))
		compromised?.(Object.assign(new Error("Lease lost"), { code: "ECOMPROMISED" }))
		const worker = workerMock.instances[0]
		expect(worker.kill).toHaveBeenCalledExactlyOnceWith({ force: true })
		workerBody = undefined
		rejectWorker(new WorkerFailure("stopped", "worker killed"))
		await stop()
		expect(mockedRunPass).not.toHaveBeenCalled()

		subscribe()
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(2))
	})

	it("aborts the worker pass when a reporting subscriber joins and runs another pass", async () => {
		enableWorker()
		let firstSignal: AbortSignal | undefined
		let calls = 0
		workerBody = async (_pass, signal) => {
			calls++
			if (calls === 1) {
				firstSignal = signal
				await aborted(signal)
				return { outcome: "canceled", channels: { reporting: { outcome: "canceled" } } }
			}
			return { outcome: "ok", channels: {} }
		}
		stops.push(subscribeReportingReconciliation(() => "/a-cwd"))
		await vi.waitFor(() => expect(firstSignal).toBeDefined())
		stops.push(subscribeReportingReconciliation(() => "/b-cwd"))
		await vi.waitFor(() => expect(firstSignal?.aborted).toBe(true))
		await vi.waitFor(() => expect(workerPassCalls()).toBe(2))
	})

	it("requeues a canceled worker pass only while the supervisor remains subscribed", async () => {
		enableWorker()
		let calls = 0
		workerBody = async () => {
			calls++
			return calls === 1
				? { outcome: "canceled", channels: { files: { outcome: "canceled" } } }
				: { outcome: "ok", channels: {} }
		}
		const stop = subscribe()
		await vi.waitFor(() => expect(workerPassCalls()).toBe(2))
		await stop()

		let finish!: (result: PassResult) => void
		workerBody = () =>
			new Promise<PassResult>((resolve) => {
				finish = resolve
			})
		const lastStop = subscribe()
		await vi.waitFor(() => expect(workerPassCalls()).toBe(3))
		const lastWorker = workerMock.instances[workerMock.instances.length - 1]
		const stopping = lastStop()
		finish({ outcome: "canceled", channels: { files: { outcome: "canceled" } } })
		await stopping
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		expect(lastWorker.runPass).toHaveBeenCalledOnce()
		expect(workerPassCalls()).toBe(3)
	})

	it("stops the worker on the last unsubscribe without exceeding the drain bound", async () => {
		enableWorker()
		let finish!: (result: PassResult) => void
		workerBody = () =>
			new Promise<PassResult>((resolve) => {
				finish = resolve
			})
		const releases = trackPassReleases()
		const stop = subscribe()
		await vi.waitFor(() => expect(workerPassCalls()).toBe(1))
		const worker = workerMock.instances[0]
		worker.stop.mockReturnValue(new Promise<void>(() => {}))
		const started = performance.now()
		await stop()
		expect(worker.stop).toHaveBeenCalledOnce()
		expect(performance.now() - started).toBeGreaterThanOrEqual(STOP_DRAIN_WAIT_MS - 50)
		expect(performance.now() - started).toBeLessThan(STOP_DRAIN_WAIT_MS + 1_000)
		finish({ outcome: "ok", channels: {} })
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
	})

	it("counts abnormal idle exits toward the crash fallback", async () => {
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(1))
		expect(workerMock.instances[0].options.onUnexpectedExit).toBeTypeOf("function")
		workerMock.instances[0].options.onUnexpectedExit?.(new WorkerFailure("crash", "exit code 7"))
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker crashed (%d of %d): %s", 1, 3, "exit code 7")
		await vi.waitFor(() => {
			expect(releases()).toBe(1)
		}, 4_000)

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(2))
		workerMock.instances[1].options.onUnexpectedExit?.(new WorkerFailure("crash", "exit code 7"))
		await vi.waitFor(() => {
			expect(releases()).toBe(2)
		}, 4_000)

		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(3))
		workerMock.instances[2].options.onUnexpectedExit?.(new WorkerFailure("crash", "exit code 7"))
		await vi.waitFor(() => {
			expect(releases()).toBe(3)
		}, 4_000)
		requestWorkReconciliation()
		await vi.waitFor(() => expect(releases()).toBe(4), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(readReconciliationStatus(directory)).toMatchObject({ mode: "deferred", deferredReason: "crashes" })
		expect(mockedRunPass).not.toHaveBeenCalled()
		expect(mockedTrackPRCostMetric).toHaveBeenCalledWith({ kind: "workerFailure", outcome: "crash" })
	})

	it("replaces a live worker when the next build differs", async () => {
		enableWorker()
		subscribe()
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(1))
		mockedResolveWorkerLaunch.mockReturnValue({ launch: { ...workerLaunch, build: "bridge-b" } })
		requestWorkReconciliation()
		await vi.waitFor(() => expect(workerMock.instances[0].kill).toHaveBeenCalledOnce())
		expect(workerMock.instances).toHaveLength(2)
		expect(workerMock.instances[1].options.launch.build).toBe("bridge-b")
	})

	it("retires a live worker when switching to inline reconciliation", async () => {
		enableWorker()
		subscribe()
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(1))
		expect(workerMock.instances[0].alive).toBe(true)
		mockedResolveWorkerLaunch.mockReturnValue({ reason: "source-run" })
		requestWorkReconciliation()
		await vi.waitFor(() => expect(workerMock.instances[0].kill).toHaveBeenCalledOnce())
		expect(readReconciliationStatus(directory)?.mode).toBe("inline")
	})

	it("replaces a worker that is no longer alive on the next pass", async () => {
		enableWorker()
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		workerMock.instances[0].alive = false
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(workerMock.instances).toHaveLength(2))
		expect(workerMock.instances[0].runPass).toHaveBeenCalledOnce()
		expect(workerMock.instances[1].runPass).toHaveBeenCalledOnce()
	})
})

describe("incremental pull-request delivery", () => {
	const update: WorkPullRequestUpdate = {
		workId: "11111111-1111-4111-8111-111111111111",
		sessionId: "session-1",
		cwd: "/repository",
		repository: "/repository/.git",
		worktree: "/repository",
		sha: "a".repeat(40),
		pullRequests: [],
	}

	it("delivers an unchanged snapshot once, with no repeat on later ticks", async () => {
		mockedSnapshot.mockReturnValue([update])
		const onPullRequest = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest }))
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS * 2)
		expect(onPullRequest).toHaveBeenCalledOnce()
		expect(mockedSnapshot).toHaveBeenCalledOnce()
	})

	it("gives a late subscriber the snapshot without rebroadcasting it", async () => {
		mockedSnapshot.mockReturnValue([update])
		const first = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: first }))
		await vi.waitFor(() => expect(first).toHaveBeenCalledOnce())
		const second = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: second }))
		await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(update))
		expect(first).toHaveBeenCalledOnce()
	})

	it("delivers a durable change after a worker pass", async () => {
		enableWorker()
		const releases = trackPassReleases()
		const onPullRequest = vi.fn()
		const secondSubscriber = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest }))
		stops.push(subscribePullRequestReconciliation({ onPullRequest: secondSubscriber }))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		mockedReadChanges.mockReturnValueOnce([update])
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
		expect(secondSubscriber).toHaveBeenCalledExactlyOnceWith(update)
	})

	it("does not read changes before hydration completes", async () => {
		let hydrate!: () => void
		mockedHydrate.mockReturnValue(
			new Promise<void>((resolve) => {
				hydrate = resolve
			}),
		)
		const onPullRequest = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest }))
		await Promise.resolve()
		expect(mockedReadChanges).not.toHaveBeenCalled()
		mockedSnapshot.mockReturnValue([update])
		hydrate()
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
		expect(mockedReadChanges).toHaveBeenCalledOnce()
	})

	it("does not report the previous supervisor's aborted hydration to a new session", async () => {
		let rejectHydration!: (error: unknown) => void
		const sharedHydration = new Promise<void>((_resolve, reject) => {
			rejectHydration = reject
		})
		mockedHydrate.mockReturnValue(sharedHydration)
		const stop = subscribePullRequestReconciliation({ onPullRequest: () => {} })
		await vi.waitFor(() => expect(mockedHydrate).toHaveBeenCalledOnce())
		await stop()
		const onError = vi.fn()
		const onPullRequest = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest, onError }))
		expect(mockedHydrate).toHaveBeenCalledTimes(2)
		expect(mockedHydrate.mock.results[0].value).toBe(mockedHydrate.mock.results[1].value)
		rejectHydration(Object.assign(new Error("previous session aborted"), { name: "AbortError" }))
		await Promise.resolve()
		await Promise.resolve()
		expect(onError).not.toHaveBeenCalled()
		mockedHydrate.mockResolvedValue(undefined)
		mockedSnapshot.mockReturnValue([update])
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
		expect(onError).not.toHaveBeenCalled()
	})

	it("aborts hydration and delivers nothing after the last subscriber stops", async () => {
		let hydrate!: () => void
		mockedHydrate.mockReturnValue(
			new Promise<void>((resolve) => {
				hydrate = resolve
			}),
		)
		const onPullRequest = vi.fn()
		const stop = subscribePullRequestReconciliation({ onPullRequest })
		await vi.waitFor(() => expect(mockedHydrate).toHaveBeenCalledOnce())
		await stop()
		expect(mockedHydrate.mock.calls[0][1]?.aborted).toBe(true)
		mockedSnapshot.mockReturnValue([update])
		hydrate()
		await Promise.resolve()
		await Promise.resolve()
		expect(onPullRequest).not.toHaveBeenCalled()
	})

	it("retries a rejected hydration without leaking an unhandled rejection", async () => {
		mockedHydrate.mockRejectedValueOnce(new Error("temporary ledger read failure"))
		const onError = vi.fn()
		const onPullRequest = vi.fn()
		stops.push(subscribePullRequestReconciliation({ onPullRequest, onError }))
		await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())
		mockedHydrate.mockResolvedValue(undefined)
		mockedSnapshot.mockReturnValue([update])
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledExactlyOnceWith(update))
		expect(onError).toHaveBeenCalledOnce()
	})
})

describe("non-blocking writer retries", () => {
	it("uses a zero busy window, retries at most five consecutive times, and resets after success", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
		const busy = Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
		mockedAcquireEpoch.mockImplementation(() => {
			throw busy
		})
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		for (let attempts = 2; attempts <= WRITER_BUSY_RETRY_LIMIT; attempts++) {
			await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS)
			await vi.waitFor(() => expect(mockedAcquireEpoch).toHaveBeenCalledTimes(attempts))
			await vi.waitFor(() => expect(releases()).toBe(attempts), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		}
		expect(mockedAcquireEpoch).toHaveBeenCalledWith(directory, { busyMs: 0 })
		await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS * 5)
		expect(mockedAcquireEpoch).toHaveBeenCalledTimes(WRITER_BUSY_RETRY_LIMIT)
		expect(mockedRunPass).not.toHaveBeenCalled()

		mockedAcquireEpoch.mockReturnValue(7)
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw busy
		})
		requestWorkReconciliation()
		await vi.waitFor(() => expect(mockedAcquireEpoch).toHaveBeenCalledTimes(WRITER_BUSY_RETRY_LIMIT + 2))
		await vi.waitFor(() => expect(releases()).toBe(WRITER_BUSY_RETRY_LIMIT + 2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS)
		await vi.waitFor(() => expect(mockedAcquireEpoch).toHaveBeenCalledTimes(WRITER_BUSY_RETRY_LIMIT + 3))
	})

	it("requeues behind a busy retry without overlapping the previous scan's release", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
		const actualLock = locks.lock
		let releaseHeld!: () => void
		vi.spyOn(locks, "lock").mockImplementationOnce(async (...args) => {
			const release = await actualLock(...args)
			return async () => {
				await new Promise<void>((resolve) => {
					releaseHeld = resolve
				})
				await release()
			}
		})
		mockedAcquireEpoch.mockImplementationOnce(() => {
			throw Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
		})
		subscribe()
		await vi.waitFor(() => expect(mockedAcquireEpoch).toHaveBeenCalledOnce())
		await vi.advanceTimersByTimeAsync(WRITER_BUSY_RETRY_MS)
		expect(mockedAcquireEpoch).toHaveBeenCalledOnce()
		expect(mockedRunPass).not.toHaveBeenCalled()
		releaseHeld()
		await vi.waitFor(() => expect(mockedAcquireEpoch).toHaveBeenCalledTimes(2))
		await vi.waitFor(() => expect(mockedRunPass).toHaveBeenCalledOnce())
	})
})
