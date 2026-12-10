import { afterEach, describe, expect, it, vi } from "vitest"
import { memoryProcessEnabled } from "./session-eligibility.js"

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("memoryProcessEnabled", () => {
	it("keeps user sessions enabled unless the exact internal opt-out is set", () => {
		for (const value of [undefined, "", "on", "1", "false", "OFF"]) {
			expect(memoryProcessEnabled({ KIMCHI_MEMORY: value })).toBe(true)
		}
	})

	it("rejects the opted-out process without treating subagent identity as a ban", () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_MEMORY", "off")
		expect(memoryProcessEnabled()).toBe(false)
	})

	it("allows full in-process worker memory when there is no process opt-out", () => {
		vi.stubEnv("KIMCHI_SUBAGENT", "1")
		vi.stubEnv("KIMCHI_MEMORY", undefined)
		expect(memoryProcessEnabled()).toBe(true)
	})
})
