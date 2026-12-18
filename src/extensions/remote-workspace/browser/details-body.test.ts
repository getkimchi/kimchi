import { describe, expect, it } from "vitest"
import { DETAILS_CUT_LINE, fitDetailsBody } from "./details-body.js"

const body = (n: number) => Array.from({ length: n }, (_, i) => `  line ${i + 1}`)

describe("fitDetailsBody", () => {
	it("puts a blank line above and pads below when the body is short", () => {
		expect(fitDetailsBody(body(2), 6)).toEqual({ lines: ["", "  line 1", "  line 2", "", "", ""], cut: false })
	})

	it("keeps a blank line on both sides when the body fills the room inside them", () => {
		expect(fitDetailsBody(body(4), 6)).toEqual({ lines: ["", ...body(4), ""], cut: false })
	})

	it("drops the blank line above first when the body is one line longer", () => {
		expect(fitDetailsBody(body(5), 6)).toEqual({ lines: [...body(5), ""], cut: false })
	})

	it("drops both blank lines when the body is two lines longer", () => {
		expect(fitDetailsBody(body(6), 6)).toEqual({ lines: body(6), cut: false })
	})

	it("cuts with a … line when the body is longer than the room", () => {
		expect(fitDetailsBody(body(9), 6)).toEqual({ lines: [...body(5), DETAILS_CUT_LINE], cut: true })
		expect(DETAILS_CUT_LINE.trim()).toBe("…")
	})

	it("keeps blank lines that are part of the body", () => {
		expect(fitDetailsBody(["  a", "", "  b"], 5).lines).toEqual(["", "  a", "", "  b", ""])
	})

	it("always returns exactly room lines", () => {
		for (let room = 1; room <= 8; room++) {
			for (let n = 0; n <= 10; n++) expect(fitDetailsBody(body(n), room).lines).toHaveLength(room)
		}
	})

	it("returns one blank line for an empty body", () => {
		expect(fitDetailsBody([], 1)).toEqual({ lines: [""], cut: false })
	})

	it("shows only the … line in a room of one when the body does not fit", () => {
		expect(fitDetailsBody(body(2), 1)).toEqual({ lines: [DETAILS_CUT_LINE], cut: true })
		expect(fitDetailsBody(body(1), 1)).toEqual({ lines: body(1), cut: false })
	})

	it("treats a room of zero or less as one line", () => {
		expect(fitDetailsBody(body(3), 0)).toEqual({ lines: [DETAILS_CUT_LINE], cut: true })
		expect(fitDetailsBody([], -2)).toEqual({ lines: [""], cut: false })
	})
})
