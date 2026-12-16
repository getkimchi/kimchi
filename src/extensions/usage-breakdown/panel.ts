import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { visibleWidth } from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../truncate-lines.js"

/** A read-only snapshot of the context and session usage breakdown. */
export function createUsagePanelComponent(
	theme: Theme,
	renderContent: (contentWidth: number) => string[],
	done: () => void,
): Component {
	let cachedLines: string[] | undefined
	let cachedWidth = 0

	return {
		invalidate(): void {
			cachedLines = undefined
		},

		handleInput(_data: string): void {
			done()
		},

		render(width: number): string[] {
			if (cachedLines && cachedWidth === width) return cachedLines
			const contentWidth = Math.max(1, width - 4)
			const border = (text: string): string => theme.fg("accent", text)
			const topRule = border(`╭${"─".repeat(contentWidth + 2)}╮`)
			const bottomRule = border(`╰${"─".repeat(contentWidth + 2)}╯`)
			const boxRow = (styled: string): string => {
				const pad = " ".repeat(Math.max(0, contentWidth - visibleWidth(styled)))
				return `${border("│")} ${styled}${pad} ${border("│")}`
			}
			const lines: string[] = [topRule, boxRow(theme.bold("Usage")), boxRow("")]
			for (const row of renderContent(contentWidth)) lines.push(boxRow(row))
			lines.push(boxRow(""), boxRow(theme.fg("muted", "/usage all for details · press any key to close")), bottomRule)
			cachedLines = truncateLinesToWidth(lines, width)
			cachedWidth = width
			return cachedLines
		},
	}
}
