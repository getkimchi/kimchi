import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as locks from "proper-lockfile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as pullRequests from "../pull-request-status/pull-requests.js"
import * as costs from "./cost-sync.js"
import * as transitions from "./file-transitions.js"
import * as continuations from "./links.js"
import {
	RECONCILIATION_INTERVAL_MS,
	requestWorkReconciliation,
	resolveFirstTickDelayMs,
	resolveReconciliationIntervalMs,
	subscribeCostReconciliation,
	subscribeFileReconciliation,
	subscribePullRequestReconciliation,
	subscribeReportingReconciliation,
} from "./reconcile-supervisor.js"

vi.mock("proper-lockfile", async (original) => ({ ...(await original<typeof locks>()) }))
vi.mock("./file-transitions.js", () => ({
	knownTransitionRepositories: vi.fn(),
	reconcileRepositoryTransitions: vi.fn(),
}))
vi.mock("../pull-request-status/pull-requests.js", () => ({
	reconcileWorkPullRequests: vi.fn(),
	readWorkPullRequestUpdates: vi.fn(),
}))
vi.mock("./cost-sync.js", () => ({ reconcileWorkCosts: vi.fn() }))
vi.mock("./links.js", () => ({ reconcileWorkContinuations: vi.fn() }))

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
	directory = mkdtempSync(join(tmpdir(), "kimchi-reconcile-"))
	vi.stubEnv("PI_CODING_AGENT_DIR", directory)
	// Existing behaviour tests subscribe and expect a pass immediately.
	vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "0")
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
	vi.spyOn(transitions, "knownTransitionRepositories").mockReset().mockResolvedValue(["/repository-a", "/repository-b"])
	vi.spyOn(transitions, "reconcileRepositoryTransitions").mockReset().mockResolvedValue()
	vi.mocked(pullRequests.reconcileWorkPullRequests).mockReset().mockResolvedValue()
	vi.mocked(pullRequests.readWorkPullRequestUpdates).mockReset().mockReturnValue([])
	vi.mocked(costs.reconcileWorkCosts).mockReset().mockResolvedValue()
	vi.mocked(continuations.reconcileWorkContinuations).mockReset().mockResolvedValue()
})
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop()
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
		const report = vi.fn(async () => {})
		stops.push(subscribeReportingReconciliation(report))
		await Promise.resolve()
		expect(report).not.toHaveBeenCalled()
		await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
	})

	it("an explicit request inside the window runs the pass once without a duplicate first tick", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		const report = vi.fn(async () => {})
		stops.push(subscribeReportingReconciliation(report))
		requestWorkReconciliation()
		await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
		// Well past the window: the delayed first tick must not re-run a pass.
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(report).toHaveBeenCalledOnce()
	})

	it("a subscriber joining after the window's first pass ticks a fresh pass, not the interval", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		const releases = trackPassReleases()
		const report = vi.fn(async () => {})
		stops.push(subscribeReportingReconciliation(report))
		// An explicit request runs the window's first pass while the delayed tick is pending.
		requestWorkReconciliation()
		await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
		// Let that pass finish before a second view mounts.
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		// The joiner ticks at once — the startup window is over in substance once a pass has run —
		// and the fresh pass serves the reporting channel again instead of waiting for the interval.
		stops.push(subscribeCostReconciliation())
		await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2))
		// The cleared delayed tick never adds a third pass.
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(report).toHaveBeenCalledTimes(2)
	})

	it("unsubscribing the last subscriber before the delay cancels the first pass", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "100")
		const report = vi.fn(async () => {})
		const stop = subscribeReportingReconciliation(report)
		await stop()
		await new Promise((resolve) => setTimeout(resolve, 250))
		expect(report).not.toHaveBeenCalled()
	})

	it("a subscriber joining inside the window drains durable updates without kicking off the scan", async () => {
		// The window must stay open for the whole test, even on a slow runner.
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "60000")
		const first = vi.fn()
		const second = vi.fn()
		vi.mocked(pullRequests.readWorkPullRequestUpdates).mockReturnValue([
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
		expect(pullRequests.reconcileWorkPullRequests).not.toHaveBeenCalled()
		expect(first).toHaveBeenCalledOnce()
		// Joining mid-window: still no scan, but the durable drain broadcasts to
		// every current subscriber — the first hears the update again.
		stops.push(subscribePullRequestReconciliation({ onPullRequest: second }))
		await Promise.resolve()
		expect(pullRequests.reconcileWorkPullRequests).not.toHaveBeenCalled()
		expect(second).toHaveBeenCalledOnce()
		expect(first).toHaveBeenCalledTimes(2)
	})

	it("a subscriber joining after the window still gets an immediate tick", async () => {
		vi.stubEnv("KIMCHI_E2E_FIRST_TICK_DELAY_MS", "60")
		const releases = trackPassReleases()
		const report = vi.fn(async () => {})
		stops.push(subscribeReportingReconciliation(report))
		// Wait for the pass, not a fixed time: after a stall the test timer can
		// run before the pass's first disk call has finished.
		await vi.waitFor(() => expect(report).toHaveBeenCalled(), { timeout: 4_000 })
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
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
		const report = vi.fn(async () => {
			maximum = Math.max(maximum, ++active)
			await gate
			active--
		})
		stops.push(subscribeReportingReconciliation(report))
		try {
			await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
			requestWorkReconciliation()
			requestWorkReconciliation()
			requestWorkReconciliation()
			expect(report).toHaveBeenCalledOnce()
			finish()
			await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2))
			expect(maximum).toBe(1)
		} finally {
			finish()
		}
	})
	it("discards a requested refresh when the last subscriber shuts down", async () => {
		const report = vi.fn(async (_directory: string, signal: AbortSignal) => {
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
		})
		const stop = subscribeReportingReconciliation(report)
		stops.push(stop)
		await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
		requestWorkReconciliation()
		await stop()
		requestWorkReconciliation()
		expect(report).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
	})
	it("runs optional reporting after costs and historical repair and cancels only that subscription", async () => {
		const order: string[] = []
		vi.mocked(costs.reconcileWorkCosts).mockImplementation(async () => {
			order.push("costs")
		})
		vi.mocked(continuations.reconcileWorkContinuations).mockImplementation(async () => {
			order.push("history")
		})
		subscribe()
		stops.push(subscribeCostReconciliation())
		let reportSignal: AbortSignal | undefined
		const stop = subscribeReportingReconciliation(async (_directory, signal, assertLease) => {
			assertLease()
			order.push("reporting")
			reportSignal = signal
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
		})
		stops.push(stop)
		await vi.waitFor(() => expect(order).toEqual(["costs", "history", "reporting"]))
		await stop()
		expect(reportSignal?.aborted).toBe(true)
		expect(vi.getTimerCount()).toBe(1)
	})
	it("runs PR and cost work before a failed historical repair and retries without a PR warning", async () => {
		const order: string[] = []
		const onError = vi.fn()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.mocked(pullRequests.reconcileWorkPullRequests).mockImplementation(async () => {
			order.push("pr")
		})
		vi.mocked(costs.reconcileWorkCosts).mockImplementation(async () => {
			order.push("cost")
		})
		vi.mocked(continuations.reconcileWorkContinuations).mockImplementation(async () => {
			order.push("history")
			throw new Error("Unreadable historical ledger")
		})
		const releases = trackPassReleases()
		subscribe()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		stops.push(subscribeCostReconciliation())
		await vi.waitFor(() => expect(order).toEqual(["pr", "cost", "history"]))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(order).toEqual(["pr", "cost", "history", "pr", "cost", "history"]))
		expect(onError).not.toHaveBeenCalled()
		expect(warn).not.toHaveBeenCalled()
	})

	it("gives historical repair a fresh budget after local Git uses its budget", async () => {
		let now = 0
		vi.spyOn(Date, "now").mockImplementation(() => now)
		vi.mocked(transitions.reconcileRepositoryTransitions).mockImplementation(async (_repository, _signal, budget) => {
			now += 4000
			budget?.()
		})
		const published = vi.fn()
		vi.mocked(continuations.reconcileWorkContinuations).mockImplementation(async (_directory, signal, assertLease) => {
			signal.throwIfAborted()
			assertLease()
			published()
		})
		subscribe()
		await vi.waitFor(() => expect(published).toHaveBeenCalledOnce())
	})

	it("passes lease loss to a historical repair before it can publish", async () => {
		let compromised: locks.LockOptions["onCompromised"]
		vi.spyOn(locks, "lock").mockImplementation(async (_path, options) => {
			compromised = options?.onCompromised
			return async () => {}
		})
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let active: AbortSignal | undefined
		const published = vi.fn()
		vi.mocked(continuations.reconcileWorkContinuations).mockImplementation(async (_directory, signal, assertLease) => {
			active = signal
			await gate
			assertLease()
			published()
		})
		const stop = subscribe()
		try {
			await vi.waitFor(() => expect(active).toBeDefined())
			compromised?.(Object.assign(new Error("Lease lost"), { code: "ECOMPROMISED" }))
			finish()
			await stop()
			expect(active?.aborted).toBe(true)
			expect(published).not.toHaveBeenCalled()
		} finally {
			finish()
		}
	})

	it("keeps billing write failures out of PR warnings and retries billing on the next pass", async () => {
		const onError = vi.fn()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.mocked(costs.reconcileWorkCosts).mockRejectedValueOnce(new Error("Could not save cost report"))
		const releases = trackPassReleases()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		stops.push(subscribeCostReconciliation())
		await vi.waitFor(() => expect(costs.reconcileWorkCosts).toHaveBeenCalledOnce())
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		expect(onError).not.toHaveBeenCalled()
		expect(warn).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(costs.reconcileWorkCosts).toHaveBeenCalledTimes(2))
		expect(pullRequests.reconcileWorkPullRequests).toHaveBeenCalledTimes(2)
	})

	it("keeps local Git failures out of PR warnings while reporting a failed PR lookup", async () => {
		const onError = vi.fn()
		const lookupError = new Error("PR lookup unavailable")
		vi.mocked(transitions.reconcileRepositoryTransitions).mockRejectedValueOnce(new Error("Git timed out"))
		vi.mocked(pullRequests.reconcileWorkPullRequests).mockRejectedValueOnce(lookupError)
		subscribe()
		stops.push(subscribePullRequestReconciliation({ onPullRequest: () => {}, onError }))
		await vi.waitFor(() => expect(onError).toHaveBeenCalledExactlyOnceWith(lookupError))
		expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2)
	})

	it("keeps a failed repository off the console, scans its sibling and retries on the next pass", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const error = Object.assign(new Error("Git timed out"), { code: null, killed: true, signal: "SIGTERM" })
		vi.mocked(transitions.reconcileRepositoryTransitions).mockRejectedValueOnce(error)
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(vi.mocked(transitions.reconcileRepositoryTransitions).mock.calls.map(([repository]) => repository)).toEqual([
			"/repository-a",
			"/repository-b",
			"/repository-a",
			"/repository-b",
		])
		expect(warn).not.toHaveBeenCalled()
	})

	it("keeps a discovery failure off the console and retries on the next pass", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.mocked(transitions.knownTransitionRepositories).mockRejectedValueOnce(new Error("Cannot read journals"))
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(transitions.knownTransitionRepositories).toHaveBeenCalledTimes(1))
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(warn).not.toHaveBeenCalled()
	})

	it("uses the same worker for costs and aborts only cost work when its subscriber leaves", async () => {
		let active: AbortSignal | undefined
		vi.mocked(costs.reconcileWorkCosts).mockImplementation(async (_directory, signal) => {
			active = signal
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
		})
		const releases = trackPassReleases()
		subscribe()
		const stop = subscribeCostReconciliation()
		stops.push(stop)
		await vi.waitFor(() => expect(active).toBeDefined())
		await stop()
		expect(active?.aborted).toBe(true)
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(costs.reconcileWorkCosts).toHaveBeenCalledOnce()
	})
	it("does not read PR records or call GitHub when only file reconciliation is enabled", async () => {
		subscribe()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(pullRequests.readWorkPullRequestUpdates).not.toHaveBeenCalled()
		expect(pullRequests.reconcileWorkPullRequests).not.toHaveBeenCalled()
	})
	it("stops only PR network work while local reconciliation remains subscribed", async () => {
		let active: AbortSignal | undefined
		vi.mocked(pullRequests.reconcileWorkPullRequests).mockImplementation(async (_directory, signal) => {
			active = signal
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
		})
		const releases = trackPassReleases()
		subscribe()
		const stopPr = subscribePr()
		await vi.waitFor(() => expect(active).toBeDefined())
		await stopPr()
		expect(active?.aborted).toBe(true)
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(pullRequests.reconcileWorkPullRequests).toHaveBeenCalledOnce()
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
		vi.mocked(pullRequests.readWorkPullRequestUpdates).mockReturnValue([update])
		const onPullRequest = vi.fn()
		const stop = subscribePullRequestReconciliation({ onPullRequest })
		stops.push(stop)
		try {
			await vi.waitFor(() => expect(onPullRequest).toHaveBeenCalledWith(update))
			expect(pullRequests.reconcileWorkPullRequests).not.toHaveBeenCalled()
			expect(transitions.reconcileRepositoryTransitions).not.toHaveBeenCalled()
			const failed = {
				...update,
				prLookup: { status: "error" as const, checkedAt: new Date().toISOString(), error: "Run gh auth login" },
			}
			vi.mocked(pullRequests.readWorkPullRequestUpdates).mockReturnValue([failed])
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
			await vi.waitFor(() => expect(onPullRequest).toHaveBeenLastCalledWith(failed))
			expect(pullRequests.reconcileWorkPullRequests).not.toHaveBeenCalled()
		} finally {
			await stop()
			await release()
		}
	})

	it("discovers Bash-only commits even when there are no file-transition repositories", async () => {
		vi.mocked(transitions.knownTransitionRepositories).mockResolvedValue([])
		subscribePr()
		await vi.waitFor(() => expect(pullRequests.reconcileWorkPullRequests).toHaveBeenCalledTimes(1))
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(pullRequests.reconcileWorkPullRequests).toHaveBeenCalledTimes(2))
	})

	it("aborts and drains the GitHub lookup when its owner shuts down", async () => {
		let active: AbortSignal | undefined
		vi.mocked(pullRequests.reconcileWorkPullRequests).mockImplementation(async (_directory, signal) => {
			active = signal
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
		})
		const stop = subscribePr()
		await vi.waitFor(() => expect(active).toBeDefined())
		await stop()
		expect(active?.aborted).toBe(true)
	})
	it("starts a new scan when another top-level session subscribes after the owner became idle", async () => {
		const releases = trackPassReleases()
		subscribe()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		await vi.waitFor(() => expect(releases()).toBe(1), { timeout: RECONCILIATION_WAIT_TIMEOUT_MS })
		subscribe()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(transitions.knownTransitionRepositories).toHaveBeenCalledTimes(2)
	})

	it("uses one owner for startup and periodic scans and releases it after the last subscriber", async () => {
		const first = subscribe()
		const second = subscribe()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(transitions.knownTransitionRepositories).toHaveBeenCalledTimes(1)
		await first()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		await second()
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(4)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("does not overlap scans and aborts then drains only when the last subscriber leaves", async () => {
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		let active: AbortSignal | undefined
		vi.mocked(transitions.reconcileRepositoryTransitions).mockImplementation(async (_repository, signal) => {
			active = signal
			await gate
		})
		const first = subscribe()
		const last = subscribe()
		try {
			await vi.waitFor(() => expect(active).toBeDefined())
			await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS * 2)
			expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(1)
			await first()
			expect(active?.aborted).toBe(false)
			let stopped = false
			const drained = last().then(() => {
				stopped = true
			})
			await Promise.resolve()
			expect(active?.aborted).toBe(true)
			expect(stopped).toBe(false)
			finish()
			await drained
			expect(stopped).toBe(true)
		} finally {
			finish()
		}
	})

	it("skips another process's lease without waiting and retries on the next interval", async () => {
		const path = join(directory, "work-attribution")
		mkdirSync(path)
		const release = await locks.lock(path)
		const attempt = vi.spyOn(locks, "lock")
		subscribe()
		try {
			await vi.waitFor(() => expect(attempt).toHaveBeenCalledTimes(1))
			await vi.waitFor(() => expect(attempt.mock.results[0].value).rejects.toMatchObject({ code: "ELOCKED" }))
			expect(transitions.reconcileRepositoryTransitions).not.toHaveBeenCalled()
		} finally {
			await release()
		}
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(2), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
	})

	it("moves a slow repository behind the other repositories on the next bounded pass", async () => {
		let now = 0
		vi.spyOn(Date, "now").mockImplementation(() => now)
		vi.mocked(transitions.reconcileRepositoryTransitions).mockImplementation(
			async (repository, _signal, checkBudget) => {
				if (repository === "/repository-a") now += 4000
				checkBudget?.()
			},
		)
		subscribe()
		subscribePr()
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(1), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		await vi.waitFor(() => expect(pullRequests.reconcileWorkPullRequests).toHaveBeenCalledTimes(1))
		await vi.advanceTimersByTimeAsync(RECONCILIATION_INTERVAL_MS)
		await vi.waitFor(() => expect(transitions.reconcileRepositoryTransitions).toHaveBeenCalledTimes(3), {
			timeout: RECONCILIATION_WAIT_TIMEOUT_MS,
		})
		expect(vi.mocked(transitions.reconcileRepositoryTransitions).mock.calls.map(([repository]) => repository)).toEqual([
			"/repository-a",
			"/repository-b",
			"/repository-a",
		])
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
		let active: AbortSignal | undefined
		vi.mocked(transitions.reconcileRepositoryTransitions).mockImplementation(
			async (_repository, signal, _budget, assertLease) => {
				active = signal
				await gate
				assertLease?.()
				published()
			},
		)
		const stop = subscribe()
		try {
			await vi.waitFor(() => expect(active).toBeDefined())
			compromised?.(Object.assign(new Error("lease stolen"), { code: "ECOMPROMISED" }))
			expect(active?.aborted).toBe(true)
			finish()
			await stop()
			expect(published).not.toHaveBeenCalled()
			expect(release).not.toHaveBeenCalled()
		} finally {
			finish()
		}
	})
})
