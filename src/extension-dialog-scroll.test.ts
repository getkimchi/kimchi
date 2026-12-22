/**
 * Tests for the patched extension dialogs' prompt-title windowing
 * (patches/@earendil-works__pi-coding-agent@1.6.0.patch, prompt-scroll.js).
 *
 * The editor dock hands an inline dialog its natural height and slices it
 * from the bottom, so a title taller than the terminal hid the options and
 * key hints. The patch windows the title instead and scrolls it with
 * shift+↑/↓ / pageUp/pageDown. These tests exercise the real patched
 * components (not a re-implementation) against a stubbed TUI.
 */

import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui"
import { afterEach, expect, it, vi } from "vitest"
import { ExtensionInputComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-input.js"
import { ExtensionSelectorComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-selector.js"
import { initTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"

initTheme("default", false)

afterEach(() => {
	vi.useRealTimers()
})

const WIDTH = 80

// biome-ignore lint/suspicious/noControlCharactersInRegex: test-only helper, same as model-selector-table.test.ts
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g

function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "")
}

/** Minimal TUI stub: only terminal.rows and requestRender are used by the
 *  windowing code. The cast keeps the typechecker honest about the rest. */
function makeTui(rows: number): TUI {
	return {
		requestRender: vi.fn(),
		terminal: { rows, cols: WIDTH },
	} as unknown as TUI
}

/** A prompt body long enough to need windowing at `rows`. */
function longPrompt(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `prompt context line ${i}`).join("\n")
}

function plainLines(lines: readonly string[]): string[] {
	return lines.map(stripAnsi)
}

it("a short prompt renders in full with no windowing", () => {
	const tui = makeTui(40)
	const sel = new ExtensionSelectorComponent("Short title", ["Yes", "No"], vi.fn(), vi.fn(), { tui })
	const lines = sel.render(WIDTH)
	expect(lines.length).toBeLessThanOrEqual(40)
	expect(plainLines(lines).some((l) => l.includes("to scroll"))).toBe(false)
	expect(plainLines(lines).some((l) => l.includes("Yes"))).toBe(true)
})

it("an overflowing prompt is windowed to the terminal height and keeps the options visible", () => {
	const tui = makeTui(20)
	const sel = new ExtensionSelectorComponent(
		`Allow the assistant to run this?\n\nbash(${longPrompt(40)})`,
		["Yes — just this call", "No — tell the assistant what to do differently"],
		vi.fn(),
		vi.fn(),
		{ tui },
	)
	const lines = sel.render(WIDTH)
	// The dialog must fit the terminal: the dock slices an over-tall
	// component from the bottom, which is exactly what hid the answers.
	expect(lines.length).toBeLessThanOrEqual(20)
	const plain = plainLines(lines)
	expect(plain.some((l) => l.includes("(shift+↑/↓ to scroll)"))).toBe(true)
	expect(plain.some((l) => l.includes("Yes — just this call"))).toBe(true)
	expect(plain.some((l) => l.includes("No — tell the assistant"))).toBe(true)
})

it("shift+arrows scroll the windowed prompt without moving the selection", () => {
	const rows = 16
	const tui = makeTui(rows)
	const sel = new ExtensionSelectorComponent(longPrompt(60), ["first", "second", "third"], vi.fn(), vi.fn(), {
		tui,
	})
	let lines = sel.render(WIDTH)
	const rangeOf = (): string => {
		const hint = plainLines(lines).find((l) => l.includes("of 60"))
		expect(hint).toBeDefined()
		return (hint as string).trim()
	}
	const before = rangeOf()

	const shiftDown = "\x1b[1;2B" // CSI 1;2B — shift+down
	sel.handleInput(shiftDown)
	sel.handleInput(shiftDown)
	lines = sel.render(WIDTH)
	const after = rangeOf()

	expect(after).not.toBe(before)
	expect(after).toContain("3-7 of 60")
	expect((tui.requestRender as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)

	// The selection never moved: enter still picks the first option.
	let picked: string | undefined
	const selecting = new ExtensionSelectorComponent(longPrompt(60), ["first", "second"], (o) => (picked = o), vi.fn(), {
		tui: makeTui(rows),
	})
	selecting.render(WIDTH)
	selecting.handleInput(shiftDown)
	selecting.handleInput("\r")
	expect(picked).toBe("first")
})

it("pageUp/pageDown page through the windowed prompt and clamp at the ends", () => {
	const tui = makeTui(14)
	const sel = new ExtensionSelectorComponent(longPrompt(100), ["Yes", "No"], vi.fn(), vi.fn(), { tui })
	let lines = sel.render(WIDTH)

	const pageDown = "\x1b[6~"
	sel.handleInput(pageDown)
	lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("to scroll"))).toBe(true)

	// Page far past the end: the offset must clamp, not overshoot.
	for (let i = 0; i < 30; i++) sel.handleInput(pageDown)
	lines = sel.render(WIDTH)
	const hint = plainLines(lines)
		.find((l) => l.includes("of 100"))
		?.trim()
	// The window ends at the last line.
	expect(hint).toContain("97-100 of 100")

	sel.handleInput("\x1b[5~") // pageUp
	const backUp = sel.render(WIDTH)
	expect(plainLines(backUp).some((l) => l.includes("of 100"))).toBe(true)
})

it("option navigation and number-key selection still work while the prompt is windowed", () => {
	const tui = makeTui(14)
	let picked: string | undefined
	const sel = new ExtensionSelectorComponent(
		longPrompt(40),
		["first", "second", "third"],
		(o) => (picked = o),
		vi.fn(),
		{
			tui,
		},
	)
	sel.render(WIDTH)
	sel.handleInput("\x1b[B") // down arrow: moves the selection, not the window
	sel.handleInput("\r") // enter
	expect(picked).toBe("second")

	const numbered = new ExtensionSelectorComponent(
		longPrompt(40),
		["first", "second", "third"],
		(o) => (picked = o),
		vi.fn(),
		{
			tui: makeTui(14),
		},
	)
	numbered.render(WIDTH)
	numbered.handleInput("3")
	expect(picked).toBe("third")
})

it("shrinks the option window when the fixed parts alone would overflow", () => {
	const rows = 12
	const tui = makeTui(rows)
	const options = Array.from({ length: 12 }, (_, i) => `option ${i}`)
	const sel = new ExtensionSelectorComponent(longPrompt(30), options, vi.fn(), vi.fn(), { tui })
	const lines = sel.render(WIDTH)
	const plain = plainLines(lines)
	expect(lines.length).toBeLessThanOrEqual(rows)
	// The first (selected) option is reachable, and the title is windowed.
	expect(plain.some((l) => l.includes("option 0"))).toBe(true)
	expect(plain.some((l) => l.includes("to scroll"))).toBe(true)
})

it("an overflowing ui.input title is windowed and typing still reaches the input", () => {
	const tui = makeTui(14)
	let submitted: string | undefined
	const input = new ExtensionInputComponent(longPrompt(40), undefined, (v) => (submitted = v), vi.fn(), { tui })
	const lines = input.render(WIDTH)
	expect(lines.length).toBeLessThanOrEqual(14)
	expect(plainLines(lines).some((l) => l.includes("(shift+↑/↓ to scroll)"))).toBe(true)

	input.handleInput("h")
	input.handleInput("i")
	input.handleInput("\r")
	expect(submitted).toBe("hi")
})

it("a dialog without a tui renders unwindowed (login-flow constructors)", () => {
	const sel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn())
	const lines = sel.render(WIDTH)
	// No tui → no terminal height → natural height, no hint (old behavior).
	expect(plainLines(lines).some((l) => l.includes("to scroll"))).toBe(false)
})

it("a title re-set externally (countdown tick) is adopted without resetting the scroll", () => {
	vi.useFakeTimers()
	const tui = makeTui(16)
	// The real countdown pathway: every tick rewrites the whole title text
	// ("... (Ns)"), which the window must adopt without yanking the scroll.
	const sel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn(), {
		tui,
		timeout: 60_000,
	})
	let lines = sel.render(WIDTH)
	// Scroll down two lines: the window must not restart at line 1 after a tick.
	sel.handleInput("\x1b[1;2B") // shift+down
	sel.handleInput("\x1b[1;2B") // shift+down
	lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("3-8 of 60"))).toBe(true)

	vi.advanceTimersByTime(1000) // one countdown tick re-sets the title
	lines = sel.render(WIDTH)
	const hint = plainLines(lines)
		.find((l) => l.includes("of 60"))
		?.trim()
	// Same total (the "(59s)" suffix does not add a line) and the offset
	// survived: the window still starts at line 3, not back at line 1.
	expect(hint).toContain("3-8 of 60")
})

it("shrinks the option list from the rendered count when long choices wrap", () => {
	const rows = 24
	const tui = makeTui(rows)
	const longA = "A ".repeat(200).trim()
	const longB = "B ".repeat(200).trim()
	let picked: string | undefined
	const sel = new ExtensionSelectorComponent("Pick", [longA, longB], (o) => (picked = o), vi.fn(), { tui })

	const lines = sel.render(40)
	expect(lines.length).toBeLessThanOrEqual(rows)
	expect(plainLines(lines).some((l) => l.includes("A A"))).toBe(true)

	// Only one wrapped choice fits; down arrow reaches the second.
	sel.handleInput("\x1b[B")
	const after = sel.render(40)
	expect(after.length).toBeLessThanOrEqual(rows)
	expect(plainLines(after).some((l) => l.includes("B B"))).toBe(true)
	sel.handleInput("\r")
	expect(picked).toBe(longB)
})

it("the wrapped scroll hint still fits narrow dialogs", () => {
	for (const width of [30, 12]) {
		const rows = 20
		const tui = makeTui(rows)
		const sel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn(), { tui })
		const lines = sel.render(width)
		expect(lines.length).toBeLessThanOrEqual(rows)
		const plain = plainLines(lines)
		expect(plain.some((l) => /… \d+-\d+\/|of \d+/.test(l))).toBe(true)
		expect(plain.some((l) => l.includes("Yes"))).toBe(true)
	}
})

it("sizes the dialog to the dock allocation when the host supplies availableRows", () => {
	const tui = makeTui(40)
	let seenWidth: number | undefined
	const sel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn(), {
		tui,
		availableRows: (width: number) => {
			seenWidth = width
			return 12
		},
	})
	const lines = sel.render(WIDTH)
	expect(seenWidth).toBe(WIDTH)
	// The terminal has 40 rows; the dock allocation of 12 is the cap.
	expect(lines.length).toBeLessThanOrEqual(12)
	expect(plainLines(lines).some((l) => l.includes("of 60"))).toBe(true)
})

it("claims fullscreen viewport page keys only while the prompt is windowed", () => {
	const shortSel = new ExtensionSelectorComponent("Short", ["Yes", "No"], vi.fn(), vi.fn(), {
		tui: makeTui(40),
	})
	shortSel.render(WIDTH)
	expect(shortSel.capturesViewportInput).toBe(false)

	const longSel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn(), {
		tui: makeTui(16),
	})
	expect(longSel.capturesViewportInput).toBe(false)
	longSel.render(WIDTH)
	expect(longSel.capturesViewportInput).toBe(true)

	const input = new ExtensionInputComponent(longPrompt(60), undefined, vi.fn(), vi.fn(), { tui: makeTui(14) })
	input.render(WIDTH)
	expect(input.capturesViewportInput).toBe(true)
})

it("windows a long description (bug-report selector shape) and scrolls it", () => {
	const rows = 20
	const tui = makeTui(rows)
	const description = Array.from({ length: 30 }, (_, i) => `Description line ${i}`).join("\n")
	const sel = new ExtensionSelectorComponent(
		"Bug report",
		["File on GitHub", "Export as Zip", "Cancel"],
		vi.fn(),
		vi.fn(),
		{ tui, description },
	)
	let lines = sel.render(WIDTH)
	expect(lines.length).toBeLessThanOrEqual(rows)
	const plain = plainLines(lines)
	expect(plain.some((l) => l.includes("Bug report"))).toBe(true)
	expect(plain.some((l) => l.includes("Cancel"))).toBe(true)
	const before = plain.find((l) => l.includes("of ") && l.includes("scroll"))?.trim()
	expect(before).toBeDefined()

	sel.handleInput("\x1b[1;2B")
	lines = sel.render(WIDTH)
	expect(lines.length).toBeLessThanOrEqual(rows)
	const after = plainLines(lines)
		.find((l) => l.includes("of ") && l.includes("scroll"))
		?.trim()
	expect(after).not.toBe(before)
})

it("scrolls a windowed prompt with the mouse wheel and consumes boundary wheel events", () => {
	const rows = 16
	const tui = makeTui(rows)
	const sel = new ExtensionSelectorComponent(longPrompt(60), ["Yes", "No"], vi.fn(), vi.fn(), { tui })
	const wheel = (delta: number): TuiMouseEvent =>
		({
			type: "wheel",
			button: "none",
			x: 0,
			y: 0,
			screenX: 0,
			screenY: 0,
			width: WIDTH,
			height: rows,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: delta,
		}) as TuiMouseEvent

	let lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("1-6 of 60"))).toBe(true)

	// Wheel down scrolls the prompt window and reports the event handled.
	expect(sel.handleMouse(wheel(2))?.handled).toBe(true)
	lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("3-8 of 60"))).toBe(true)

	// Wheel up at the top boundary is still consumed, but the window stays put.
	for (let i = 0; i < 10; i++) sel.handleMouse(wheel(-1))
	lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("1-6 of 60"))).toBe(true)

	// Clamps at the bottom and keeps consuming the wheel there.
	const atBottom = sel.handleMouse(wheel(1000))
	expect(atBottom?.handled).toBe(true)
	lines = sel.render(WIDTH)
	expect(plainLines(lines).some((l) => l.includes("55-60 of 60"))).toBe(true)
	expect(sel.handleMouse(wheel(5))?.handled).toBe(true)

	// A non-windowed dialog leaves the wheel to the container (transcript).
	const shortSel = new ExtensionSelectorComponent("Short", ["Yes", "No"], vi.fn(), vi.fn(), {
		tui: makeTui(40),
	})
	shortSel.render(WIDTH)
	expect(shortSel.handleMouse(wheel(1))?.handled).toBeFalsy()

	// The input dialog shares the same wheel handling.
	const input = new ExtensionInputComponent(longPrompt(60), undefined, vi.fn(), vi.fn(), {
		tui: makeTui(14),
	})
	input.render(WIDTH)
	expect(input.handleMouse(wheel(1))?.handled).toBe(true)
})
