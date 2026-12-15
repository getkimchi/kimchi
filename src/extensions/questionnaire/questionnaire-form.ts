/**
 * Shared questionnaire form renderer.
 *
 * The generic `questionnaire` tool uses one `ui.custom` component driven by
 * the questionnaire reducer. The reducer owns key handling and effect
 * application; this module owns the component's rendering and look-and-feel.
 * Callers can provide an optional `title` and `description` for the header.
 */

import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { Editor, Key, type KeyId, Markdown, matchesKey, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { createMarkdownTheme } from "./markdown-theme.js"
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
} from "./questionnaire-reducer.js"

export interface QuestionFormResult {
	questions: Question[]
	answers: Answer[]
	cancelled: boolean
}

export interface QuestionFormHeader {
	/** Bold heading line shown above the questions. A multi-line title is
	 *  rendered as a markdown body instead of one bold block — that is how the
	 *  planning-mode criteria list reaches this form (the `questionnaire`
	 *  tool's `header` parameter). */
	title?: string
	/** Context block shown beneath the title. Rendered as markdown. */
	description?: string
}

/** Build the shared questionnaire `ui.custom` component. The component owns the
 *  reducer state, maps keys to reducer events, and renders the form. `done` is
 *  invoked exactly once with the collected answers (or `cancelled: true`). */
export function createQuestionForm(
	tui: TUI,
	theme: Theme,
	questions: Question[],
	header: QuestionFormHeader,
	done: (result: QuestionFormResult) => void,
): Component {
	let state: QuestionnaireState = initialState(questions)
	let cachedLines: string[] | undefined
	let cachedWidth = 0
	/** Terminal height the cached lines were rendered for. */
	let cachedRows: number | undefined
	const isMulti = questions.length > 1
	const editorTheme = {
		borderColor: (s: string) => theme.fg("muted", s),
		selectList: getSelectListTheme(),
	}
	const editor = new Editor(tui, editorTheme)
	editor.focused = true

	// ── Scrollable body ──────────────────────────────────────────────────────
	// The form is an inline (non-overlay) component in the editor dock. The host
	// gives it its natural height and clips it from the bottom, so a body taller
	// than the terminal silently loses its top. The component therefore windows
	// its own body and lets the user scroll it.
	const markdownTheme = createMarkdownTheme(theme)
	let bodyScrollOffset = 0
	/** Total rendered body lines — bounds the scroll offset. */
	let bodyLineCount = 0
	/** Body lines that fit in the terminal without scrolling. */
	let bodyVisibleLines = Number.MAX_SAFE_INTEGER

	function maxBodyScrollOffset(): number {
		return Math.max(0, bodyLineCount - bodyVisibleLines)
	}

	function scrollBodyBy(delta: number): void {
		// The body length and the visible window are known only after a render,
		// so scroll input clamps against the last measured values. Without a
		// render yet there is nothing to scroll.
		const next = Math.max(0, Math.min(bodyScrollOffset + delta, maxBodyScrollOffset()))
		if (next === bodyScrollOffset) return
		bodyScrollOffset = next
		cachedLines = undefined
		tui.requestRender()
	}

	interface HeaderBody {
		/** Non-scrolling heading line, when the title is a single line. */
		heading?: string
		/** Scrollable markdown body. */
		body: string[]
	}

	/** Split the header into a heading and a markdown body. A single-line title
	 *  stays a bold heading; a multi-line title becomes a markdown body so a
	 *  criteria list is a list, not one bold blob. */
	function renderHeaderBody(width: number): HeaderBody {
		const body: string[] = []
		let heading: string | undefined
		const pushMarkdown = (text: string) => {
			const md = new Markdown(text, 1, 0, markdownTheme)
			for (const line of md.render(Math.max(1, width - 1))) body.push(line)
		}
		if (header.title) {
			if (header.title.includes("\n")) {
				pushMarkdown(header.title)
			} else {
				heading = ` ${theme.fg("text", theme.bold(header.title))}`
			}
		}
		if (header.description) pushMarkdown(header.description)
		return { heading, body }
	}

	function applyEffects(effects: QuestionnaireEffect[]): void {
		for (const eff of effects) {
			switch (eff.kind) {
				case "render":
					cachedLines = undefined
					tui.requestRender()
					break
				case "editor-set-text":
					editor.setText(eff.text)
					break
				case "editor-handle-input":
					editor.handleInput(eff.data)
					break
				case "done":
					done({ questions, answers: Array.from(state.answers.values()), cancelled: eff.cancelled })
					break
			}
		}
	}

	function dispatch(event: QuestionnaireEvent): void {
		const result = reduce(state, event)
		state = result.state
		applyEffects(result.effects)
	}

	editor.onSubmit = (value: string) => dispatch({ kind: "editor-submit", value })

	function handleInput(data: string): void {
		if (state.inputMode) {
			if (matchesKey(data, Key.escape)) {
				dispatch({ kind: "key-escape" })
				return
			}
			editor.handleInput(data)
			cachedLines = undefined
			tui.requestRender()
			return
		}

		// Body scrolling. Shift+↑/↓ (and pageUp/pageDown) scroll the header
		// body when it does not fit on screen. These are checked before the
		// option navigation keys so a long criteria list can be reviewed
		// without moving the selection.
		if (matchesKey(data, Key.shift("up"))) {
			scrollBodyBy(-1)
			return
		}
		if (matchesKey(data, Key.shift("down"))) {
			scrollBodyBy(1)
			return
		}
		if (matchesKey(data, Key.pageUp)) {
			scrollBodyBy(-Math.max(1, bodyVisibleLines))
			return
		}
		if (matchesKey(data, Key.pageDown)) {
			scrollBodyBy(Math.max(1, bodyVisibleLines))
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
		// The body's share of the terminal depends on the terminal height, so the
		// cache must be invalidated when the terminal is resized — not just when
		// the width changes.
		const terminalRows = tui.terminal.rows
		if (cachedLines && cachedWidth === width && cachedRows === terminalRows) return cachedLines

		const lines: string[] = []
		const q = currentQuestion(state)
		const opts = currentOptions(state)
		const add = (s: string) => {
			for (const line of wrapTextWithAnsi(s, width)) {
				lines.push(line)
			}
		}
		add(theme.fg("accent", "─".repeat(width)))

		// The body (title/description) is rendered as markdown and windowed to
		// the height left over after the rest of the form. The rest of the form
		// is rendered first so the budget reflects the real remainder.
		const headerBody = renderHeaderBody(width)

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
			const submitText = " ✓ Submit "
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
					const box = checked ? "[x]" : "[ ]"
					const prefix = selected ? theme.fg("accent", "> ") : "  "
					const color = selected ? "accent" : "text"
					if (isOther) {
						const labelText = customText ?? opt.label
						const suffix = state.inputMode && q.id === state.inputQuestionId ? " ✎" : customText ? " ✎" : ""
						add(`${prefix}${theme.fg(color, `${box} ${i + 1}. ${labelText}${suffix}`)}`)
					} else {
						add(`${prefix}${theme.fg(color, `${box} ${i + 1}. ${opt.label}`)}`)
					}
				} else {
					const prefix = selected ? theme.fg("accent", "> ") : "  "
					const color = selected ? "accent" : "text"
					if (isOther && state.inputMode) {
						add(`${prefix}${theme.fg("accent", `${i + 1}. ${opt.label} ✎`)}`)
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

		if (state.inputMode && q) {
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
			add(theme.fg("accent", theme.bold(" Ready to submit")))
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
				add(theme.fg("success", " Press Enter to submit"))
			} else {
				const missing = questions
					.filter((qq) => qq.required && !state.answers.has(qq.id))
					.map((qq) => qq.label)
					.join(", ")
				add(theme.fg("warning", ` Unanswered: ${missing}`))
			}
		} else if (q?.type === "text") {
			add(theme.fg("text", ` ${q.prompt}`))
			lines.push("")
			const existing = state.answers.get(q.id)
			if (existing) {
				add(theme.fg("muted", ` Current: ${existing.label}`))
				lines.push("")
			}
			add(theme.fg("dim", " Press Enter or start typing to answer"))
		} else if (q) {
			add(theme.fg("text", ` ${q.prompt}`))
			lines.push("")
			renderOptions()
		}

		lines.push("")
		if (!state.inputMode) {
			let help: string
			if (isSubmitTab(state)) {
				help = isMulti ? " Tab/←→ navigate • Enter submit • Esc cancel" : " Enter submit • Esc cancel"
			} else if (q?.type === "multi") {
				help = isMulti
					? " Tab/←→ navigate • ↑↓/1-9 select • Space toggle • Enter submit • Esc cancel"
					: " ↑↓/1-9 navigate • Space toggle • Enter submit • Esc cancel"
			} else if (q?.type === "text") {
				help = isMulti
					? " Tab/←→ navigate • Type answer • Enter edit • Esc cancel"
					: " Type answer • Enter edit • Esc cancel"
			} else {
				help = isMulti
					? " Tab/←→ navigate • ↑↓ select • 1-9 pick • Enter confirm • Esc cancel"
					: " ↑↓ navigate • 1-9 pick • Enter select • Esc cancel"
			}
			add(theme.fg("dim", help))
		}

		// Render the body last: the lines added so far are the form chrome, so
		// the body's share of the terminal is what is left over. The host clips
		// an over-tall inline component from the bottom, so the body must own
		// its window — otherwise a long criteria list silently loses its top.
		//
		// A one-line title still wraps: truncating it would hide prompt context
		// the user needs in order to answer.
		const headingLines = headerBody.heading ? wrapTextWithAnsi(headerBody.heading, width) : []
		const bodyTotal = headerBody.body.length
		// Only the bottom border is still to come; the spacer and key hint are
		// already in `lines`, so they must not be charged twice.
		const chromeLines = lines.length + 1
		const space = terminalRows > 0 ? terminalRows - chromeLines : Number.MAX_SAFE_INTEGER

		// The heading is context, the body is content, and the controls are
		// mandatory. Under pressure spend the rows in that order of preference:
		// a heading that would consume the only free row yields to the body, and
		// with no free row at all neither is emitted so the controls still fit.
		let headingOut = headingLines
		let budget = space - headingLines.length
		if (space <= 0) {
			headingOut = []
			budget = 0
		} else if (budget <= 0 && headingLines.length > 0) {
			headingOut = []
			budget = space
		}

		const bodyLines: string[] = []
		if (bodyTotal > 0 && budget > 0) {
			const overflows = bodyTotal > budget
			// The scroll hint costs one row, but only when the body overflows — and
			// content wins when a single row is all that fits.
			const showHint = overflows && budget >= 2
			bodyVisibleLines = Math.max(0, overflows ? budget - (showHint ? 1 : 0) : budget)
			bodyLineCount = bodyTotal
			bodyScrollOffset = Math.max(0, Math.min(bodyScrollOffset, maxBodyScrollOffset()))
			const visibleBody = headerBody.body.slice(bodyScrollOffset, bodyScrollOffset + bodyVisibleLines)
			for (const line of visibleBody) {
				for (const wrapped of wrapTextWithAnsi(line, width)) bodyLines.push(wrapped)
			}
			if (showHint) {
				const lastVisible = Math.min(bodyTotal, bodyScrollOffset + bodyVisibleLines)
				bodyLines.push(
					theme.fg("muted", `  … ${bodyScrollOffset + 1}-${lastVisible} of ${bodyTotal} (shift+↑/↓ to scroll)`),
				)
			}
		} else {
			// No room for the body: render it without a window rather than spending
			// rows the decision controls need, so the user can still answer.
			bodyVisibleLines = 0
			bodyLineCount = bodyTotal
			bodyScrollOffset = 0
		}
		// Splice the body in above the question/options so the decision controls
		// always stay on screen.
		lines.splice(1, 0, ...headingOut, ...bodyLines)

		add(theme.fg("accent", "─".repeat(width)))

		// pi-tui crashes if a component emits a line wider than the terminal;
		// hard-truncate the final output as the last line of defense.
		const out = truncateLinesToWidth(lines, width)
		cachedLines = out
		cachedWidth = width
		cachedRows = terminalRows
		return out
	}

	return {
		render,
		invalidate: () => {
			cachedLines = undefined
			cachedWidth = 0
		},
		handleInput,
	}
}
