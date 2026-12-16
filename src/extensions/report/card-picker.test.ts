import { initTheme, type Theme } from "@earendil-works/pi-coding-agent"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { ReportCardPickerComponent } from "./card-picker.js"

const ENTER = "\r"
const DOWN = "\x1b[B"
const UP = "\x1b[A"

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
	it("requires a second Enter to send and resets confirmation on movement", () => {
		const { component, done } = make()
		component.handleInput(DOWN)
		component.handleInput(ENTER)
		expect(done).not.toHaveBeenCalled()
		expect(component.render(100).join("\n")).toContain("Press Enter again to send")
		component.handleInput(UP)
		component.handleInput(DOWN)
		expect(component.render(100).join("\n")).toContain("Send as written")
		component.handleInput(ENTER)
		expect(done).not.toHaveBeenCalled()
		component.handleInput(ENTER)
		expect(done).toHaveBeenCalledExactlyOnceWith("send")
	})

	it("shows the full draft and the no-conversation explanation", () => {
		const { component } = make("The exact checked draft")
		const text = component.render(100).join("\n")
		expect(text).toContain("The exact checked draft")
		expect(text).toContain("Sends this text and the diagnostics, never the conversation. Review shows everything.")
	})

	it("supports Review, Dismiss, and Escape", () => {
		const review = make()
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
})
