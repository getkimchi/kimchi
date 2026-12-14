/**
 * Markdown theme built from an injected extension `Theme`.
 *
 * pi-coding-agent's `getMarkdownTheme()` reads the module-global `theme`, which
 * is only initialized in the interactive mode. Extensions receive their own
 * `Theme` instance and must never rely on that global (see AGENTS.md: "Theme is
 * always passed in"). This module maps an injected `Theme` onto pi-tui's
 * `MarkdownTheme` so a component can render markdown without touching global
 * state.
 */

import type { Theme } from "@earendil-works/pi-coding-agent"
import type { MarkdownTheme } from "@earendil-works/pi-tui"

/**
 * Build a pi-tui `MarkdownTheme` from the given theme.
 *
 * Every markdown element maps onto a foreground theme token. `highlightCode` is
 * intentionally omitted: syntax highlighting needs the global theme's CLI
 * highlighter, and a code block without highlighting still renders correctly.
 */
export function createMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
	}
}
