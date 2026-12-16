import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import { createUsagePanelComponent } from "./panel.js"

describe("createUsagePanelComponent", () => {
	it("renders the Usage title and detail and close hint", () => {
		const panel = createUsagePanelComponent(
			testTheme,
			() => ["Estimated tokens by category"],
			() => {},
		)
		const text = panel.render(80).join("\n")

		expect(text).toContain("Usage")
		expect(text).toContain("Estimated tokens by category")
		expect(text).toContain("/usage all for details · press any key to close")
	})

	it("calls done for any key", () => {
		const done = vi.fn()
		const panel = createUsagePanelComponent(testTheme, () => [], done)

		panel.handleInput?.("x")
		panel.handleInput?.("\u001b")

		expect(done).toHaveBeenCalledTimes(2)
	})

	it.each([80, 3])("keeps every line within width %i", (width) => {
		const panel = createUsagePanelComponent(
			testTheme,
			() => ["A line wider than the available terminal"],
			() => {},
		)

		for (const line of panel.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})

	it("caches per width and renders content again after invalidation", () => {
		const renderContent = vi.fn(() => ["content"])
		const panel = createUsagePanelComponent(testTheme, renderContent, () => {})

		const first = panel.render(80)
		expect(panel.render(80)).toBe(first)
		expect(renderContent).toHaveBeenCalledTimes(1)
		panel.render(60)
		expect(renderContent).toHaveBeenCalledTimes(2)
		panel.invalidate()
		expect(panel.render(80)).not.toBe(first)
		expect(renderContent).toHaveBeenCalledTimes(3)
	})
})
