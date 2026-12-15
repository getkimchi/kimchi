import type { Theme } from "@earendil-works/pi-coding-agent"
import { type TUI, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { createQuestionForm } from "./questionnaire-form.js"
import type { Question } from "./questionnaire-reducer.js"

// Minimal stubs that satisfy what the questionnaire form and the upstream
// Editor actually touch during render. Anything not listed here is unused by
// the render path; the casts keep the typechecker honest.

function makeTui(cols = 80, rows = 40): TUI {
	return {
		requestRender: vi.fn(),
		terminal: { rows, cols },
	} as unknown as TUI
}

function makeTheme(): Theme {
	return {
		fg: (_color: string, s: string) => s,
		bg: (_color: string, s: string) => s,
		bold: (s: string) => s,
		italic: (s: string) => s,
		underline: (s: string) => s,
		strikethrough: (s: string) => s,
	} as unknown as Theme
}

const TEXT_QUESTION: Question = {
	id: "q1",
	label: "Name",
	prompt: "What is your name?",
	type: "text",
	options: [],
	allowOther: false,
	required: true,
}

const SINGLE_QUESTION: Question = {
	id: "q1",
	label: "Choice",
	prompt: "Pick one",
	type: "single",
	options: [
		{ id: "a", label: "Option A" },
		{ id: "b", label: "Option B" },
	],
	allowOther: false,
	required: true,
}

function makeForm(questions: Question[]) {
	const tui = makeTui()
	const done = vi.fn()
	const form = createQuestionForm(tui, makeTheme(), questions, { title: "Test" }, done)
	return { form, tui, done }
}

describe("createQuestionForm render", () => {
	it("renders a title, prompt, and options at a normal width", () => {
		const { form } = makeForm([SINGLE_QUESTION])
		const lines = form.render(60)
		const text = lines.join("\n")
		expect(text).toContain("Test")
		expect(text).toContain("Pick one")
		expect(text).toContain("Option A")
	})

	describe("narrow terminals", () => {
		// Regression: at width <= 2 the upstream Editor received
		// `width - 2 < 0` and threw RangeError on "─".repeat(-1), crashing the
		// whole TUI on extremely small terminals (uncaughtException).
		for (const width of [1, 2, 3]) {
			it(`does not throw and stays within width ${width} in text input mode`, () => {
				const { form } = makeForm([TEXT_QUESTION])
				// Typing a printable char on a text question switches the form
				// into editor input mode — the path that previously crashed.
				form.handleInput?.("a")
				const lines = form.render(width)
				for (const line of lines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			})

			it(`does not throw and stays within width ${width} in options mode`, () => {
				const { form } = makeForm([SINGLE_QUESTION])
				const lines = form.render(width)
				for (const line of lines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			})
		}
	})
})

/** The criteria list the planning mode shows. The ferment path passes it as
 *  the form description; the questionnaire path passes it as the form title
 *  (the tool's `header` parameter) — both must render as a list. */
const CRITERIA = [
	"I'll consider this done when:",
	"1. The `read` tool returns the parsed file contents for a nested path.",
	"2. `pnpm run lint` passes with no new findings.",
].join("\n")

const CRITERIA_QUESTION: Question = {
	id: "criteria_ok",
	label: "Q1",
	prompt: "Do these completion criteria look right?",
	type: "single",
	options: [{ id: "yes", label: "Yes, looks good" }],
	allowOther: true,
	required: true,
}

describe("createQuestionForm markdown body", () => {
	it("renders a multi-line description as a markdown list", () => {
		const form = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { description: CRITERIA }, vi.fn())
		const text = form.render(80).join("\n")
		// List markers survive.
		expect(text).toContain("1. The read tool returns")
		expect(text).toContain("2. pnpm run lint passes")
		// Inline code is rendered as code, not literal backticks.
		expect(text).not.toContain("`read`")
		expect(text).not.toContain("`pnpm run lint`")
	})

	it("renders a multi-line title as a markdown list, not one bold block", () => {
		const form = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { title: CRITERIA }, vi.fn())
		const text = form.render(80).join("\n")
		expect(text).toContain("1. The read tool returns")
		expect(text).toContain("2. pnpm run lint passes")
		expect(text).not.toContain("`read`")
	})

	it("keeps a single-line title as one bold heading", () => {
		const form = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { title: "Scope check" }, vi.fn())
		const lines = form.render(80)
		const headingLines = lines.filter((l) => l.includes("Scope check"))
		expect(headingLines).toHaveLength(1)
		// The heading is the title itself, not a rendered list body.
		expect(headingLines[0].trim()).toBe("Scope check")
	})

	it("keeps the hanging indent on a wrapped list item", () => {
		const long = `1. ${"A long criterion that has to wrap across several lines to fit the terminal width. ".repeat(3)}`
		const form = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { description: long }, vi.fn())
		const lines = form.render(40)
		const first = lines.findIndex((l) => l.includes("1. A long criterion"))
		expect(first).toBeGreaterThanOrEqual(0)
		// The continuation line is indented under the item text, not at column 1.
		const continuation = lines[first + 1]
		expect(continuation.trim()).not.toBe("")
		expect(continuation.startsWith("    ")).toBe(true)
	})

	it("renders nothing for an empty or whitespace-only description", () => {
		const blank = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { description: "   " }, vi.fn())
		const none = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], {}, vi.fn())
		// A whitespace-only description adds no block at all.
		expect(blank.render(80)).toEqual(none.render(80))
	})

	it("stays within the render width", () => {
		const form = createQuestionForm(makeTui(), makeTheme(), [CRITERIA_QUESTION], { description: CRITERIA }, vi.fn())
		for (const line of form.render(40)) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40)
		}
	})
})

describe("createQuestionForm scrollable body", () => {
	const LONG_CRITERIA = Array.from({ length: 30 }, (_, i) => `${i + 1}. Criterion ${i + 1} with detail.`).join("\n")

	function makeLongForm(rows: number) {
		return createQuestionForm(
			makeTui(80, rows),
			makeTheme(),
			[CRITERIA_QUESTION],
			{ title: "Completion criteria", description: LONG_CRITERIA },
			vi.fn(),
		)
	}

	for (const rows of [12, 20, 40]) {
		it(`fits the form in ${rows} rows and keeps the first criterion visible`, () => {
			const form = makeLongForm(rows)
			const lines = form.render(80)
			expect(lines.length).toBeLessThanOrEqual(rows)
			expect(lines.join("\n")).toContain("Criterion 1 ")
			// The decision options stay on screen.
			expect(lines.join("\n")).toContain("Yes, looks good")
		})
	}

	it("reports the visible range so a hidden tail is never silent", () => {
		const form = makeLongForm(20)
		const text = form.render(80).join("\n")
		expect(text).toContain("of 30")
		expect(text).toContain("shift+")
	})

	it("scrolls the body with shift+down and reaches the last criterion", () => {
		const form = makeLongForm(20)
		form.render(80)
		for (let i = 0; i < 40; i++) form.handleInput?.("\x1b[1;2B")
		const lines = form.render(80)
		expect(lines.join("\n")).toContain("Criterion 30")
		// The options are still usable after scrolling.
		expect(lines.join("\n")).toContain("Yes, looks good")
	})

	it("does not window the body when the terminal height is unknown", () => {
		// A terminal that has not reported its size yet exposes 0 rows.
		const tui = {
			requestRender: vi.fn(),
			terminal: { rows: 0, cols: 80 },
		} as unknown as TUI
		const form = createQuestionForm(
			tui,
			makeTheme(),
			[CRITERIA_QUESTION],
			{ title: "Completion criteria", description: LONG_CRITERIA },
			vi.fn(),
		)
		const text = form.render(80).join("\n")
		expect(text).toContain("Criterion 30")
		expect(text).not.toContain("shift+")
	})

	it("shows the whole body without a hint when it exactly fits", () => {
		const short = ["1. First criterion.", "2. Second criterion.", "3. Third criterion.", "4. Fourth criterion."].join(
			"\n",
		)
		const form = createQuestionForm(
			makeTui(80, 13),
			makeTheme(),
			[CRITERIA_QUESTION],
			{ title: "Completion criteria", description: short },
			vi.fn(),
		)
		const lines = form.render(80)
		const text = lines.join("\n")
		// Every criterion is visible and nothing claims to be hidden.
		expect(text).toContain("Fourth criterion")
		expect(text).not.toContain("shift+")
		expect(lines.length).toBeLessThanOrEqual(13)
	})

	it("reserves the hint row only once the body overflows", () => {
		const short = ["1. First criterion.", "2. Second criterion.", "3. Third criterion.", "4. Fourth criterion."].join(
			"\n",
		)
		const form = createQuestionForm(
			makeTui(80, 12),
			makeTheme(),
			[CRITERIA_QUESTION],
			{ title: "Completion criteria", description: short },
			vi.fn(),
		)
		const lines = form.render(80)
		const text = lines.join("\n")
		expect(text).toContain("of 4")
		expect(lines.length).toBeLessThanOrEqual(12)
	})

	it("keeps the decision controls in a terminal shorter than the form chrome", () => {
		const form = makeLongForm(8)
		const lines = form.render(80)
		const text = lines.join("\n")
		// The criteria body is dropped rather than pushing the controls off screen.
		expect(text).not.toContain("Criterion 30")
		expect(text).toContain("Yes, looks good")
		// The form still fits the rows it was given, so the host clips nothing.
		expect(lines.length).toBeLessThanOrEqual(8)
		// Scrolling is inert while the body is not rendered.
		form.handleInput?.("\x1b[1;2B")
		expect(form.render(80).join("\n")).toContain("Yes, looks good")
	})
})

describe("createQuestionForm heading wrapping", () => {
	it("wraps a long single-line title instead of truncating it", () => {
		const title = "A title whose meaningful final words must remain visible"
		const form = createQuestionForm(makeTui(20, 40), makeTheme(), [CRITERIA_QUESTION], { title }, vi.fn())
		const lines = form.render(20)
		// The tail survives across wrapped lines instead of being cut off.
		const flat = lines
			.map((line) => line.trim())
			.join(" ")
			.replace(/\s+/g, " ")
		expect(flat).toContain("meaningful final words must remain visible")
		expect(flat).not.toContain("…")
	})
})
