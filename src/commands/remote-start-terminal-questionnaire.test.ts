import { EventEmitter } from "node:events"
import type { TUI } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { createQuestionForm } from "../extensions/questionnaire/questionnaire-form.js"
import type { Question } from "../extensions/questionnaire/questionnaire-reducer.js"
import { startLocationQuestion } from "../extensions/remote-start-questionnaire.js"
import {
	createPromptTheme,
	promptQuestionnaireBeforeSession,
	toTerminalInput,
} from "./remote-start-terminal-questionnaire.js"

describe("pre-session questionnaire adapter", () => {
	it("can complete immediately, without a complete-before-initialization crash", async () => {
		const input = Object.assign(new EventEmitter(), {
			isRaw: false,
			setRawMode: vi.fn(),
			resume: vi.fn(),
			pause: vi.fn(),
		}) as unknown as typeof process.stdin
		const output = Object.assign(new EventEmitter(), {
			columns: 70,
			rows: 24,
			write: vi.fn(),
		}) as unknown as typeof process.stdout
		const result = await promptQuestionnaireBeforeSession(
			(_tui, _theme, _kb, done) => {
				done("answered")
				return { render: () => [], invalidate: vi.fn(), dispose: vi.fn() }
			},
			undefined, { stdin: input, stdout: output },
		)
		expect(result).toBe("answered")
		expect(input.pause).toHaveBeenCalledOnce()
	})

	it("uses a real Theme and the branch questionnaire form without errors", () => {
		const tui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI
		const questions: Question[] = [
			{
				id: "branch",
				label: "Branch",
				prompt: "Which branch?",
				type: "single",
				options: [{ id: "main", label: "main" }],
				allowOther: false,
				required: true,
			},
		]
		const form = createQuestionForm(
			tui,
			createPromptTheme(),
			questions,
			{ title: "Start a Kimchi remote session" },
			vi.fn(),
		)
		const rendered = form.render(70).join("\n")
		expect(rendered).toContain("Start a Kimchi remote session")
		expect(rendered).toContain("Which branch?")
		expect(rendered).toContain("main")
		for (const line of form.render(70)) expect(visibleWidth(line)).toBeLessThanOrEqual(70)
	})

	it("maps terminal keys into the same tab, option, submit and Escape input as the shared form", () => {
		expect(toTerminalInput({ name: "return" })).toBe("\r")
		expect(toTerminalInput({ name: "tab" })).toBe("\t")
		expect(toTerminalInput({ name: "tab", shift: true })).toBe("\x1b[Z")
		expect(toTerminalInput({ name: "left" })).toBe("\x1b[D")
		expect(toTerminalInput({ name: "down" })).toBe("\x1b[B")
		expect(toTerminalInput({ name: "escape" })).toBe("\x1b")
		expect(toTerminalInput({ name: "c", ctrl: true })).toBe("\x1b") // cancel, never a raw process kill
	})

	it("renders the Local or Remote question the pre-session host will show", () => {
		const tui = { terminal: { rows: 24 }, requestRender: vi.fn() } as unknown as TUI
		const form = createQuestionForm(
			tui,
			createPromptTheme(),
			[startLocationQuestion()],
			{
				title: "Start a Kimchi session",
				description: "Your choice is remembered. Change it in /settings or with ctrl+e before the first message.",
			},
			vi.fn(),
		)
		const rendered = form.render(70).join("\n")
		expect(rendered).toContain("Start a Kimchi session")
		expect(rendered).toContain("Local or remote?")
		expect(rendered).toContain("Local")
		expect(rendered).toContain("Remote Workspace")
		for (const line of form.render(70)) expect(visibleWidth(line)).toBeLessThanOrEqual(70)
	})

	it("paints the Kimchi wordmark above the pre-session form", async () => {
		const { buildLogoLines } = await import("../components/logo-art.js")
		const { createPromptTheme: themeFn, KIMCHI_BRAND_ORANGE } = await import(
			"./remote-start-terminal-questionnaire.js"
		)
		const theme = themeFn()
		const logo = buildLogoLines(theme).join("\n")
		expect(logo).toContain("█")
		expect(logo.length).toBeGreaterThan(0)
		// Brand orange in truecolor (same as the logo SVG), not a dull 256-color amber.
		expect(KIMCHI_BRAND_ORANGE).toBe("#FF521D")
		expect(theme.getFgAnsi("accent")).toBe("\x1b[38;2;255;82;29m")
		expect(logo).toContain(theme.getFgAnsi("accent"))
		expect(theme.getFgAnsi("bashMode")).toBeTruthy()
	})
})
