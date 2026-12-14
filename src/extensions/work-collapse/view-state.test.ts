import { afterEach, describe, expect, it } from "vitest"
import {
	applyExpandStep,
	getWorkViewLevel,
	isRowOpen,
	nextExpandStep,
	pressExpandKey,
	resetWorkViewState,
	rowLevel,
	toggleRowOpen,
	type WorkViewLevel,
} from "./view-state.js"

afterEach(() => resetWorkViewState())

const on = (level: WorkViewLevel, toolsExpanded: boolean, hasRows = true) =>
	nextExpandStep({ collapseOff: false, hasRows, toolsExpanded, level })

describe("rowLevel", () => {
	it("keeps folded and open as they are", () => {
		expect(rowLevel("folded")).toBe("folded")
		expect(rowLevel("open")).toBe("open")
	})

	it("reads a stored full as open, since full output comes from the session flag", () => {
		expect(rowLevel("full")).toBe("open")
	})
})

describe("nextExpandStep with collapse on", () => {
	it("opens rows from folded", () => {
		expect(on("folded", false)).toEqual({ level: "open", toolsExpanded: false })
	})
	it("shows full output from open", () => {
		expect(on("open", false)).toEqual({ level: "full", toolsExpanded: true })
	})
	it("folds again from full", () => {
		expect(on("full", true)).toEqual({ level: "folded", toolsExpanded: false })
	})
	it("skips open when no row exists", () => {
		expect(on("folded", false, false)).toEqual({ level: "full", toolsExpanded: true })
	})
	it("folds when a dialog turned full output on behind its back", () => {
		expect(on("open", true)).toEqual({ level: "folded", toolsExpanded: false })
		expect(on("folded", true)).toEqual({ level: "folded", toolsExpanded: false })
	})
	it("treats a stored full as open when full output was turned off elsewhere, so the next press shows full output", () => {
		expect(on("full", false)).toEqual({ level: "full", toolsExpanded: true })
	})
})

describe("nextExpandStep with collapse off", () => {
	it("toggles full output both ways, as today", () => {
		const off = (toolsExpanded: boolean) =>
			nextExpandStep({ collapseOff: true, hasRows: true, toolsExpanded, level: "open" })
		expect(off(false)).toEqual({ level: "folded", toolsExpanded: true })
		expect(off(true)).toEqual({ level: "folded", toolsExpanded: false })
	})
})

describe("row overrides", () => {
	it("starts folded with every row closed", () => {
		expect(getWorkViewLevel()).toBe("folded")
		expect(isRowOpen("a")).toBe(false)
	})
	it("a click opens one row while folded", () => {
		toggleRowOpen("a")
		expect(isRowOpen("a")).toBe(true)
		expect(isRowOpen("b")).toBe(false)
		toggleRowOpen("a")
		expect(isRowOpen("a")).toBe(false)
	})
	it("rows are open at level open unless a click closed one", () => {
		applyExpandStep({ level: "open" })
		expect(isRowOpen("a")).toBe(true)
		toggleRowOpen("a")
		expect(isRowOpen("a")).toBe(false)
		expect(isRowOpen("b")).toBe(true)
	})
	it("a ctrl+o step clears every override", () => {
		toggleRowOpen("a")
		applyExpandStep({ level: "full" })
		expect(getWorkViewLevel()).toBe("full")
		toggleRowOpen("b")
		applyExpandStep({ level: "folded" })
		expect(isRowOpen("a")).toBe(false)
		expect(isRowOpen("b")).toBe(false)
	})
	it("reset returns to folded with no overrides", () => {
		applyExpandStep({ level: "open" })
		toggleRowOpen("a")
		resetWorkViewState()
		expect(getWorkViewLevel()).toBe("folded")
		expect(isRowOpen("a")).toBe(false)
	})
})

describe("pressExpandKey", () => {
	function fakeUi(expanded: boolean) {
		const ui = {
			expanded,
			getToolsExpanded: () => ui.expanded,
			setToolsExpanded: (v: boolean) => {
				ui.expanded = v
			},
		}
		return ui
	}

	it("opens rows without touching full output, then shows full output, then folds", () => {
		const ui = fakeUi(false)
		expect(pressExpandKey(ui, { collapseOff: false, hasRows: true })).toBeUndefined()
		expect(getWorkViewLevel()).toBe("open")
		expect(ui.expanded).toBe(false)
		expect(pressExpandKey(ui, { collapseOff: false, hasRows: true })).toBe(true)
		expect(ui.expanded).toBe(true)
		expect(pressExpandKey(ui, { collapseOff: false, hasRows: true })).toBe(false)
		expect(getWorkViewLevel()).toBe("folded")
		expect(ui.expanded).toBe(false)
	})

	it("toggles full output with collapse off, as today", () => {
		const ui = fakeUi(false)
		expect(pressExpandKey(ui, { collapseOff: true, hasRows: false })).toBe(true)
		expect(pressExpandKey(ui, { collapseOff: true, hasRows: false })).toBe(false)
		expect(getWorkViewLevel()).toBe("folded")
	})
})
