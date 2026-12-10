import { describe, expect, it } from "vitest"
import { ReviewTargetError } from "../extensions/review-targets/types.js"
import { withCleanupError } from "./cleanup-error.js"

function abortedReason(): unknown {
	const controller = new AbortController()
	controller.abort()
	return controller.signal.reason
}

async function timedOutReason(): Promise<unknown> {
	const signal = AbortSignal.timeout(1)
	if (!signal.aborted)
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
	return signal.reason
}

describe("withCleanupError", () => {
	it.each([
		["a default abort reason", abortedReason],
		["a timeout abort reason", timedOutReason],
		["a frozen Error", () => Object.freeze(new Error("primary failure"))],
	])("wraps %s without mutating it", async (_label, primary) => {
		const original = await primary()
		const cleanup = new Error("cleanup failure")

		const combined = withCleanupError(original, cleanup)

		expect(combined).not.toBe(original)
		expect(combined.message).toContain("Cleanup also failed: cleanup failure")
		expect(combined.cause).toBe(cleanup)
		expect(combined).toBeInstanceOf(AggregateError)
		expect((combined as AggregateError).errors).toEqual([original, cleanup])
	})

	it("preserves the primary target code", () => {
		const combined = withCleanupError(new ReviewTargetError("snapshot_capture", "primary failure"), "cleanup failure")

		expect(combined.message).toBe("primary failure\nCleanup also failed: cleanup failure")
		expect(combined).toMatchObject({ code: "snapshot_capture" })
	})

	it("formats nested aggregate, cause, Git, and filesystem diagnostics with bounds", () => {
		const filesystem = Object.assign(new Error("directory not empty"), {
			code: "ENOTEMPTY",
			path: "/tmp/reviewer/scratch/pkg/mod",
		})
		const git = Object.assign(new Error("git worktree remove failed: fatal: prune locked"), {
			exitCode: 87,
			cause: new Error("spawn git exited"),
		})
		const checkout = new AggregateError([git, filesystem], "Could not remove reviewer worktree checkout /tmp/reviewer")
		const cleanup = new AggregateError([checkout], "Could not remove every reviewer worktree")

		const combined = withCleanupError(new Error("primary failure"), cleanup)

		expect(combined.message).toContain("Could not remove every reviewer worktree")
		expect(combined.message).toContain("Could not remove reviewer worktree checkout")
		expect(combined.message).toContain("fatal: prune locked")
		expect(combined.message).toContain("exit code: 87")
		expect(combined.message).toContain("spawn git exited")
		expect(combined.message).toContain("ENOTEMPTY")
		expect(combined.message).toContain("/tmp/reviewer/scratch/pkg/mod")

		let deep: unknown = new Error("too deep")
		for (let index = 0; index < 12; index++) deep = new AggregateError([deep], `level ${index}: ${"x".repeat(2_000)}`)
		const bounded = withCleanupError(new Error("primary failure"), deep)
		expect(bounded.message.length).toBeLessThan(10_000)
		expect(bounded.message).toContain("[truncated]")
	})
})
