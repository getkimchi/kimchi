import { describe, expect, it } from "vitest"
import { itemRange } from "./render.js"

describe("itemRange", () => {
	it("counts a window inside the items", () => {
		expect(itemRange(0, 5, 7)).toBe("1-5 of 7")
		expect(itemRange(2, 7, 12)).toBe("3-7 of 12")
	})

	it("stops at the last item when the window ends on a pinned row", () => {
		expect(itemRange(3, 8, 7)).toBe("4-7 of 7")
		expect(itemRange(8, 13, 12)).toBe("9-12 of 12")
	})

	it("counts a single item", () => {
		expect(itemRange(0, 5, 1)).toBe("1-1 of 1")
		expect(itemRange(1, 6, 1)).toBe("1-1 of 1")
	})
})
