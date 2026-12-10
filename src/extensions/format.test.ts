import { describe, expect, it } from "vitest"
import { formatThinkingTime, formatWorkedDuration } from "./format.js"

describe("formatThinkingTime", () => {
	it("says <1s under one second", () => {
		expect(formatThinkingTime(0)).toBe("<1s")
		expect(formatThinkingTime(999)).toBe("<1s")
	})

	it("rounds down to whole seconds below one minute, like the Worked for line", () => {
		expect(formatThinkingTime(1_000)).toBe("1s")
		expect(formatThinkingTime(8_900)).toBe("8s")
		expect(formatThinkingTime(59_999)).toBe("59s")
	})

	it("uses minutes from one minute on, like the Worked for line", () => {
		expect(formatThinkingTime(65_000)).toBe(formatWorkedDuration(65_000))
		expect(formatThinkingTime(65_000)).toBe("1m 5s")
	})
})

describe("formatWorkedDuration", () => {
	it("rounds seconds to the nearest from one minute on", () => {
		expect(formatWorkedDuration(60_499)).toBe("1m 0s")
		expect(formatWorkedDuration(61_500)).toBe("1m 2s")
	})

	it("carries a rounded-up 60s into the next minute and hour", () => {
		expect(formatWorkedDuration(119_600)).toBe("2m 0s")
		expect(formatWorkedDuration(3_599_999)).toBe("1h 0m 0s")
	})
})
