import { decodeKittyPrintable } from "@earendil-works/pi-tui"

/** The `/` filter line of one modal level. */
export interface SearchState {
	query: string
	focused: boolean
}

/** Case-insensitive substring match against any of the given names. */
export function matchesQuery(query: string, ...names: Array<string | undefined>): boolean {
	const q = query.trim().toLowerCase()
	if (q.length === 0) return true
	return names.some((name) => name?.toLowerCase().includes(q))
}

/**
 * Text typed into the search line, or undefined for keys that are not text.
 * A paste arrives as one chunk inside bracketed-paste markers.
 */
export function decodeSearchText(data: string): string | undefined {
	const decoded = decodeKittyPrintable(data)
	if (decoded !== undefined) return decoded
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the paste markers start with ESC
	const pasted = data.replace(/\x1b\[20[01]~/g, "")
	// Line breaks only become spaces inside a paste; a lone Tab or Enter is a key, not text.
	const text = pasted === data ? data : pasted.replace(/[\r\n\t]+/g, " ")
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters must not reach the query
	if (text.length === 0 || /[\x00-\x1f\x7f-\x9f]/.test(text)) return undefined
	return text
}
