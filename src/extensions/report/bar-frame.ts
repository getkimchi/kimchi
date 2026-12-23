import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateLinesToWidth } from "../../truncate-lines.js"

/** Width available to content: the full width minus one column of indent. */
export function barInnerWidth(width: number): number {
	return Math.max(1, Math.max(1, width) - 1)
}

/**
 * Frame of a report dialog shown in the place of the input bar.
 * Returns: a full-width rule, the bold title, an empty row, then the body.
 * Every non-empty body row gets one space of indent. Every row is cut to `width`.
 */
export function barFrame(theme: Theme, width: number, title: string, body: readonly string[]): string[] {
	const w = Math.max(1, width)
	return truncateLinesToWidth(
		[
			theme.fg("accent", "─".repeat(w)),
			` ${theme.fg("text", theme.bold(title))}`,
			"",
			...body.map((row) => (row === "" ? "" : ` ${row}`)),
		],
		w,
	)
}
