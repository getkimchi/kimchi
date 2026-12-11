import type { Theme } from "@earendil-works/pi-coding-agent"
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import {
	REMOTE_COLORS_CLOSE,
	REMOTE_LABEL,
	REMOTE_LABEL_SHORT,
	remoteColors,
} from "../../../components/remote-badge.js"
import type { Tab } from "./tab-manager.js"

export interface TabBarState {
	tabs: Tab[]
	activeIndex: number
}

export interface TabBarOptions {
	theme: Theme
	/** Shown after the REMOTE label. Empty or missing shows no name. */
	workspaceName?: string
}

const SEP = "\x1b[2m │ \x1b[22m"
const SEP_PLAIN = " │ "
// Between the label (which ends in a space) and the tabs when there is no name.
const LEAD_SEP_NO_NAME = "\x1b[2m│ \x1b[22m"
const INV_OPEN = "\x1b[7m"
const INV_CLOSE = "\x1b[27m"
const DIM_OPEN = "\x1b[2m"
const DIM_CLOSE = "\x1b[22m"
const BOLD_OPEN = "\x1b[1m"
const BOLD_CLOSE = "\x1b[22m"
const WARN_OPEN = "\x1b[33m"
const NAME_MAX = 16
const LEAVE_HINT = "ctrl+d: leave "
const HINT_GAP = 2

interface Piece {
	text: string
	width: number
}

/**
 * The overlay's first line: a full-width bar that says the screen below is a
 * remote workspace. When space runs out it drops, in order: the leave hint,
 * the WORKSPACE word, part of the name, then tabs (the name gets back the
 * space the collapsed tabs free). REMOTE and the active tab stay.
 */
export class TabBar implements Component {
	constructor(
		private readonly getState: () => TabBarState,
		private readonly opts: TabBarOptions,
	) {}

	render(width: number): string[] {
		const w = Math.max(1, width)
		const { tabs, activeIndex } = this.getState()
		const { bg, fg } = remoteColors(this.opts.theme)
		const name = (this.opts.workspaceName ?? "").trim()

		const labels = tabs.map((tab, i) => formatLabel(i, tab, fg))
		const widths = labels.map((l) => visibleWidth(l.plain))
		const sepWidth = visibleWidth(SEP_PLAIN)
		const allTabs = renderTabs(labels, widths, activeIndex, 0, tabs.length)
		const windowed = (budget: number): Piece => {
			const { start, end } = computeWindow(widths, sepWidth, activeIndex, budget)
			return renderTabs(labels, widths, activeIndex, start, end)
		}

		const layout = (label: string, shownName: string, tabsPiece: Piece): Piece => {
			const parts: Piece[] = [{ text: `${BOLD_OPEN} ${label} ${BOLD_CLOSE}`, width: label.length + 2 }]
			if (shownName) parts.push({ text: ` ${shownName}`, width: 1 + visibleWidth(shownName) })
			if (tabsPiece.width > 0) {
				parts.push(shownName ? { text: SEP, width: sepWidth } : { text: LEAD_SEP_NO_NAME, width: 2 })
				parts.push(tabsPiece)
			}
			return { text: parts.map((p) => p.text).join(""), width: parts.reduce((n, p) => n + p.width, 0) }
		}

		const paint = (left: Piece, hint: boolean): string[] => {
			let content = left.text
			let used = left.width
			if (hint) {
				const gap = w - used - LEAVE_HINT.length
				content += " ".repeat(gap) + LEAVE_HINT
				used = w
			}
			if (used > w) return [`${bg}${fg}${truncateToWidth(content, w, "", true)}${REMOTE_COLORS_CLOSE}`]
			return [`${bg}${fg}${content}${" ".repeat(w - used)}${REMOTE_COLORS_CLOSE}`]
		}

		const full = layout(REMOTE_LABEL, name, allTabs)
		if (full.width + HINT_GAP + LEAVE_HINT.length <= w) return paint(full, true)
		if (full.width <= w) return paint(full, false)

		const short = layout(REMOTE_LABEL_SHORT, name, allTabs)
		if (short.width <= w) return paint(short, false)

		const noName = layout(REMOTE_LABEL_SHORT, "", allTabs)
		if (name) {
			// Room for " " + the cut name, with the separator that a name brings.
			const room = w - noName.width - 1 - (sepWidth - 2)
			if (room >= 2) return paint(layout(REMOTE_LABEL_SHORT, cutName(name, room), allTabs), false)
		}

		// Collapse the tabs. Keep a little room for the name, then give it back what is left.
		const labelWidth = REMOTE_LABEL_SHORT.length + 2
		if (name) {
			const reserve = 1 + Math.min(name.length, 2)
			const tabsPiece = windowed(w - labelWidth - sepWidth - reserve)
			const room = w - labelWidth - sepWidth - tabsPiece.width - 1
			if (room >= Math.min(name.length, 2)) {
				return paint(layout(REMOTE_LABEL_SHORT, cutName(name, room), tabsPiece), false)
			}
		}
		return paint(layout(REMOTE_LABEL_SHORT, "", windowed(w - labelWidth - 2)), false)
	}

	invalidate(): void {
		// Tab bar is fully derived from getState() each render; nothing to invalidate.
	}
}

function renderTabs(
	labels: { styled: string; plain: string }[],
	widths: number[],
	activeIndex: number,
	start: number,
	end: number,
): Piece {
	if (labels.length === 0) return { text: "", width: 0 }
	let text = ""
	let width = 0
	if (start > 0) {
		text += `${DIM_OPEN}…${DIM_CLOSE}`
		width += 1
	}
	for (let i = start; i < end; i++) {
		if (i > start) {
			text += SEP
			width += visibleWidth(SEP_PLAIN)
		}
		text += i === activeIndex ? `${INV_OPEN}${labels[i].styled}${INV_CLOSE}` : labels[i].styled
		width += widths[i]
	}
	if (end < labels.length) {
		text += `${DIM_OPEN}…${DIM_CLOSE}`
		width += 1
	}
	return { text, width }
}

/** Cut to `room` columns with "…", without a space before the "…". */
function cutName(name: string, room: number): string {
	if (name.length <= room) return name
	return `${name.slice(0, Math.max(1, room - 1)).trimEnd()}…`
}

// `restoreFg` brings back the bar text color after the warning glyph.
function formatLabel(index: number, tab: Tab, restoreFg: string): { styled: string; plain: string } {
	const num = `${index + 1}`
	const name = truncate(tab.session.name, NAME_MAX)
	// Glyph precedence: degraded ⚠ > disconnected ○ > dirty • > clean.
	// "connecting" is treated as not-yet-degraded so the very first paint
	// doesn't flicker a warning glyph in before the connection establishes.
	// "disconnected" is the lazy state: tab exists for a workspace session
	// we haven't activated yet, so no WebSocket has been opened.
	const degraded =
		tab.connectionStatus !== "open" && tab.connectionStatus !== "connecting" && tab.connectionStatus !== "disconnected"
	if (degraded) {
		const plain = `⚠${num}:${name}`
		const styled = `${WARN_OPEN}⚠${restoreFg}${num}:${name}`
		return { styled, plain }
	}
	if (tab.connectionStatus === "disconnected") {
		const plain = `○${num}:${name}`
		const styled = `${DIM_OPEN}○${DIM_CLOSE}${num}:${name}`
		return { styled, plain }
	}
	const dirty = tab.dirty ? "•" : " "
	const plain = `${dirty}${num}:${name}`
	const styled = tab.dirty ? `${DIM_OPEN}•${DIM_CLOSE}${num}:${name}` : ` ${num}:${name}`
	return { styled, plain }
}

function truncate(s: string, max: number): string {
	if (s.length <= max) return s
	if (max <= 1) return s.slice(0, max)
	return `${s.slice(0, max - 1)}…`
}

function computeWindow(
	widths: number[],
	sepWidth: number,
	activeIndex: number,
	maxWidth: number,
): { start: number; end: number } {
	const total = widths.length
	if (total === 0) return { start: 0, end: 0 }

	// Pessimistic budget: reserve room for leading/trailing "…" markers so we
	// don't have to recompute after deciding to elide.
	const ellipsisReserve = 2
	const budget = Math.max(1, maxWidth - ellipsisReserve)

	// Expand outward from activeIndex until we run out of budget.
	let start = activeIndex
	let end = activeIndex + 1
	let used = widths[activeIndex] ?? 0

	while (used <= budget) {
		let extended = false
		if (end < total) {
			const next = sepWidth + widths[end]
			if (used + next <= budget) {
				used += next
				end += 1
				extended = true
			}
		}
		if (start > 0) {
			const prev = widths[start - 1] + sepWidth
			if (used + prev <= budget) {
				used += prev
				start -= 1
				extended = true
			}
		}
		if (!extended) break
	}

	return { start, end }
}
