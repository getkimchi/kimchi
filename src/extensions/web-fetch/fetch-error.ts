// Kept free of imports: the TUI renderer reads it at startup, and the rest of web_fetch loads Playwright code.

/** web_fetch returns failures as normal text results that start with this prefix. */
export const FETCH_ERROR_PREFIX = "Error: "

/** The first line of a failed web_fetch result, without the prefix, or undefined for a success. */
export function fetchErrorLine(text: string): string | undefined {
	if (!text.startsWith(FETCH_ERROR_PREFIX)) return undefined
	return text.slice(FETCH_ERROR_PREFIX.length).split("\n", 1)[0]
}

const UNCHECKED_ADDRESS_PREFIX = "Warning: The address"
const MAX_NAMED_UNCHECKED_HOSTS = 3

/** Formats the legacy unchecked-address warning. New fetches fail closed instead of populating it. */
export function uncheckedAddressNotice(hosts: readonly string[] | undefined): string | undefined {
	if (hosts === undefined || hosts.length === 0) return undefined
	if (hosts.length === 1) {
		return `${UNCHECKED_ADDRESS_PREFIX} of ${hosts[0]} was not checked. Local DNS could not resolve it, so the upstream proxy resolved it.`
	}
	const named = hosts.slice(0, MAX_NAMED_UNCHECKED_HOSTS)
	const rest = hosts.length - named.length
	const list =
		rest > 0 ? `${named.join(", ")} and ${rest} more hosts` : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`
	return `${UNCHECKED_ADDRESS_PREFIX}es of ${list} were not checked. Local DNS could not resolve them, so the upstream proxy resolved them.`
}

/** The unchecked address warning from a result's metadata header. The page body cannot fake it. */
export function uncheckedAddressLine(text: string): string | undefined {
	const header = text.split("\n\n", 1)[0] ?? ""
	return header.split("\n").find((line) => line.startsWith(UNCHECKED_ADDRESS_PREFIX))
}
