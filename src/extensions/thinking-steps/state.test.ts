import { afterEach, describe, expect, it } from "vitest"
import {
	getLastThinkingDuration,
	getThinkingDuration,
	getThinkingSpan,
	recordInterruptedThinking,
	recordThinkingDuration,
	resetThinkingStepsViewState,
} from "./state.js"

afterEach(() => {
	resetThinkingStepsViewState()
})

describe("thinking durations", () => {
	it("keeps durations of earlier messages", () => {
		recordThinkingDuration(1, 97_000, 100_000)
		recordThinkingDuration(2, 95_000, 100_000)
		expect(getThinkingDuration(1)).toBe(3_000)
		expect(getThinkingDuration(2)).toBe(5_000)
	})

	it("has no duration for an unknown message", () => {
		expect(getThinkingDuration(42)).toBeUndefined()
	})

	it("getLastThinkingDuration still returns only the newest", () => {
		recordThinkingDuration(1, 97_000, 100_000)
		recordThinkingDuration(2, 95_000, 100_000)
		expect(getLastThinkingDuration()).toEqual({ messageTimestamp: 2, durationMs: 5_000 })
	})

	it("drops the oldest entry past 500", () => {
		for (let ts = 1; ts <= 501; ts++) recordThinkingDuration(ts, 100_000 - ts, 100_000)
		expect(getThinkingDuration(1)).toBeUndefined()
		expect(getThinkingDuration(2)).toBe(2)
		expect(getThinkingDuration(501)).toBe(501)
	})

	it("sums the thinking blocks of one message and spans them all", () => {
		recordThinkingDuration(1, 10_000, 13_000, 0)
		recordThinkingDuration(1, 20_000, 22_000, 2)
		expect(getThinkingDuration(1)).toBe(5_000)
		expect(getThinkingSpan(1)).toEqual({ startedAt: 10_000, endedAt: 22_000, durationMs: 5_000 })
	})

	it("adds an interrupted later block to the blocks that ended", () => {
		recordThinkingDuration(1, 10_000, 13_000, 0)
		recordInterruptedThinking(1, 20_000, 21_000, 2)
		expect(getThinkingDuration(1)).toBe(4_000)
		expect(getLastThinkingDuration()).toEqual({ messageTimestamp: 1, durationMs: 3_000 })
	})

	it("counts messages, not blocks, against the 500 limit", () => {
		recordThinkingDuration(1, 0, 1, 0)
		for (let ts = 2; ts <= 500; ts++) {
			recordThinkingDuration(ts, 0, 1, 0)
			recordThinkingDuration(ts, 1, 2, 1)
		}
		expect(getThinkingDuration(1)).toBe(1)
		expect(getThinkingDuration(500)).toBe(2)
	})

	it("a second record for the same message replaces the first", () => {
		recordThinkingDuration(1, 97_000, 100_000)
		recordThinkingDuration(1, 96_000, 100_000)
		expect(getThinkingDuration(1)).toBe(4_000)
	})

	it("reset clears all durations", () => {
		recordThinkingDuration(1, 97_000, 100_000)
		resetThinkingStepsViewState()
		expect(getThinkingDuration(1)).toBeUndefined()
	})

	it("keeps when each thinking started and ended", () => {
		recordThinkingDuration(1, 7_000, 10_000)
		expect(getThinkingSpan(1)).toEqual({ startedAt: 7_000, endedAt: 10_000, durationMs: 3_000 })
	})

	it("keeps an interrupted thinking's time without making it the last one", () => {
		recordThinkingDuration(1, 7_000, 10_000)
		recordInterruptedThinking(2, 18_000, 20_000)
		expect(getThinkingDuration(2)).toBe(2_000)
		expect(getThinkingSpan(2)).toEqual({ startedAt: 18_000, endedAt: 20_000, durationMs: 2_000 })
		expect(getLastThinkingDuration()).toEqual({ messageTimestamp: 1, durationMs: 3_000 })
	})
})
