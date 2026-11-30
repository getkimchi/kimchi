import { describe, expect, it } from "vitest"
import { reviewSetupCutoff } from "./panel.js"

describe("review setup cutoff", () => {
	const headroom = 5_000
	const reserve = 120_000

	it("uses no local cutoff", () => {
		expect(reviewSetupCutoff(1000, undefined, headroom, reserve)).toBeUndefined()
	})

	it("reserves half the remaining review when that is larger", () => {
		const deadline = 1_000_000
		// B = 994000; F = max(497000, 180000) = 497000.
		expect(reviewSetupCutoff(1000, deadline, headroom, reserve)).toBe(498_000)
	})

	it("uses the reconciliation-plus-sixty-seconds floor for shorter reviews", () => {
		const deadline = 301_000
		// B = 295000; F = max(147500, 180000) = 180000.
		expect(reviewSetupCutoff(1000, deadline, headroom, reserve)).toBe(116_000)
	})

	it("returns an already-elapsed cutoff when no setup budget exists", () => {
		const startedAt = 1000
		const deadline = 102_000
		expect(reviewSetupCutoff(startedAt, deadline, 1000, reserve)).toBeLessThan(startedAt)
	})
})
