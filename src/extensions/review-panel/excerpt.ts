import { truncateToWidth } from "@earendil-works/pi-tui"
import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"

export function sentenceParts(value: string): string[] {
	const parts: string[] = []
	let start = 0
	let index = 0
	let backtickRun = 0
	while (index < value.length) {
		if (value[index] === "`") {
			let end = index + 1
			while (value[end] === "`") end += 1
			const run = end - index
			if (backtickRun === 0) backtickRun = run
			else if (backtickRun === run) backtickRun = 0
			index = end
			continue
		}
		if (backtickRun === 0 && /[.!?]/.test(value[index] ?? "")) {
			const next = value[index + 1]
			if (next === undefined || /\s/.test(next)) {
				let end = index + 1
				while (end < value.length && /\s/.test(value[end] ?? "")) end += 1
				parts.push(value.slice(start, end))
				start = end
				index = end
				continue
			}
		}
		index += 1
	}
	if (start < value.length) parts.push(value.slice(start))
	return parts.filter((part) => part.trim().length > 0)
}

function hasOpenBacktickSpan(value: string): boolean {
	let run = 0
	for (let index = 0; index < value.length; ) {
		if (value[index] !== "`") {
			index += 1
			continue
		}
		let end = index + 1
		while (value[end] === "`") end += 1
		const width = end - index
		if (run === 0) run = width
		else if (run === width) run = 0
		index = end
	}
	return run !== 0
}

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

export function boundedText(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
	return `${utf8Prefix(value, maxBytes - Buffer.byteLength("…", "utf8"))}…`
}

function excerptBySentence(value: string, sentenceLimit: number): string {
	const normalized = sanitizeReviewDisplayText(value).trim().replace(/\s+/g, " ")
	const sentences = sentenceParts(normalized)
	const truncatedBySentence = sentences.length > sentenceLimit
	let excerpt = sentences.slice(0, sentenceLimit).join("").trim()
	if (hasOpenBacktickSpan(excerpt)) {
		excerpt = normalized
	} else if (truncatedBySentence) {
		excerpt += " …"
	}
	return excerpt
}

export function compactPlainExcerpt(value: string, sentenceLimit: number, maxBytes: number): string {
	return boundedText(excerptBySentence(value, sentenceLimit), maxBytes)
}

export function compactExcerpt(value: string, sentenceLimit: number, maxWidth: number): string {
	return truncateToWidth(excerptBySentence(value, sentenceLimit), maxWidth, "…")
}
