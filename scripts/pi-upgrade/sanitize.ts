/** Neutralises GitHub control syntax in npm-provided text while keeping it readable. */
export function sanitizeUpstreamText(text: string): string {
	return (
		text
			.replaceAll("<!--", "<\u200b!--")
			.replaceAll("-->", "-\u200b->")
			.replace(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g, "$1#\u200b$2")
			.replace(/\b(GH)-(\d+)/gi, "$1-\u200b$2")
			// A hex letter distinguishes SHAs from ordinary long decimal counts.
			.replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, (sha) => `${sha.slice(0, 6)}\u200b${sha.slice(6)}`)
			.replace(/(https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/)(issues|pull)\/(\d+)/gi, "$1$2\u200b/$3")
			.replace(/(^|[^\w/@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9_.-]+)?)\b/g, "$1@\u200b$2")
			// An ampersand before # belongs to a character reference emitted by `cell`, not an issue ref.
			.replace(/(^|[^\w&])#(\d+)/g, "$1#\u200b$2")
	)
}
