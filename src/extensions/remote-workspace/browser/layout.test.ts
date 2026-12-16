import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { testTheme } from "../../__mocks__/theme.js"
import { cell, fitColumns, packHint, type TableColumn } from "./layout.js"

const COLUMNS: TableColumn[] = [
	{ id: "a", header: "AAAA", width: 4 },
	{ id: "b", header: "BBBBBB", width: 6 },
]

describe("fitColumns", () => {
	it("keeps every column and sizes the name to its content when there is room", () => {
		expect(fitColumns(100, 10, COLUMNS, ["b", "a"])).toEqual({ nameW: 10, columns: COLUMNS })
	})

	it("drops columns in the given order until the name has its minimum width", () => {
		// 12 + (2 + 4) + (2 + 6) = 26 cells are needed for everything.
		expect(fitColumns(26, 20, COLUMNS, ["b", "a"]).columns.map((c) => c.id)).toEqual(["a", "b"])
		expect(fitColumns(25, 20, COLUMNS, ["b", "a"]).columns.map((c) => c.id)).toEqual(["a"])
		expect(fitColumns(17, 20, COLUMNS, ["b", "a"]).columns.map((c) => c.id)).toEqual([])
	})

	it("gives the name the rest of the room after dropping", () => {
		expect(fitColumns(25, 20, COLUMNS, ["b", "a"]).nameW).toBe(19)
	})

	it("uses a short name's own width as its minimum", () => {
		expect(fitColumns(18, 4, COLUMNS, ["b", "a"])).toEqual({ nameW: 4, columns: COLUMNS })
	})

	it("keeps a larger minimum name width when asked", () => {
		expect(fitColumns(33, 80, COLUMNS, ["b", "a"], 20).columns.map((c) => c.id)).toEqual(["a"])
		expect(fitColumns(34, 80, COLUMNS, ["b", "a"], 20)).toEqual({ nameW: 20, columns: COLUMNS })
	})

	it("never returns a name width below 1", () => {
		expect(fitColumns(0, 20, COLUMNS, ["b", "a"]).nameW).toBe(1)
		expect(fitColumns(-5, 20, COLUMNS, []).nameW).toBe(1)
	})
})

describe("cell", () => {
	it("pads to the width", () => {
		expect(cell("ab", 5)).toBe("ab   ")
	})

	it("truncates with an ellipsis", () => {
		expect(stripTerminalSequences(cell("abcdef", 4))).toBe("abc…")
	})

	it("styles only the text, not the padding", () => {
		const styled = cell("ab", 4, (s) => testTheme.fg("error", s))
		expect(styled).toBe(`${testTheme.fg("error", "ab")}  `)
		expect(visibleWidth(styled)).toBe(4)
	})

	it("returns nothing for a width of 0 or less", () => {
		expect(cell("ab", 0)).toBe("")
		expect(cell("ab", -3)).toBe("")
	})
})

describe("packHint", () => {
	const hint = [["enter: open", "n: new"], ["esc: close"]]

	it("keeps each design line on its own line when it fits", () => {
		expect(packHint(hint, 80)).toEqual(["enter: open  n: new", "esc: close"])
	})

	it("wraps between segments, never inside one", () => {
		expect(packHint(hint, 12)).toEqual(["enter: open", "n: new", "esc: close"])
	})

	it("truncates a segment wider than the width", () => {
		const lines = packHint(hint, 5)
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(5)
		expect(lines).toHaveLength(3)
	})

	it("clamps the width to at least 1", () => {
		for (const line of packHint(hint, 0)) expect(visibleWidth(line)).toBeLessThanOrEqual(1)
	})
})
