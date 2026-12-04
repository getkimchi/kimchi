import { EventEmitter } from "node:events"
import type { TUI } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it, vi } from "vitest"
import { createQuestionForm } from "../extensions/questionnaire/questionnaire-form.js"
import type { Question } from "../extensions/questionnaire/questionnaire-reducer.js"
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

	it("uses a real Theme and the actual two-tab form without errors", () => {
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
			{
				id: "worktree",
				label: "Worktree",
				prompt: "Create a worktree for this branch?",
				type: "single",
				options: [{ id: "yes", label: "Create a worktree" }],
				allowOther: false,
				required: true,
			},
		]
		const form = createQuestionForm(tui, createPromptTheme(), questions, { title: "Start a remote session" }, vi.fn())
		const rendered = form.render(70).join("\n")
		expect(rendered).toContain("Start a remote session")
		expect(rendered).toContain("Branch")
		expect(rendered).toContain("Worktree")
		expect(rendered).toContain("Which branch?")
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
})
