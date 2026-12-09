import { describe, expect, it } from "vitest"
import { announceQueuedTurn, CommandTurnTracker } from "./command-turn-tracker.js"

describe("CommandTurnTracker", () => {
	it("records a turn that a command queued inside the tracked prompt", async () => {
		const tracker = new CommandTurnTracker("s1")

		await tracker.run(async () => {
			await Promise.resolve()
			announceQueuedTurn("s1")
		})

		expect(tracker.queued).toBe(true)
	})

	it("ignores announcements from other sessions and from outside a tracked prompt", async () => {
		const tracker = new CommandTurnTracker("s1")

		announceQueuedTurn("s1")
		await tracker.run(async () => announceQueuedTurn("other"))

		expect(tracker.queued).toBe(false)
	})

	it("keeps trackers of concurrent prompts apart", async () => {
		const first = new CommandTurnTracker("s1")
		const second = new CommandTurnTracker("s2")

		await Promise.all([
			first.run(async () => announceQueuedTurn("s1")),
			second.run(async () => {
				await Promise.resolve()
			}),
		])

		expect(first.queued).toBe(true)
		expect(second.queued).toBe(false)
	})

	it("lets the host wait for a queued turn that starts after the command already resolved", async () => {
		const tracker = new CommandTurnTracker("s1")
		await tracker.run(async () => announceQueuedTurn("s1"))
		expect(tracker.hasStarted).toBe(false)

		let released = false
		const waiting = tracker.start.then(() => {
			released = true
		})
		await Promise.resolve()
		expect(released).toBe(false)

		tracker.markStarted()
		await waiting

		expect(released).toBe(true)
		expect(tracker.hasStarted).toBe(true)
	})

	it("cancels a queued turn that will never start", async () => {
		const tracker = new CommandTurnTracker("s1")
		await tracker.run(async () => announceQueuedTurn("s1"))

		tracker.cancel()

		expect(tracker.queued).toBe(false)
		await expect(tracker.start).resolves.toBeUndefined()
		await expect(tracker.cancellation).resolves.toBeUndefined()
		expect(tracker.hasStarted).toBe(false)
	})

	it("reports a turn that started before the command resolved", async () => {
		const tracker = new CommandTurnTracker("s1")

		await tracker.run(async () => {
			announceQueuedTurn("s1")
			tracker.markStarted()
		})

		expect(tracker.queued && tracker.hasStarted).toBe(true)
		await expect(tracker.start).resolves.toBeUndefined()
	})
})
