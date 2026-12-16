import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"

export function wrap(text: string, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(1, width))
}

/** The first row of a window that keeps `cursor` in view. */
export function windowStart(cursor: number, total: number, visible: number): number {
	if (total <= visible) return 0
	return Math.max(0, Math.min(cursor - Math.floor(visible / 2), total - visible))
}

/** A list row: "> " marks the selected one. */
export function row(theme: Theme, selected: boolean, text: string, width: number): string {
	const prefix = selected ? theme.fg("accent", "> ") : "  "
	return truncateToWidth(`${prefix}${text}`, Math.max(1, width))
}

/** `first-last of count` over the item rows only; pinned rows such as Continue are not items. */
export function itemRange(start: number, end: number, itemCount: number): string {
	return `${Math.min(start, itemCount - 1) + 1}-${Math.min(end, itemCount)} of ${itemCount}`
}
