import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"

/** Space between two table columns. */
export const GAP = 2
/** The name column keeps at least this many cells before any other column is dropped. */
const DEFAULT_MIN_NAME_WIDTH = 12

export interface TableColumn {
	id: string
	header: string
	/** Widest of the header and every value. */
	width: number
}

/**
 * Fit the table into `avail` cells. Optional columns are dropped in `dropOrder`
 * until the name column has room; after that the name truncates. The name
 * column is only as wide as its longest value, so the other columns sit next
 * to the names on wide terminals.
 */
export function fitColumns(
	avail: number,
	nameNatural: number,
	columns: TableColumn[],
	dropOrder: string[],
	minNameWidth = DEFAULT_MIN_NAME_WIDTH,
): { nameW: number; columns: TableColumn[] } {
	const extra = (cols: TableColumn[]) => cols.reduce((sum, c) => sum + GAP + c.width, 0)
	const minName = Math.min(minNameWidth, nameNatural)
	let shown = columns
	for (const id of dropOrder) {
		if (minName + extra(shown) <= avail) break
		shown = shown.filter((c) => c.id !== id)
	}
	const nameW = Math.max(1, Math.min(nameNatural, avail - extra(shown)))
	return { nameW, columns: shown }
}

/** Truncate plain text to `width` cells, then style it and pad it to exactly `width`. */
export function cell(text: string, width: number, style: (s: string) => string = (s) => s): string {
	if (width <= 0) return ""
	const clipped = truncateToWidth(text, width, "…")
	return `${clipped.length > 0 ? style(clipped) : ""}${" ".repeat(Math.max(0, width - visibleWidth(clipped)))}`
}

/**
 * Lay out a hint. Each inner array is one hint line from the design; its
 * segments wrap onto more lines when the width is too small, and a segment
 * is never split.
 */
export function packHint(lines: string[][], width: number): string[] {
	const w = Math.max(1, width)
	const out: string[] = []
	for (const segments of lines) {
		let current = ""
		for (const segment of segments) {
			const joined = current ? `${current}  ${segment}` : segment
			if (visibleWidth(joined) <= w || !current) {
				current = joined
			} else {
				out.push(current)
				current = segment
			}
		}
		if (current) out.push(current)
	}
	return out.map((line) => truncateToWidth(line, w, "…"))
}
