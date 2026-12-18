const COMPACT_MIN_CELLS = 16
const COMPACT_MAX_CELLS = 32
const EXPANDED_MIN_CELLS = 40
const EXPANDED_MAX_CELLS = 120

function bounded(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value))
}

/** Responsive compact width: a quarter of the terminal, with conservative bounds. */
export function compactUserImagePreviewWidthCells(width: number, configuredMax = COMPACT_MAX_CELLS): number {
	return bounded(
		Math.floor(width / 4),
		Math.min(COMPACT_MIN_CELLS, configuredMax),
		Math.min(COMPACT_MAX_CELLS, configuredMax),
	)
}

/** Responsive expanded width: 80% of the terminal, bounded and capped to available space. */
export function expandedUserImagePreviewWidthCells(width: number, availableWidth = width): number {
	const percentWidth = bounded(Math.floor(width * 0.8), EXPANDED_MIN_CELLS, EXPANDED_MAX_CELLS)
	return Math.max(1, Math.min(percentWidth, availableWidth))
}
