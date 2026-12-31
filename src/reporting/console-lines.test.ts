import { afterEach, describe, expect, it, vi } from "vitest"
import {
	instrumentConsoleLines,
	rememberConsoleLineForTests,
	rememberedConsoleLines,
	startConsoleLineCapture,
	stopConsoleLineCapture,
} from "./console-lines.js"

afterEach(() => {
	stopConsoleLineCapture()
	vi.restoreAllMocks()
})

describe("remembered console lines", () => {
	it("keeps the last 100 lines, formats values, preserves levels, and cuts text to 4000 characters", () => {
		startConsoleLineCapture()
		for (let index = 0; index < 120; index++) rememberConsoleLineForTests("info", ["line", index], index)
		rememberConsoleLineForTests("error", ["x".repeat(4_100)], 120)

		const lines = rememberedConsoleLines()
		expect(lines).toHaveLength(100)
		expect(lines[0]).toEqual({ at: 21, level: "info", text: "line 21" })
		expect(lines.at(-1)).toEqual({ at: 120, level: "error", text: "x".repeat(4_000) })
	})

	it("records nothing until reporting is configured", () => {
		const target = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
		const debug = target.debug
		instrumentConsoleLines(target)
		target.warn("before configuration")
		expect(rememberedConsoleLines()).toEqual([])

		startConsoleLineCapture()
		target.debug("after configuration %s", "value")
		expect(debug).toHaveBeenCalledWith("after configuration %s", "value")
		expect(rememberedConsoleLines()).toEqual([
			{ at: expect.any(Number), level: "debug", text: "after configuration value" },
		])

		stopConsoleLineCapture()
		target.info("disabled again")
		expect(rememberedConsoleLines()).toEqual([])
	})
})
