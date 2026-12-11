import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	isKeyRelease,
	Key,
	matchesKey,
	replaceControlCharacters,
	SelectList,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../truncate-lines.js"
import { githubHandoffPrompt } from "./bug-report.js"
import type { FeedbackDraft } from "./feedback-drafts.js"

export type FeedbackReviewAction = "edit" | "github" | "discard" | "keep"

const ACTIONS = [
	{ value: "edit", label: "Review / edit" },
	{ value: "github", label: "Open GitHub issue" },
	{ value: "discard", label: "Discard" },
	{ value: "keep", label: "Keep" },
] as const
const ASIDE_WIDTH = 22
const CONTENT_BAND = 72

/** Text stored in a report is data, never terminal styling instructions. */
function displayText(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").map(replaceControlCharacters).join("\n")
}

function reportBody(draft: FeedbackDraft, theme: Theme, width: number): string[] {
	const sections = [
		["What happened", draft.details],
		...(draft.evidence ? [["Evidence", draft.evidence]] : []),
		...(draft.secondThoughts ? [["Second thoughts", draft.secondThoughts]] : []),
	]
	const source = draft.source === "failures" ? "Captured after tool failures" : "Agent draft"
	const metadata = `${draft.area} · ${source} · ${draft.createdAt.slice(0, 10)}`
	const environment = [`Kimchi ${draft.environment.version}`, draft.environment.os, draft.environment.model]
		.filter(Boolean)
		.join(" · ")
	const lines = [
		...wrapTextWithAnsi(displayText(draft.title), width).map((line) => theme.bold(line)),
		...wrapTextWithAnsi(displayText(metadata), width).map((line) => theme.fg("muted", line)),
	]
	for (const [heading, content] of sections) {
		lines.push("", theme.bold(theme.fg("accent", heading)))
		for (const line of wrapTextWithAnsi(displayText(content), width)) lines.push(theme.fg("text", line))
	}
	lines.push("", ...wrapTextWithAnsi(displayText(environment), width).map((line) => theme.fg("muted", line)))
	return lines
}

export function createFeedbackReviewComponent(
	tui: TUI,
	theme: Theme,
	draft: FeedbackDraft,
	done: (action: FeedbackReviewAction | undefined) => void,
	options: { readOnly?: boolean } = {},
): Component & Required<Pick<Component, "handleInput" | "handleMouse">> {
	const availableActions = options.readOnly ? ACTIONS.filter(({ value }) => value === "keep") : ACTIONS
	let scrollOffset = 0
	let lastWidth = 0
	let cache: { width: number; rows: number; scroll: number; lines: string[] } | undefined
	const actions = new SelectList(
		availableActions.map(({ value, label }) => ({ value, label })),
		availableActions.length,
		{
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.bold(theme.fg("accent", text)),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("muted", text),
			noMatch: (text) => theme.fg("muted", text),
		},
	)
	actions.onSelect = (item) => done(availableActions.find((action) => action.value === item.value)?.value)
	actions.onCancel = () => done(undefined)

	function viewportHeight(width: number): number {
		const chrome = width >= 92 ? 4 : 4 + availableActions.length + 1
		return Math.max(1, Math.floor(tui.terminal.rows * 0.9) - chrome)
	}

	return {
		capturesViewportInput: true,

		handleMouse(event: TuiMouseEvent) {
			const aside = lastWidth >= 92
			const mainWidth = Math.max(1, lastWidth - (aside ? ASIDE_WIDTH + 7 : 4))
			const x = aside ? event.x - (mainWidth + 4) : event.x - 2
			const y = aside ? event.y - 2 : event.y - viewportHeight(lastWidth) - 2
			const overActions = x >= 0 && x < (aside ? ASIDE_WIDTH : mainWidth) && y >= 0 && y < availableActions.length
			if (!overActions && event.type === "wheel") {
				scrollOffset = Math.max(0, scrollOffset + (event.wheelDelta ?? 0))
				cache = undefined
				tui.requestRender()
				return { handled: true }
			}
			if (!overActions) return undefined
			const result = actions.handleMouse({ ...event, x, y })
			cache = undefined
			tui.requestRender()
			return result
		},

		invalidate(): void {
			cache = undefined
			actions.invalidate()
		},

		handleInput(data: string): void {
			if (isKeyRelease(data)) return
			const page = viewportHeight(lastWidth)
			if (matchesKey(data, Key.pageUp)) {
				scrollOffset = Math.max(0, scrollOffset - page)
			} else if (matchesKey(data, Key.pageDown)) {
				scrollOffset += page
			} else if (matchesKey(data, Key.home)) {
				scrollOffset = 0
			} else if (matchesKey(data, Key.end)) {
				scrollOffset = Number.MAX_SAFE_INTEGER
			} else {
				actions.handleInput(data)
			}
			cache = undefined
			actions.invalidate()
			tui.requestRender()
		},

		render(width: number): string[] {
			if (cache?.width === width && cache.rows === tui.terminal.rows && cache.scroll === scrollOffset) {
				return cache.lines
			}
			const aside = width >= 92
			const mainWidth = Math.max(1, width - (aside ? ASIDE_WIDTH + 7 : 4))
			const bodyWidth = Math.min(CONTENT_BAND, mainWidth)
			lastWidth = width
			const body = reportBody(draft, theme, bodyWidth)
			const viewport = viewportHeight(width)
			scrollOffset = Math.min(scrollOffset, Math.max(0, body.length - viewport))
			const right = aside ? [theme.bold(theme.fg("accent", "Actions")), ...actions.render(ASIDE_WIDTH)] : []
			const rule = (text: string) => theme.fg("border", text)
			const frameRow = (left: string, rightText = "") => {
				const leftPad = " ".repeat(Math.max(0, mainWidth - visibleWidth(left)))
				if (!aside) return `${rule("│")} ${left}${leftPad} ${rule("│")}`
				const rightPad = " ".repeat(Math.max(0, ASIDE_WIDTH - visibleWidth(rightText)))
				return `${rule("│")} ${left}${leftPad} ${rule("│")} ${rightText}${rightPad} ${rule("│")}`
			}
			const heading = " Feedback draft "
			const ruleWidth = Math.max(0, width - 2 - visibleWidth(heading))
			const lines = [rule("╭") + theme.bold(theme.fg("accent", heading)) + rule(`${"─".repeat(ruleWidth)}╮`)]
			for (let index = 0; index < viewport; index++) {
				const bodyLine = body[scrollOffset + index]
				lines.push(frameRow(bodyLine === undefined ? "" : bodyLine, right[index] ?? ""))
			}
			if (!aside) {
				lines.push(frameRow(""))
				for (const row of actions.render(mainWidth)) lines.push(frameRow(row))
			}
			const position =
				body.length > viewport ? `${Math.min(body.length, scrollOffset + viewport)}/${body.length} lines` : ""
			lines.push(frameRow("Local draft · not sent", position))
			const controls = aside ? "↑↓ choose · PgUp/PgDn read · Enter select" : "↑↓ choose · PgUp/Dn · Enter select"
			lines.push(frameRow(controls, "Esc keep"))
			lines.push(rule(`╰${"─".repeat(Math.max(1, width - 2))}╯`))
			const rendered = truncateLinesToWidth(lines, width)
			cache = { width, rows: tui.terminal.rows, scroll: scrollOffset, lines: rendered }
			return rendered
		},
	}
}

export type FeedbackCardAction = "review" | "send" | "dismiss"

/** Owned outside the widget factory, so resize/theme changes preserve the exact armed report. */
export interface FeedbackInlineCardState {
	draft: FeedbackDraft
	armed: boolean
	scrollOffset: number
	outcome?: "sending" | "unknown"
}

/** Flat inline controls; this component never opens a dialog or sends a report itself. */
export function createFeedbackCard(
	tui: TUI,
	theme: Theme,
	state: FeedbackInlineCardState,
	done: (action: FeedbackCardAction) => void,
): Component & Required<Pick<Component, "handleInput">> {
	const contents = (width: number) => wrapTextWithAnsi(displayText(githubHandoffPrompt(state.draft)), width)
	return {
		handleInput(data) {
			if (isKeyRelease(data)) return
			if (data === "0" || matchesKey(data, Key.escape)) done("dismiss")
			else if (data === "1") done("review")
			else if (data === "2") {
				if (state.armed) done("send")
				else {
					state.armed = true
					state.scrollOffset = 0
				}
			} else if (state.armed) {
				const page = Math.max(1, tui.terminal.rows - 12)
				if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.up)) {
					state.scrollOffset = Math.max(0, state.scrollOffset - (matchesKey(data, Key.up) ? 1 : page))
				} else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.down)) {
					state.scrollOffset += matchesKey(data, Key.down) ? 1 : page
				} else if (matchesKey(data, Key.home)) state.scrollOffset = 0
				else if (matchesKey(data, Key.end)) state.scrollOffset = Number.MAX_SAFE_INTEGER
			}
			tui.requestRender()
		},
		invalidate() {},
		render(width) {
			const contentWidth = Math.min(72, Math.max(1, width))
			const title = wrapTextWithAnsi(`Feedback draft: ${displayText(state.draft.title)}`, contentWidth)
			if (!state.armed) {
				return [
					...title.map((line) => theme.bold(theme.fg("accent", line))),
					theme.fg("muted", "Local draft. Nothing sent automatically."),
					theme.fg("muted", "1 review · 2 show report · 0 dismiss"),
				].map((line) => truncateToWidth(line, contentWidth, ""))
			}
			const body = contents(contentWidth)
			const viewport = Math.max(1, tui.terminal.rows - 12)
			state.scrollOffset = Math.min(state.scrollOffset, Math.max(0, body.length - viewport))
			const controls =
				state.outcome === "unknown"
					? "Outcome unknown · 1 review · 0 dismiss · retry disabled"
					: state.outcome === "sending"
						? "Creating issue · local draft kept during submission"
						: "2 again create issue · 1 review · 0 dismiss · PgUp/PgDn read"
			return [
				theme.bold(theme.fg("accent", "Review the exact report before sending")),
				...body.slice(state.scrollOffset, state.scrollOffset + viewport).map((line) => theme.fg("text", line)),
				theme.fg("muted", `${Math.min(body.length, state.scrollOffset + viewport)}/${body.length} lines`),
				theme.fg("accent", controls),
			].map((line) => truncateToWidth(line, contentWidth, ""))
		},
	}
}

export async function showFeedbackReview(
	ctx: ExtensionContext,
	draft: FeedbackDraft,
	options: { readOnly?: boolean } = {},
): Promise<FeedbackReviewAction | undefined> {
	return ctx.ui.custom<FeedbackReviewAction | undefined>(
		(tui, theme, _keybindings, done) => createFeedbackReviewComponent(tui, theme, draft, done, options),
		{ overlay: true, overlayOptions: { anchor: "center", width: "85%", maxHeight: "90%" } },
	)
}
