import { describe, expect, it } from "vitest"
import { formatFloat, formatInt } from "./format.js"

describe("formatInt", () => {
	it.each([
		[30012.537, "30012"],
		[0, "0"],
		[-1, undefined],
		[Number.NaN, undefined],
		[2 ** 53, undefined],
		[312672 * 1024, "320176128"],
	])("formats %s as %s", (input, want) => {
		expect(formatInt(input)).toBe(want)
	})
})

describe("formatFloat", () => {
	it.each([
		[1.0123, "1.012"],
		[0.0004, "0"],
		[3.9, "3.9"],
		[-0.5, undefined],
		[Number.POSITIVE_INFINITY, undefined],
		[Number.NaN, undefined],
	])("formats %s as %s", (input, want) => {
		expect(formatFloat(input)).toBe(want)
	})

	it("never emits exponent notation or more than 3 decimals", () => {
		for (let i = 0; i < 1000; i++) {
			expect(formatFloat(Math.random() * 1e9)).toMatch(/^[0-9]+(\.[0-9]{1,3})?$/)
		}
	})
})
