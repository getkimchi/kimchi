import { afterEach, describe, expect, it, vi } from "vitest"
import { discardPendingSession, markSessionPending, markSessionReady, whenSessionReady } from "./session-ready.js"

describe("session-ready", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		discardPendingSession("s1")
		discardPendingSession("s2")
	})

	it("runs at once for a session no host marked pending", () => {
		const run = vi.fn()
		whenSessionReady("s1", run)
		expect(run).toHaveBeenCalledTimes(1)
	})

	it("waits while the session is pending and runs in order once ready", () => {
		const calls: string[] = []
		markSessionPending("s1")
		whenSessionReady("s1", () => calls.push("first"))
		whenSessionReady("s1", () => calls.push("second"))
		expect(calls).toEqual([])

		markSessionReady("s1")
		expect(calls).toEqual(["first", "second"])
	})

	it("runs later work at once after the session is ready", () => {
		markSessionPending("s1")
		markSessionReady("s1")
		const run = vi.fn()
		whenSessionReady("s1", run)
		expect(run).toHaveBeenCalledTimes(1)
	})

	it("runs each waiter once, even when ready is marked twice", () => {
		const run = vi.fn()
		markSessionPending("s1")
		whenSessionReady("s1", run)
		markSessionReady("s1")
		markSessionReady("s1")
		expect(run).toHaveBeenCalledTimes(1)
	})

	it("drops queued work when the host discards the session", () => {
		const run = vi.fn()
		markSessionPending("s1")
		whenSessionReady("s1", run)
		discardPendingSession("s1")
		markSessionReady("s1")
		expect(run).not.toHaveBeenCalled()
	})

	it("keeps sessions apart", () => {
		const forS1 = vi.fn()
		const forS2 = vi.fn()
		markSessionPending("s1")
		markSessionPending("s2")
		whenSessionReady("s1", forS1)
		whenSessionReady("s2", forS2)

		markSessionReady("s1")
		expect(forS1).toHaveBeenCalledTimes(1)
		expect(forS2).not.toHaveBeenCalled()
	})

	it("still runs the other waiters when one throws, and logs the error", () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		const boom = new Error("boom")
		const after = vi.fn()
		markSessionPending("s1")
		whenSessionReady("s1", () => {
			throw boom
		})
		whenSessionReady("s1", after)
		markSessionReady("s1")
		expect(after).toHaveBeenCalledTimes(1)
		expect(consoleError).toHaveBeenCalledTimes(1)
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("session s1"), boom)
	})

	it("logs nothing when every waiter succeeds", () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		markSessionPending("s1")
		whenSessionReady("s1", () => {})
		markSessionReady("s1")
		expect(consoleError).not.toHaveBeenCalled()
	})
})
