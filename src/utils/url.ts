/** Lowercase host without IPv6 brackets or a trailing dot, so equal hosts compare equal. */
export function normalizeHost(host: string): string {
	return host
		.toLowerCase()
		.replace(/\.$/, "")
		.replace(/^\[|\]$/g, "")
}
