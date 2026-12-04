import { afterEach, describe, expect, it, vi } from "vitest"
import { MEMORY_DRAIN_CONCURRENCY, readEnvNumber } from "./config.js"

describe("MEMORY_DRAIN_CONCURRENCY", () => {
	it("defaults to 2 concurrent extraction windows per drain", () => {
		expect(MEMORY_DRAIN_CONCURRENCY).toBe(2)
	})
})

describe("readEnvNumber", () => {
	const name = "TEST_READ_ENV_NUMBER"

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it("returns the fallback when unset or blank", () => {
		expect(readEnvNumber(name, 7)).toBe(7)
		vi.stubEnv(name, "   ")
		expect(readEnvNumber(name, 7)).toBe(7)
	})

	it("accepts zero so a delay can be disabled", () => {
		vi.stubEnv(name, "0")
		expect(readEnvNumber(name, 7)).toBe(0)
	})

	it("parses valid non-negative numbers", () => {
		vi.stubEnv(name, "2500")
		expect(readEnvNumber(name, 7)).toBe(2500)
	})

	it("falls back on negative or non-numeric values", () => {
		vi.stubEnv(name, "-1")
		expect(readEnvNumber(name, 7)).toBe(7)
		vi.stubEnv(name, "abc")
		expect(readEnvNumber(name, 7)).toBe(7)
	})
})
