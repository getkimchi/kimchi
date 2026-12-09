/**
 * Shared questionnaire form renderer.
 *
 * One `ui.custom` component, driven by the questionnaire reducer, used by both
 * the generic `questionnaire` tool and ferment's `ask_user` prompt UI. The
 * reducer, key handling, and effect application were already identical between
 * the two call sites; this module also unifies the rendering so there is a
 * single look-and-feel (and a single place to change it).
 *
 * Callers differ only in their header content: the `questionnaire` tool passes
 * a single `title`; ferment's `promptForm` passes `title` + `description`.
 *
 * Text questions use the shared single-line `Input` (placeholder under the
 * prompt). Multi-select “Other” still uses the multi-line `Editor`.
 */

import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { Editor, Input, Key, type KeyId, matchesKey, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import {
	type Answer,
	allRequiredAnswered,
	currentOptions,
	currentQuestion,
	initialState,
	isSubmitTab,
	type Question,
	type QuestionnaireEffect,
	type QuestionnaireEvent,
	type QuestionnaireState,
	reduce,
	textPrefill,
} from "./questionnaire-reducer.js"

export interface QuestionFormResult {
	questions: Question[]
	answers: Answer[]
	cancelled: boolean
}

export interface QuestionFormHeader {
	/** Bold heading line shown above the questions. */
	title?: string
	/** Muted context line(s) shown beneath the title. */
	description?: string
}

export interface QuestionFormMultiToggleEvent {
	questionId: string
	optionId: string
	selected: boolean
	answers: Answer[]
}

export interface QuestionFormOptions {
	/** Fired when a multi-select option is toggled (Space / number key). */
	onMultiToggle?: (event: QuestionFormMultiToggleEvent) => void | Promise<void>
	/** Final-tab label (default “Submit”). Creation flow uses “Create workspace”. */
	submitLabel?: string
}

const DEFAULT_TEXT_PLACEHOLDER = "Start typing…"

/** Build the shared questionnaire `ui.custom` component. The component owns the
 *  reducer state, maps keys to reducer events, and renders the form. `done` is
 *  invoked exactly once with the collected answers (or `cancelled: true`). */
export function createQuestionForm(
	tui: TUI,
	theme: Theme,
	questions: Question[],
	header: QuestionFormHeader,
	done: (result: QuestionFormResult) => void,
	options: QuestionFormOptions = {},
): Component {
	let state: QuestionnaireState = initialState(questions)
	let cachedLines: string[] | undefined
	let cachedWidth = 0
	let busy = false
	const isMulti = questions.length > 1
	const submitLabel = options.submitLabel?.trim() || "Submit"
	const editorTheme = {
		borderColor: (s: string) => theme.fg("muted", s),
		selectList: getSelectListTheme(),
	}
	const editor = new Editor(tui, editorTheme)
	editor.focused = true

	function makeTextInput(question?: Question): Input {
		const input = new Input({
			placeholder: question?.placeholder?.trim() || DEFAULT_TEXT_PLACEHOLDER,
			placeholderStyle: (text) => theme.fg("dim", text),
		})
		input.focused = true
		return input
	}

	let textInput = makeTextInput(questions[0]?.type === "text" ? questions[0] : undefined)

	function textQuestionActive(): boolean {
		const q = currentQuestion(state)
		return Boolean(state.inputMode && q?.type === "text")
	}

	function wireTextInput(input: Input): void {
		input.onSubmit = (value) => dispatch({ kind: "editor-submit", value })
		input.onEscape = () => dispatch({ kind: "key-escape" })
	}

	function syncTextInput(question: Question, value: string): void {
		textInput = makeTextInput(question)
		wireTextInput(textInput)
		textInput.setValue(value)
	}

	async function runMultiToggle(eff: Extract<QuestionnaireEffect, { kind: "multi-toggle" }>): Promise<void> {
		if (!options.onMultiToggle) return
		busy = true
		cachedLines = undefined
		tui.requestRender()
		try {
			await options.onMultiToggle({
				questionId: eff.questionId,
				optionId: eff.optionId,
				selected: eff.selected,
				answers: Array.from(state.answers.values()),
			})
		} finally {
			busy = false
			cachedLines = undefined
			tui.requestRender()
		}
	}

	function applyEffects(effects: QuestionnaireEffect[]): void {
		for (const eff of effects) {
			switch (eff.kind) {
				case "render":
					cachedLines = undefined
					tui.requestRender()
					break
				case "editor-set-text": {
					const q = currentQuestion(state)
					if (q?.type === "text") syncTextInput(q, eff.text)
					else editor.setText(eff.text)
					break
				}
				case "editor-handle-input": {
					const q = currentQuestion(state)
					if (q?.type === "text") textInput.handleInput(eff.data)
					else editor.handleInput(eff.data)
					break
				}
				case "multi-toggle":
					void runMultiToggle(eff)
					break
				case "done":
					done({ questions, answers: Array.from(state.answers.values()), cancelled: eff.cancelled })
					break
			}
		}
	}

	function dispatch(event: QuestionnaireEvent): void {
		if (busy) return
		const result = reduce(state, event)
		state = result.state
		applyEffects(result.effects)
	}

	wireTextInput(textInput)
	editor.onSubmit = (value: string) => dispatch({ kind: "editor-submit", value })

	// Text-first forms open the single-line Input immediately (empty unless answered/defaultValue).
	if (state.inputMode && questions[0]?.type === "text") {
		syncTextInput(questions[0], textPrefill(questions[0], state.answers))
	}

	function handleInput(data: string): void {
		if (busy) return
		if (state.inputMode) {
			if (matchesKey(data, Key.escape)) {
				dispatch({ kind: "key-escape" })
				return
			}
			if (textQuestionActive()) {
				textInput.handleInput(data)
			} else {
				editor.handleInput(data)
			}
			cachedLines = undefined
			tui.requestRender()
			return
		}

		if (matchesKey(data, Key.up)) {
			dispatch({ kind: "key-up" })
			return
		}
		if (matchesKey(data, Key.down)) {
			dispatch({ kind: "key-down" })
			return
		}
		if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
			dispatch({ kind: "key-right" })
			return
		}
		if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
			dispatch({ kind: "key-left" })
			return
		}
		if (matchesKey(data, Key.enter)) {
			dispatch({ kind: "key-enter" })
			return
		}
		if (matchesKey(data, Key.escape)) {
			dispatch({ kind: "key-escape" })
			return
		}
		if (data === " ") {
			dispatch({ kind: "key-space" })
			return
		}
		// Number keys 1-9: jump directly to that option (1-based index).
		// Only active for questions that have options (not text questions,
		// which are handled above, and not the submit tab).
		const q = currentQuestion(state)
		if (data.length === 1 && data >= "1" && data <= "9" && q && q.type !== "text") {
			for (let n = 1; n <= 9; n++) {
				if (matchesKey(data, String(n) as KeyId)) {
					dispatch({ kind: "select-option", index: n - 1 })
					return
				}
			}
		}
		if (data.length === 1 && data >= " ") {
			dispatch({ kind: "char-typed", char: data })
		}
	}

	function render(width: number): string[] {
		if (cachedLines && cachedWidth === width) return cachedLines

		const lines: string[] = []
		const q = currentQuestion(state)
		const opts = currentOptions(state)
		const add = (s: string) => {
			for (const line of wrapTextWithAnsi(s, width)) {
				lines.push(line)
			}
		}
		add(theme.fg("accent", "─".repeat(width)))

		if (header.title || header.description) {
			if (header.title) add(` ${theme.fg("text", theme.bold(header.title))}`)
			if (header.description) {
				for (const line of wrapTextWithAnsi(header.description, Math.max(1, width - 2)))
					add(` ${theme.fg("muted", line)}`)
			}
			lines.push("")
		}

		if (isMulti) {
			const tabs: string[] = ["← "]
			for (let i = 0; i < questions.length; i++) {
				const isActive = i === state.currentTab
				const isAnswered = state.answers.has(questions[i].id)
				const lbl = questions[i].label
				const box = isAnswered ? "■" : "□"
				const color = isAnswered ? "success" : "muted"
				const text = ` ${box} ${lbl} `
				const styled = isActive ? theme.bg("selectedBg", theme.fg("text", text)) : theme.fg(color, text)
				tabs.push(`${styled} `)
			}
			const canSubmit = allRequiredAnswered(state)
			const onSubmitTab = isSubmitTab(state)
			const submitText = ` ✓ ${submitLabel} `
			const submitStyled = onSubmitTab
				? theme.bg("selectedBg", theme.fg("text", submitText))
				: theme.fg(canSubmit ? "success" : "dim", submitText)
			tabs.push(`${submitStyled} →`)
			add(` ${tabs.join("")}`)
			lines.push("")
		}

		function renderOptions(): void {
			const toggled = q ? (state.multiToggles.get(q.id) ?? new Set()) : new Set()
			const customText = q ? state.multiCustomText.get(q.id) : undefined
			for (let i = 0; i < opts.length; i++) {
				const opt = opts[i]
				const selected = i === state.optionIndex
				const isOther = opt.isOther === true

				if (q?.type === "multi") {
					const checked = toggled.has(i)
					const prefix = selected ? theme.fg("accent", "> ") : "  "
					const color = selected ? "accent" : "text"
					const status = checked ? theme.fg("success", "connected") : theme.fg("dim", "not connected")
					if (isOther) {
						const labelText = customText ?? opt.label
						const suffix = state.inputMode && q.id === state.inputQuestionId ? " ✎" : customText ? " ✎" : ""
						add(`${prefix}${theme.fg(color, `${i + 1}. ${labelText}${suffix}`)}  ${status}`)
					} else {
						add(`${prefix}${theme.fg(color, `${i + 1}. ${opt.label}`)}  ${status}`)
					}
				} else {
					const prefix = selected ? theme.fg("accent", "> ") : "  "
					const color = selected ? "accent" : "text"
					if (isOther && state.inputMode) {
						add(`${prefix}${theme.fg(color, `${i + 1}. ${opt.label} ✎`)}`)
					} else {
						add(`${prefix}${theme.fg(color, `${i + 1}. ${opt.label}`)}`)
					}
				}
				if (opt.description) {
					for (const descLine of wrapTextWithAnsi(opt.description, Math.max(1, width - 8))) {
						add(`     ${theme.fg("muted", descLine)}`)
					}
				}
			}
		}

		if (state.inputMode && q?.type === "text") {
			add(theme.fg("text", ` ${q.prompt}`))
			lines.push("")
			for (const line of textInput.render(Math.max(1, width - 2))) add(` ${line}`)
			lines.push("")
			add(theme.fg("dim", " Enter to continue • Esc to cancel"))
		} else if (state.inputMode && q) {
			add(theme.fg("text", ` ${q.prompt}`))
			lines.push("")
			if (opts.length > 0) renderOptions()
			lines.push("")
			add(theme.fg("muted", " Your answer:"))
			// Upstream Editor crashes on negative widths ("─".repeat(-1)) at
			// terminal widths <= 2; clamp to a minimum of 1 (same pattern as
			// src/components/editor.ts).
			for (const line of editor.render(Math.max(1, width - 2))) add(` ${line}`)
			lines.push("")
			add(theme.fg("dim", " Enter to submit • Shift+Enter for newline • Esc to cancel"))
		} else if (isSubmitTab(state)) {
			add(theme.fg("accent", theme.bold(` Ready to ${submitLabel.toLowerCase()}`)))
			lines.push("")
			for (const question of questions) {
				const answer = state.answers.get(question.id)
				if (answer) {
					const prefix = answer.wasCustom ? "(wrote) " : ""
					const display = answer.values ? (answer.labels?.join(", ") ?? answer.label) : prefix + answer.label
					add(`${theme.fg("muted", ` ${question.label}: `)}${theme.fg("text", display)}`)
				} else if (!question.required) {
					add(`${theme.fg("muted", ` ${question.label}: `)}${theme.fg("dim", "(skipped)")}`)
				}
			}
			lines.push("")
			if (allRequiredAnswered(state)) {
				add(theme.fg("success", ` Press Enter to ${submitLabel.toLowerCase()}`))
			} else {
				const missing = questions
					.filter((qq) => qq.required && !state.answers.has(qq.id))
					.map((qq) => qq.label)
					.join(", ")
				add(theme.fg("warning", ` Unanswered: ${missing}`))
			}
		} else if (q?.type === "text") {
			add(theme.fg("text", ` ${q.prompt}`))
			if (q.description) {
				for (const line of wrapTextWithAnsi(q.description, Math.max(1, width - 2))) {
					add(` ${theme.fg("muted", line)}`)
				}
			}
			lines.push("")
			const existing = state.answers.get(q.id)
			if (existing) {
				add(theme.fg("muted", ` Current: ${existing.label}`))
				lines.push("")
			}
			add(theme.fg("dim", " Press Enter or start typing to answer"))
		} else if (q) {
			add(theme.fg("text", ` ${q.prompt}`))
			if (q.description) {
				for (const line of wrapTextWithAnsi(q.description, Math.max(1, width - 2))) {
					add(` ${theme.fg("muted", line)}`)
				}
			}
			lines.push("")
			renderOptions()
		}

		lines.push("")
		if (!state.inputMode) {
			let help: string
			if (isSubmitTab(state)) {
				const enterHint = submitLabel.toLowerCase()
				help = isMulti
					? ` ←→ navigate steps • Enter ${enterHint} • Esc cancel`
					: ` Enter ${enterHint} • Esc cancel`
			} else if (q?.type === "multi") {
				help = isMulti
					? " ←→ navigate steps • ↑↓ select • Space connect • Enter next • Esc cancel"
					: " ↑↓ select • Space connect • Enter next • Esc cancel"
			} else if (q?.type === "text") {
				help = isMulti
					? " ←→ navigate steps • Type answer • Enter next • Esc cancel"
					: " Type answer • Enter next • Esc cancel"
			} else {
				help = isMulti
					? " ←→ navigate steps • ↑↓ select • Enter confirm • Esc cancel"
					: " ↑↓ navigate • Enter select • Esc cancel"
			}
			add(theme.fg("dim", help))
		}
		add(theme.fg("accent", "─".repeat(width)))

		// pi-tui crashes if a component emits a line wider than the terminal;
		// hard-truncate the final output as the last line of defense.
		const out = truncateLinesToWidth(lines, width)
		cachedLines = out
		cachedWidth = width
		return out
	}

	return {
		render,
		invalidate: () => {
			cachedLines = undefined
			cachedWidth = 0
			textInput.invalidate()
		},
		handleInput,
	}
}
