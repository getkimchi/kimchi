import type { Theme } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { selectListTheme } from "./select-list-theme.js"

/** Tags each styled span with its color so a test can tell which one a part used. */
function makeTheme(): Theme {
	return { fg: (color: string, s: string) => `<${color}>${s}</${color}>` } as unknown as Theme
}

describe("selectListTheme", () => {
	it("styles every part with the theme passed in", () => {
		const theme = selectListTheme(makeTheme())

		expect(theme.selectedPrefix("› ")).toBe("<accent>› </accent>")
		expect(theme.selectedText("auto")).toBe("<accent>auto</accent>")
		expect(theme.description("ask less")).toBe("<muted>ask less</muted>")
		expect(theme.scrollInfo("1/4")).toBe("<muted>1/4</muted>")
		expect(theme.noMatch("none")).toBe("<muted>none</muted>")
	})
})
