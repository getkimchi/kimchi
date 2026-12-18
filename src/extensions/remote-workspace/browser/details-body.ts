/** Lines up with the body lines, which start with two spaces. */
export const DETAILS_CUT_LINE = "  …"

/**
 * Fits the body into `room` lines: blank lines around it when it fits, a `…` line when it is cut.
 * Always returns exactly `room` lines (at least one), so the details keep the height of the list.
 */
export function fitDetailsBody(body: readonly string[], room: number): { lines: string[]; cut: boolean } {
	const size = Math.max(1, room)
	if (body.length > size) return { lines: [...body.slice(0, size - 1), DETAILS_CUT_LINE], cut: true }
	// A body that fits in `size - 2` lines keeps a blank line above it. Longer bodies drop that line first.
	const lead = body.length <= size - 2 ? [""] : []
	const lines = [...lead, ...body]
	while (lines.length < size) lines.push("")
	return { lines, cut: false }
}
