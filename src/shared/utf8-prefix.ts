export function utf8Prefix(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return ""
	let prefix = ""
	let bytes = 0
	for (const character of value) {
		const size = Buffer.byteLength(character, "utf8")
		if (bytes + size > maxBytes) break
		prefix += character
		bytes += size
	}
	return prefix
}
