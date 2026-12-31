import { describe, expect, it } from "vitest"
import { calculateUserImagePreviewSize } from "./user-image-preview-size.js"

const CELL = { widthPx: 10, heightPx: 20 }

describe("user image preview sizing", () => {
	it.each([
		{
			terminal: "130x42",
			image: { widthPx: 800, heightPx: 500 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [26, 8],
			large: [96, 30],
		},
		{
			terminal: "130x42",
			image: { widthPx: 1600, heightPx: 300 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [41, 4],
			large: [126, 12],
		},
		{
			terminal: "130x42",
			image: { widthPx: 300, heightPx: 1600 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [3, 8],
			large: [11, 30],
		},
		{
			terminal: "130x42",
			image: { widthPx: 40, heightPx: 40 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [8, 4],
			large: [8, 4],
		},
		{
			terminal: "130x42",
			image: { widthPx: 800, heightPx: 800 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [16, 8],
		},
		{
			terminal: "130x42",
			image: { widthPx: 3000, heightPx: 2000 },
			maxSmallColumns: 41,
			maxLargeColumns: 126,
			maxLargeRows: 30,
			small: [24, 8],
		},
		{
			terminal: "80x24",
			image: { widthPx: 800, heightPx: 500 },
			maxSmallColumns: 24,
			maxLargeColumns: 76,
			maxLargeRows: 12,
			small: [24, 8],
			large: [38, 12],
		},
		{
			terminal: "200x60",
			image: { widthPx: 800, heightPx: 500 },
			maxSmallColumns: 64,
			maxLargeColumns: 194,
			maxLargeRows: 48,
			small: [26, 8],
			large: [154, 48],
		},
		{
			terminal: "200x60",
			image: { widthPx: 1600, heightPx: 300 },
			maxSmallColumns: 64,
			maxLargeColumns: 194,
			maxLargeRows: 48,
			small: [64, 6],
		},
	])("$terminal: $image.widthPx x $image.heightPx scales within cell bounds", ({
		image,
		maxSmallColumns,
		maxLargeColumns,
		maxLargeRows,
		small,
		large,
	}) => {
		const actualSmall = calculateUserImagePreviewSize(image, CELL, maxSmallColumns, 8)
		const actualLarge = large ? calculateUserImagePreviewSize(image, CELL, maxLargeColumns, maxLargeRows) : undefined

		expect(actualSmall.columns).toBeGreaterThanOrEqual(small[0] - 1)
		expect(actualSmall.columns).toBeLessThanOrEqual(small[0] + 1)
		expect(actualSmall.rows).toBeGreaterThanOrEqual(small[1] - 1)
		expect(actualSmall.rows).toBeLessThanOrEqual(small[1] + 1)
		if (actualLarge && large) {
			expect(actualLarge.columns).toBeGreaterThanOrEqual(large[0] - 1)
			expect(actualLarge.columns).toBeLessThanOrEqual(large[0] + 1)
			expect(actualLarge.rows).toBeGreaterThanOrEqual(large[1] - 1)
			expect(actualLarge.rows).toBeLessThanOrEqual(large[1] + 1)
		}
		expect(actualSmall.columns * CELL.widthPx).toBeLessThanOrEqual(image.widthPx * 2 + CELL.widthPx)
		expect(actualSmall.rows * CELL.heightPx).toBeLessThanOrEqual(image.heightPx * 2 + CELL.heightPx)
	})

	it("clamps degenerate inputs to one cell", () => {
		expect(calculateUserImagePreviewSize({ widthPx: 0, heightPx: 0 }, CELL, 0, 0)).toEqual({
			columns: 1,
			rows: 1,
		})
	})
})
