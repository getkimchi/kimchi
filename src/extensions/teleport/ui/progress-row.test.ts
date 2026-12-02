import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../../__mocks__/context.js"
import { testTheme } from "../../__mocks__/theme.js"
import { mountInlineProgress, ProgressRow, SPIN_FRAMES } from "./progress-row.js"

const plain = (lines: string[]) => stripVTControlCharacters(lines.join("\n"))

describe("ProgressRow", () => {
	const row = (phase: string, suffix = "") => new ProgressRow(() => ({ spinnerFrame: "*", phase, suffix }), testTheme)

	it("renders nothing without a phase", () => {
		expect(row("").render(80)).toEqual([])
	})

	it("renders the spinner, the phase and the suffix on one line", () => {
		expect(plain(row("Syncing up…", " 1.0 KB (50%)").render(80))).toBe("* Syncing up… 1.0 KB (50%)")
	})

	it("truncates to the width", () => {
		const lines = row("Waking the sandbox… 12s · Esc to cancel").render(12)

		expect(lines).toHaveLength(1)
		expect(visibleWidth(lines[0])).toBeLessThanOrEqual(12)
		expect(plain(lines)).toContain("...")
	})

	it.each([0, -3])("does not fail at width %i", (width) => {
		const lines = row("Authenticating…").render(width)

		expect(lines).toHaveLength(1)
		expect(visibleWidth(lines[0])).toBeLessThanOrEqual(1)
	})
})

describe("mountInlineProgress", () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	function mount() {
		const { ui } = createCommandContext()
		const setWidget = vi.mocked(ui.setWidget)
		const progress = mountInlineProgress(ui, "test-progress")
		const factory = setWidget.mock.calls[0][1]
		if (typeof factory !== "function") throw new Error("no widget factory")
		const tui = { requestRender: vi.fn() }
		const widget = factory(tui as never, testTheme) as ProgressRow
		return { progress, setWidget, tui, text: () => plain(widget.render(200)) }
	}

	it("mounts one row above the editor, empty until a phase is set", () => {
		const { setWidget, text } = mount()

		expect(setWidget).toHaveBeenCalledWith("test-progress", expect.any(Function), { placement: "aboveEditor" })
		expect(text()).toBe("")
	})

	it("renders a new phase at once and clears the old suffix", () => {
		const { progress, tui, text } = mount()
		progress.setPhase("Syncing up…")
		progress.setSuffix(" 1.0 KB (50%)")

		progress.setPhase("Syncing harness config…")

		expect(text()).toBe(`${SPIN_FRAMES[0]} Syncing harness config…`)
		expect(tui.requestRender).toHaveBeenCalledTimes(2)
	})

	it("stores a suffix without a render and shows it on the next tick", () => {
		const { progress, tui, text } = mount()
		progress.setPhase("Syncing up…")
		tui.requestRender.mockClear()

		progress.setSuffix(" 1.0 KB (50%)")
		expect(tui.requestRender).not.toHaveBeenCalled()

		vi.advanceTimersByTime(100)
		expect(tui.requestRender).toHaveBeenCalledOnce()
		expect(text()).toBe(`${SPIN_FRAMES[1]} Syncing up… 1.0 KB (50%)`)
	})

	it("advances the spinner and wraps around", () => {
		const { progress, text } = mount()
		progress.setPhase("Authenticating…")

		vi.advanceTimersByTime(100 * SPIN_FRAMES.length)

		expect(text()).toBe(`${SPIN_FRAMES[0]} Authenticating…`)
	})

	it("removes the row and stops the spinner on stop", () => {
		const { progress, setWidget, tui } = mount()
		progress.setPhase("Authenticating…")
		tui.requestRender.mockClear()

		progress.stop()
		vi.advanceTimersByTime(1_000)

		expect(setWidget).toHaveBeenLastCalledWith("test-progress", undefined, { placement: "aboveEditor" })
		expect(tui.requestRender).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("ignores updates and a second stop after stop", () => {
		const { progress, setWidget, tui, text } = mount()
		progress.setPhase("Authenticating…")
		progress.stop()
		tui.requestRender.mockClear()

		progress.setPhase("Late phase")
		progress.setSuffix(" late")
		progress.stop()

		expect(text()).toBe(`${SPIN_FRAMES[0]} Authenticating…`)
		expect(tui.requestRender).not.toHaveBeenCalled()
		expect(setWidget).toHaveBeenCalledTimes(2)
	})
})
