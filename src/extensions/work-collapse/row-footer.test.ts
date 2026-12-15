import { describe, expect, it } from "vitest"
import type { FoldSegment } from "./fold-plan.js"
import {
	getRowHeight,
	recordRowMemberHeight,
	rowFooterFits,
	shouldShowRowFooter,
	terminalRowsOrDefault,
} from "./row-footer.js"

const segment = (key: string): FoldSegment => ({
	key,
	members: [],
	tools: [],
	inProgress: false,
	failedCount: 0,
	interruptedCount: 0,
	open: true,
})

describe("row footer eligibility", () => {
	it("requires an open, non-full-output row taller than the terminal", () => {
		expect(shouldShowRowFooter({ open: true, fullOutput: false, rowHeight: 41, terminalHeight: 40 })).toBe(true)
		expect(shouldShowRowFooter({ open: true, fullOutput: false, rowHeight: 40, terminalHeight: 40 })).toBe(false)
		expect(shouldShowRowFooter({ open: false, fullOutput: false, rowHeight: 41, terminalHeight: 40 })).toBe(false)
		expect(shouldShowRowFooter({ open: true, fullOutput: true, rowHeight: 41, terminalHeight: 40 })).toBe(false)
	})

	it("fits only when the width includes the label and four frame cells", () => {
		expect(rowFooterFits(20)).toBe(false)
		expect(rowFooterFits(21)).toBe(true)
	})

	it("uses positive finite terminal rows and defaults invalid values to 24", () => {
		expect(terminalRowsOrDefault(40)).toBe(40)
		expect(terminalRowsOrDefault(undefined)).toBe(24)
		expect(terminalRowsOrDefault(0)).toBe(24)
		expect(terminalRowsOrDefault(-1)).toBe(24)
		expect(terminalRowsOrDefault(Number.NaN)).toBe(24)
		expect(terminalRowsOrDefault(Number.POSITIVE_INFINITY)).toBe(24)
	})
})

describe("row member height accounting", () => {
	it("replaces a member's previous height instead of counting it twice", () => {
		const currentSegment = segment("current")
		const unrelatedSegment = segment("unrelated")
		const memberA = {}
		const memberB = {}

		recordRowMemberHeight(currentSegment, memberA, 5)
		recordRowMemberHeight(currentSegment, memberB, 7)
		expect(getRowHeight(currentSegment)).toBe(12)

		recordRowMemberHeight(currentSegment, memberA, 3)
		expect(getRowHeight(currentSegment)).toBe(10)
		expect(getRowHeight(unrelatedSegment)).toBe(0)
	})

	it("reduces the running total when a smaller-width rerender shortens a member", () => {
		const currentSegment = segment("current")
		const memberA = {}
		const memberB = {}

		recordRowMemberHeight(currentSegment, memberA, 8)
		recordRowMemberHeight(currentSegment, memberB, 5)
		expect(getRowHeight(currentSegment)).toBe(13)

		recordRowMemberHeight(currentSegment, memberA, 2)
		expect(getRowHeight(currentSegment)).toBe(7)
	})
})
