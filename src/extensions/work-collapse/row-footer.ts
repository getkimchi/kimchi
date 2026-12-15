import { visibleWidth } from "@earendil-works/pi-tui"
import type { FoldSegment } from "./fold-plan.js"

export const COLLAPSE_FOOTER_TEXT = "click to collapse"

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
	return width >= visibleWidth(COLLAPSE_FOOTER_TEXT) + ROW_FRAME_CELLS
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
