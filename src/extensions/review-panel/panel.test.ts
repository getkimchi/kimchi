import { afterEach, describe, expect, it, vi } from "vitest"
import { REVIEW_PANEL_TESTING } from "./panel.js"

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

describe("initial preparation deadline", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it.each([
		MAX_TIMER_DELAY_MS - 1,
		MAX_TIMER_DELAY_MS,
		MAX_TIMER_DELAY_MS + 1,
	])("aborts at a cutoff %i ms away without overflowing the timer", async (delay) => {
		vi.useFakeTimers()
		vi.setSystemTime(0)
		const deadline = REVIEW_PANEL_TESTING.armInitialPreparationDeadline(
			delay + REVIEW_PANEL_TESTING.cancellationGraceMs,
			0,
			undefined,
		)
		try {
			await vi.advanceTimersByTimeAsync(delay - 1)
			expect(deadline.deadlineSignal?.aborted).toBe(false)
			await vi.advanceTimersByTimeAsync(1)
			expect(deadline.deadlineSignal?.aborted).toBe(true)
		} finally {
			deadline.clear()
		}
	})

	it("clear cancels the currently armed timer after a capped wait", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(0)
		const deadline = REVIEW_PANEL_TESTING.armInitialPreparationDeadline(
			MAX_TIMER_DELAY_MS * 2 + REVIEW_PANEL_TESTING.cancellationGraceMs,
			0,
			undefined,
		)
		await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS)
		expect(deadline.deadlineSignal?.aborted).toBe(false)
		deadline.clear()
		await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS)
		expect(deadline.deadlineSignal?.aborted).toBe(false)
	})
})
