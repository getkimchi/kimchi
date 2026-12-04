import { describe, expect, it } from "vitest"
import { createConcurrencyLimiter } from "./concurrency-limiter.js"

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("createConcurrencyLimiter", () => {
	it("never grants more slots than maxInFlight", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 2, maxPauseMs: 0 })
		const r1 = await limiter.acquire()
		const r2 = await limiter.acquire()
		let thirdGranted = false
		const third = limiter.acquire().then((release) => {
			thirdGranted = true
			return release
		})
		await tick()
		expect(thirdGranted).toBe(false)
		r1()
		const r3 = await third
		r2()
		r3()
	})

	it("hands freed slots to waiters in FIFO order", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 0 })
		const order: string[] = []
		const first = await limiter.acquire()
		const second = limiter.acquire().then((release) => {
			order.push("second")
			return release
		})
		const third = limiter.acquire().then((release) => {
			order.push("third")
			return release
		})
		first()
		const releaseSecond = await second
		releaseSecond()
		const releaseThird = await third
		releaseThird()
		expect(order).toEqual(["second", "third"])
	})

	it("release is idempotent and does not free an extra slot", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 0 })
		const release = await limiter.acquire()
		release()
		release()
		const next = await limiter.acquire()
		let extraGranted = false
		const extra = limiter.acquire().then((r) => {
			extraGranted = true
			return r
		})
		await tick()
		expect(extraGranted).toBe(false)
		next()
		;(await extra)()
	})

	it("an aborted waiter is removed and rejects without taking a slot", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 0 })
		const held = await limiter.acquire()
		const controller = new AbortController()
		const waiting = limiter.acquire(controller.signal)
		controller.abort(new Error("stop"))
		await expect(waiting).rejects.toThrow("stop")
		held()
		const after = await limiter.acquire()
		after()
	})

	it("rejects immediately when the signal is already aborted", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 0 })
		const controller = new AbortController()
		controller.abort(new Error("already"))
		await expect(limiter.acquire(controller.signal)).rejects.toThrow("already")
	})

	it("pause blocks new acquires until the cooldown elapses", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 2, maxPauseMs: 10_000 })
		limiter.pause(40)
		const start = Date.now()
		const release = await limiter.acquire()
		expect(Date.now() - start).toBeGreaterThanOrEqual(30)
		release()
	})

	it("clips pauses to the per-window budget and resets it", () => {
		const clock = 0
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 100, now: () => clock })
		limiter.pause(80)
		limiter.pause(80)
		expect(limiter.stats().pausedMs).toBe(100)
		limiter.resetPauseBudget()
		limiter.pause(50)
		expect(limiter.stats().pausedMs).toBe(150)
	})

	it("ignores non-positive pauses and counts queued acquires", async () => {
		const limiter = createConcurrencyLimiter({ maxInFlight: 1, maxPauseMs: 100 })
		limiter.pause(0)
		limiter.pause(-5)
		expect(limiter.stats().pausedMs).toBe(0)
		const held = await limiter.acquire()
		const queued = limiter.acquire()
		expect(limiter.stats().queuedAcquires).toBe(1)
		held()
		;(await queued)()
	})
})
