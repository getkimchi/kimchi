import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"

export function wrap(text: string, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(1, width))
}

/** A list row: "> " marks the selected one. */
export function row(theme: Theme, selected: boolean, text: string, width: number): string {
	const prefix = selected ? theme.fg("accent", "> ") : "  "
	return truncateToWidth(`${prefix}${text}`, Math.max(1, width))
}
