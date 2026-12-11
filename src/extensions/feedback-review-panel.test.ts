import type { Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { lightTestTheme } from "./__mocks__/theme.js"
import type { FeedbackDraft } from "./feedback-drafts.js"
import { createFeedbackReviewComponent, type FeedbackReviewAction } from "./feedback-review-panel.js"

const baseDraft: FeedbackDraft = {
	id: "123e4567-e89b-42d3-a456-426614174000",
	createdAt: "2026-12-11T12:00:00.000Z",
	title: "Tool retries exceed the retry budget",
	area: "tools",
	details: "Three consecutive harness failures are captured locally for review.",
	evidence: "Redacted tool excerpts retain the failure sequence.",
	secondThoughts: "A permissions denial should not start the trigger.",
	source: "agent",
	trigger: { kind: "agent" },
	environment: { version: "development", os: "darwin arm64", model: "test-model" },
}

function panel(
	rows = 30,
	draft = baseDraft,
	theme: Theme = createCommandContext().ui.theme,
	options: { readOnly?: boolean } = {},
) {
	const done = vi.fn<(action: FeedbackReviewAction | undefined) => void>()
	const tui = {
		terminal: { rows },
		altScreen: { isActive: vi.fn(() => false) },
		requestRender: vi.fn(),
	} as unknown as TUI
	const component = createFeedbackReviewComponent(tui, theme, draft, done, options)
	return {
		component,
		done,
		text: (width: number) => stripTerminalSequences(component.render(width).join("\n")),
	}
}

describe("feedback review dossier", () => {
	it("separates the full report, metadata, local status, and native actions on a wide terminal", () => {
		const { text, component } = panel()
		const frame = text(100)
		for (const content of [
			"Feedback draft",
			baseDraft.title,
			"tools · Agent draft",
			"What happened",
			"Evidence",
			"Second thoughts",
			"Actions",
			"Local draft · not sent",
			"Review / edit",
			"Open GitHub issue",
			"Discard",
			"Keep",
		]) {
			expect(frame).toContain(content)
		}
		expect(component.render(100).every((line) => visibleWidth(line) === 100)).toBe(true)
	})

	it("collapses to a single readable column on a narrow terminal and clamps extreme geometry", () => {
		const { text, component } = panel(12)
		const frame = text(52)
		expect(frame).toContain(baseDraft.title)
		expect(frame).toContain("Review / edit")
		expect(frame).toContain("Keep")
		for (const width of [1, 12, 32, 52, 96, 180]) {
			expect(component.render(width).every((line) => visibleWidth(line) <= width)).toBe(true)
		}
	})

	it("pages through long reports without hiding the pinned actions", () => {
		const draft = {
			...baseDraft,
			details: "Queue review preserves context. ".repeat(180),
			secondThoughts: "FINAL_CONTEXT_MARKER",
		}
		const { component, text } = panel(12, draft)
		expect(panel(200, draft).text(100)).toContain("FINAL_CONTEXT_MARKER")
		expect(text(100)).not.toContain("FINAL_CONTEXT_MARKER")
		component.handleInput("\x1b[6~")
		const pagedText = text(100)
		expect(pagedText).toContain("Local draft · not sent")
		expect(pagedText).toContain("Review / edit")
		component.handleInput("\x1b[F")
		expect(text(100)).toContain("FINAL_CONTEXT_MARKER")
		component.handleInput("\x1b[H")
		expect(text(100)).not.toContain("FINAL_CONTEXT_MARKER")
	})

	it("uses native selector navigation, Enter, and the safe Escape behavior", () => {
		const { component, done } = panel()
		component.handleInput("\x1b[B")
		component.handleInput("\x1b[B")
		component.handleInput("\r")
		expect(done).toHaveBeenCalledWith("discard")
		const cancelled = panel()
		cancelled.component.handleInput("\x1b")
		expect(cancelled.done).toHaveBeenCalledWith(undefined)
	})

	it("routes clicks to the action rail without changing report scrolling", () => {
		const { component, done, text } = panel()
		text(100)
		const event = {
			button: "left" as const,
			x: 81,
			y: 3,
			screenX: 110,
			screenY: 10,
			width: 100,
			height: 30,
			shift: false,
			alt: false,
			ctrl: false,
		}
		component.handleMouse?.({ ...event, type: "press" })
		component.handleMouse?.({ ...event, type: "click", clickCount: 1 })
		expect(done).toHaveBeenCalledWith("github")
		expect(text(100)).toContain("Local draft · not sent")
	})

	it("bounds wheel scrolling and routes clicks in the narrow action layout", () => {
		const report = panel(12, { ...baseDraft, details: "Fields stay inspectable. ".repeat(400) })
		const event = {
			button: "none" as const,
			x: 10,
			y: 1,
			screenX: 10,
			screenY: 1,
			width: 100,
			height: 12,
			shift: false,
			alt: false,
			ctrl: false,
			type: "wheel" as const,
			wheelDelta: -100,
		}
		report.text(100)
		report.component.handleMouse(event)
		expect(report.text(100)).toContain(baseDraft.title)
		report.component.handleMouse({ ...event, wheelDelta: 1000 })
		expect(report.text(100)).toContain(baseDraft.secondThoughts ?? "")

		const narrow = panel(12)
		narrow.text(52)
		narrow.component.handleMouse({ ...event, button: "left", x: 6, y: 4, width: 52, type: "press" })
		narrow.component.handleMouse({ ...event, button: "left", x: 6, y: 4, width: 52, type: "click" })
		expect(narrow.done).toHaveBeenCalledWith("github")
	})

	it("limits read-only review to Keep and Escape in wide and narrow layouts", () => {
		const before = JSON.stringify(baseDraft)
		for (const width of [52, 100]) {
			const current = panel(30, baseDraft, createCommandContext().ui.theme, { readOnly: true })
			const frame = current.text(width)
			expect(frame).toContain("Keep")
			expect(frame).not.toContain("Open GitHub issue")
			expect(frame).not.toContain("Review / edit")
			expect(frame).not.toContain("Discard")
			current.component.handleInput("\r")
			expect(current.done).toHaveBeenLastCalledWith("keep")
			current.component.handleInput("\x1b")
			expect(current.done).toHaveBeenLastCalledWith(undefined)
		}
		expect(JSON.stringify(baseDraft)).toBe(before)
	})

	it("uses the active light and dark theme palettes and does not render report escape codes", () => {
		const draft = { ...baseDraft, details: "Injected \u001b[31m escape sequences" }
		const dark = panel(30, draft).text(100)
		const light = panel(30, draft, lightTestTheme)
		expect(dark).toContain("[31m")
		expect(light.text(100)).toContain("[31m")
		expect(light.text(100)).toBe(dark)
		const lightRendered = light.component.render(100).join("\n")
		const darkRendered = panel(30, draft).component.render(100).join("\n")
		expect(lightRendered).not.toBe(darkRendered)
	})
})
