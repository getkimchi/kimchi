import { initTheme, type Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it } from "vitest"
import { barFrame, barInnerWidth } from "./bar-frame.js"

beforeAll(() => initTheme("default"))

function plainTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme
}

describe("barFrame", () => {
	it("draws the rule, title, and empty row before the body", () => {
		expect(barFrame(plainTheme(), 20, "Report a problem", ["Body"])).toEqual([
			"─".repeat(20),
			" Report a problem",
			"",
			" Body",
		])
	})

	it("indents non-empty body rows and leaves empty rows empty", () => {
		const lines = barFrame(plainTheme(), 40, "Title", ["First", "", "Second"])
		expect(lines.slice(3)).toEqual([" First", "", " Second"])
	})

	for (const width of [1, 2, 5, 40]) {
		it(`keeps every row within width ${width}`, () => {
			const lines = barFrame(plainTheme(), width, "A long report title", ["A long body row", "", "Another row"])
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})
	}
})

describe("barInnerWidth", () => {
	it.each([
		[0, 1],
		[1, 1],
		[2, 1],
		[5, 4],
		[40, 39],
	])("returns the indented content width for %i", (width, expected) => {
		expect(barInnerWidth(width)).toBe(expected)
	})
})
