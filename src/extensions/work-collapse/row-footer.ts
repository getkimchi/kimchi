import { visibleWidth } from "@earendil-works/pi-tui"
import type { FoldSegment } from "./fold-plan.js"

export const COLLAPSE_FOOTER_TEXT = "▲ collapse"

/** Cells the padding and stroke of a row's box take from the width. */
export const ROW_FRAME_CELLS = 4

interface RowFooterEligibility {
	open: boolean
	fullOutput: boolean
	rowHeight: number
	terminalHeight: number
}

interface RowHeightFrame {
	byMember: Map<object, number>
	total: number
}

const rowHeightFrames = new WeakMap<FoldSegment, RowHeightFrame>()

export function shouldShowRowFooter(input: RowFooterEligibility): boolean {
	return input.open && !input.fullOutput && input.rowHeight > input.terminalHeight
}

export function terminalRowsOrDefault(rows: number | undefined): number {
	return rows !== undefined && Number.isFinite(rows) && rows > 0 ? rows : 24
}

export function rowFooterFits(width: number): boolean {
	return width >= visibleWidth(COLLAPSE_FOOTER_TEXT)
}

/** Fewest `─` on each side worth drawing. With less room, a stub rule reads as noise. */
const MIN_RULE_CELLS = 2

/**
 * A rule with the label in the middle. It must not look like a tool block: the
 * footer is a control that ends the row above, not one more step of work.
 */
export function formatRowFooterLine(width: number): string {
	const label = COLLAPSE_FOOTER_TEXT
	const ruleCells = width - visibleWidth(label) - 2
	if (ruleCells < MIN_RULE_CELLS * 2) return label
	const left = Math.floor(ruleCells / 2)
	return `${"─".repeat(left)} ${label} ${"─".repeat(ruleCells - left)}`
}

export function recordRowMemberHeight(segment: FoldSegment, memberRef: object, renderedLineCount: number): void {
	let frame = rowHeightFrames.get(segment)
	if (!frame) {
		frame = { byMember: new Map(), total: 0 }
		rowHeightFrames.set(segment, frame)
	}

	const previousLineCount = frame.byMember.get(memberRef) ?? 0
	frame.byMember.set(memberRef, renderedLineCount)
	frame.total += renderedLineCount - previousLineCount
}

export function getRowHeight(segment: FoldSegment): number {
	return rowHeightFrames.get(segment)?.total ?? 0
}
