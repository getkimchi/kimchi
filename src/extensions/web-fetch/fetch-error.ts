// Kept free of imports: the TUI renderer reads it at startup, and the rest of web_fetch loads Playwright code.

/** web_fetch returns failures as normal text results that start with this prefix. */
export const FETCH_ERROR_PREFIX = "Error: "

/** The first line of a failed web_fetch result, without the prefix, or undefined for a success. */
export function fetchErrorLine(text: string): string | undefined {
	if (!text.startsWith(FETCH_ERROR_PREFIX)) return undefined
	return text.slice(FETCH_ERROR_PREFIX.length).split("\n", 1)[0]
}
