import { afterEach, describe, expect, it } from "vitest"
import { isInCommandReplyScope, resetCommandReplyScopesForTests, withCommandReplyScope } from "./command-reply-scope.js"

afterEach(() => {
	resetCommandReplyScopesForTests()
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void
	const promise = new Promise<void>((r) => {
		resolve = r
	})
	return { promise, resolve }
}

describe("command reply scope", () => {
	it("is in scope inside the run, before and after it awaits", async () => {
		expect(isInCommandReplyScope("s-a")).toBe(false)
		const gate = deferred()
		const running = withCommandReplyScope("s-a", async () => {
			expect(isInCommandReplyScope("s-a")).toBe(true)
			await gate.promise
			expect(isInCommandReplyScope("s-a")).toBe(true)
			return "done"
		})
		gate.resolve()
		await expect(running).resolves.toBe("done")
		expect(isInCommandReplyScope("s-a")).toBe(false)
	})

	it("is not in scope for code outside the run while the run is pending", async () => {
		const gate = deferred()
		const running = withCommandReplyScope("s-a", () => gate.promise)
		expect(isInCommandReplyScope("s-a")).toBe(false)
		gate.resolve()
		await running
	})

	it("keeps scopes per session", async () => {
		await withCommandReplyScope("s-a", async () => {
			expect(isInCommandReplyScope("s-a")).toBe(true)
			expect(isInCommandReplyScope("s-b")).toBe(false)
		})
	})

	it("stays in scope in the outer run after a nested run ends", async () => {
		const outerGate = deferred()
		const outer = withCommandReplyScope("s-a", async () => {
			await withCommandReplyScope("s-a", async () => {
				expect(isInCommandReplyScope("s-a")).toBe(true)
			})
			expect(isInCommandReplyScope("s-a")).toBe(true)
			await outerGate.promise
			expect(isInCommandReplyScope("s-a")).toBe(true)
		})
		outerGate.resolve()
		await outer
		expect(isInCommandReplyScope("s-a")).toBe(false)
	})

	it("is not in scope for work the run started after the run ended", async () => {
		const timerFinished = deferred()
		let inScopeAfterRun: boolean | undefined
		await withCommandReplyScope("s-a", async () => {
			setTimeout(() => {
				inScopeAfterRun = isInCommandReplyScope("s-a")
				timerFinished.resolve()
			}, 0)
		})
		await timerFinished.promise
		expect(inScopeAfterRun).toBe(false)
	})

	it("leaves the scope when the run throws", async () => {
		const failure = new Error("handler failed")
		const timerFinished = deferred()
		let inScopeAfterRun: boolean | undefined
		await expect(
			withCommandReplyScope("s-a", async () => {
				setTimeout(() => {
					inScopeAfterRun = isInCommandReplyScope("s-a")
					timerFinished.resolve()
				}, 0)
				throw failure
			}),
		).rejects.toBe(failure)
		await timerFinished.promise
		expect(inScopeAfterRun).toBe(false)
		await expect(withCommandReplyScope("s-a", async () => isInCommandReplyScope("s-a"))).resolves.toBe(true)
	})
})
