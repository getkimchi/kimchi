import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import { createUsagePanelComponent } from "./panel.js"

const NO_FIXABLE = { fixable: 0, total: 0 }

describe("createUsagePanelComponent", () => {
	it("renders the Usage title, content, and ordinary close hint without fixable findings", () => {
		const panel = createUsagePanelComponent(
			testTheme,
			() => ["Estimated tokens by category"],
			() => {},
			NO_FIXABLE,
		)
		const text = panel.render(80).join("\n")

		expect(text).toContain("Usage")
		expect(text).toContain("Estimated tokens by category")
		expect(text).toContain("/usage all for details · press any key to close")
		expect(text).not.toContain("f asks the agent")
	})

	it("renders the fix hint with fixable findings", () => {
		const panel = createUsagePanelComponent(
			testTheme,
			() => [],
			() => {},
			{ fixable: 1, total: 2 },
		)

		expect(panel.render(200).join("\n")).toContain(
			"f asks the agent to fix 1 of 2 · /usage all for details · any other key closes",
		)
	})

	it("returns fix for f and F and undefined for another key with fixable findings", () => {
		const done = vi.fn()
		const panel = createUsagePanelComponent(testTheme, () => [], done, { fixable: 1, total: 2 })

		panel.handleInput?.("f")
		panel.handleInput?.("F")
		panel.handleInput?.("x")

		expect(done).toHaveBeenNthCalledWith(1, "fix")
		expect(done).toHaveBeenNthCalledWith(2, "fix")
		expect(done).toHaveBeenNthCalledWith(3, undefined)
	})

	it("closes with undefined for f without fixable findings", () => {
		const done = vi.fn()
		const panel = createUsagePanelComponent(testTheme, () => [], done, { fixable: 0, total: 1 })

		panel.handleInput?.("f")
		panel.handleInput?.("\u001b")

		expect(done).toHaveBeenNthCalledWith(1, undefined)
		expect(done).toHaveBeenNthCalledWith(2, undefined)
	})

	it.each([80, 3])("keeps every line within width %i", (width) => {
		const panel = createUsagePanelComponent(
			testTheme,
			() => ["A line wider than the available terminal"],
			() => {},
			{ fixable: 1, total: 2 },
		)

		for (const line of panel.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
	})

	it("caches per width and renders content again after invalidation", () => {
		const renderContent = vi.fn(() => ["content"])
		const panel = createUsagePanelComponent(testTheme, renderContent, () => {}, NO_FIXABLE)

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
