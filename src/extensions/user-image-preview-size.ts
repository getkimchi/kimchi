import {
	type CellDimensions,
	calculateImageCellSize,
	type ImageDimensions,
} from "@earendil-works/pi-tui/dist/terminal-image.js"

const MAX_NATURAL_SCALE = 2

function positiveInteger(value: number): number {
	return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1
}

/** Scale one complete image into cell bounds, without cropping or exceeding 2× natural size. */
export function calculateUserImagePreviewSize(
	image: ImageDimensions,
	cell: CellDimensions,
	maxInnerColumns: number,
	maxImageRows: number,
): { columns: number; rows: number } {
	const widthPx = positiveInteger(image.widthPx)
	const heightPx = positiveInteger(image.heightPx)
	const cellWidthPx = positiveInteger(cell.widthPx)
	const cellHeightPx = positiveInteger(cell.heightPx)
	const naturalColumns = Math.max(1, Math.ceil((widthPx * MAX_NATURAL_SCALE) / cellWidthPx))
	const naturalRows = Math.max(1, Math.ceil((heightPx * MAX_NATURAL_SCALE) / cellHeightPx))
	const columns = Math.min(positiveInteger(maxInnerColumns), naturalColumns)
	const rows = Math.min(positiveInteger(maxImageRows), naturalRows)

	return calculateImageCellSize(
		{ widthPx, heightPx },
		columns,
		rows,
		{ widthPx: cellWidthPx, heightPx: cellHeightPx },
		true,
	)
}
