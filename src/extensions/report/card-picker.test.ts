import { initTheme, type Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { ReportCardPickerComponent } from "./card-picker.js"

const ENTER = "\r"
const DOWN = "\x1b[B"

beforeAll(() => initTheme("default"))

function make(message = "A model call failed and Kimchi gave up (bad_request, HTTP 400).") {
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme
	const done = vi.fn()
	const component = new ReportCardPickerComponent(theme, message, done)
	return { component, done }
}

describe("ReportCardPickerComponent", () => {
	it("opens the checked review with one Enter and has no direct-send confirmation state", () => {
		const { component, done } = make()
		component.handleInput(DOWN)
		expect(component.render(100).join("\n")).toContain("Send as written")
		component.handleInput(ENTER)
		expect(done).toHaveBeenCalledExactlyOnceWith("send")
		component.handleInput(ENTER)
		expect(done).toHaveBeenCalledOnce()
	})

	it("shows the full draft and the no-conversation explanation", () => {
		const { component } = make("The exact checked draft")
		const text = component.render(100).join("\n")
		expect(text).toContain("The exact checked draft")
		expect(text).toContain("You see everything before it is sent. The conversation is not included unless you add it.")
	})

	it("supports Edit first, Dismiss, and Escape", () => {
		const review = make()
		expect(review.component.render(100).join("\n")).toContain("Edit first")
		review.component.handleInput(ENTER)
		expect(review.done).toHaveBeenCalledWith("review")
		const dismiss = make()
		dismiss.component.handleInput(DOWN)
		dismiss.component.handleInput(DOWN)
		dismiss.component.handleInput(ENTER)
		expect(dismiss.done).toHaveBeenCalledWith("dismiss")
		const cancelled = make()
		cancelled.component.handleInput("\x1b")
		expect(cancelled.done).toHaveBeenCalledWith(undefined)
	})

	for (const width of [1, 5, 40, 100]) {
		it(`draws a rule without box borders and stays within width ${width}`, () => {
			const { component } = make()
			const lines = component.render(width)
			expect(lines[0]).toBe("─".repeat(width))
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				expect(line).not.toContain("│")
				expect(line).not.toContain("╭")
				expect(line).not.toContain("╰")
			}
		})
	}
})
