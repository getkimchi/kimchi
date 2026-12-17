const MARKER = "[REDACTED-SECRET_FIELD]"
const PRIVATE_KEY_MARKER = "[REDACTED-PRIVATE_KEY]"
const SECRET_KEY_RE = /password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential/i
const PRIVATE_KEY_LABEL_RE = /^[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*$/
const REDACTION_MARKERS_RE = /\[REDACTED-[^\]\r\n]+\]/g
const TYPE_NAME_RE = /^(?:[Uu]?[Ii]nt|[Ff]loat|[Bb]ig[Uu]?[Ii]nt)\d+\w*$/
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const LITERALS = new Set(["true", "false", "null", "undefined", "none"])
const USER_FLAGS = ["--proxy-user", "--user", "-u"] as const

interface Quote {
	quote: string
	slashes: string
	end: number
}

interface Match {
	end: number
	start?: number
	valueEnd?: number
}

function keyCharacter(char: string | undefined): boolean {
	return char !== undefined && /[\w.-]/.test(char)
}

function quoteAt(text: string, index: number): Quote | undefined {
	let cursor = index
	while (text[cursor] === "\\") cursor++
	const quote = text[cursor]
	if (quote !== '"' && quote !== "'") return undefined
	return { quote, slashes: text.slice(index, cursor), end: cursor + 1 }
}

function sameQuote(left: Quote, right: Quote): boolean {
	return left.quote === right.quote && left.slashes === right.slashes
}

function onlyRedactionMarkers(value: string): boolean {
	return value.includes("[REDACTED-") && value.replace(REDACTION_MARKERS_RE, "").trim().length === 0
}

function excludedValue(value: string, key: string, unquoted: boolean): boolean {
	if (value.length === 0 || value.includes("(")) return true
	if (onlyRedactionMarkers(value)) return true
	if (value.startsWith("$") || value.startsWith("<") || value.startsWith("(") || value.startsWith("{")) return true
	if (LITERALS.has(value.toLowerCase())) return true
	if (/(?:token|tokens)$/i.test(key) && NUMBER_RE.test(value)) return true
	return unquoted && TYPE_NAME_RE.test(value)
}

function applyReplacements(text: string, replacements: Array<{ start: number; end: number }>): string {
	if (replacements.length === 0) return text
	let result = ""
	let copied = 0
	for (const replacement of replacements) {
		result += text.slice(copied, replacement.start) + MARKER
		copied = replacement.end
	}
	return result + text.slice(copied)
}

/** Replace complete PEM private-key blocks and fragments missing either boundary. */
export function scrubPrivateKeys(text: string): string {
	const beginMarker = `${"-".repeat(5)}BEGIN `
	let result = ""
	let copied = 0
	let cursor = 0
	while (cursor < text.length) {
		const begin = text.indexOf(beginMarker, cursor)
		if (begin < 0) break
		const labelStart = begin + beginMarker.length
		const beginEnd = text.indexOf("-----", labelStart)
		if (beginEnd < 0) break
		const label = text.slice(labelStart, beginEnd)
		if (!PRIVATE_KEY_LABEL_RE.test(label)) {
			cursor = begin + beginMarker.length
			continue
		}
		const endMarker = `-----END ${label}-----`
		const end = text.indexOf(endMarker, beginEnd + 5)
		const replacementEnd = end < 0 ? text.length : end + endMarker.length
		result += scrubUnmatchedPrivateKeyEnds(text.slice(copied, begin)) + PRIVATE_KEY_MARKER
		copied = replacementEnd
		cursor = replacementEnd
		if (end < 0) break
	}
	return result + scrubUnmatchedPrivateKeyEnds(text.slice(copied))
}

function scrubUnmatchedPrivateKeyEnds(text: string): string {
	const endMarker = `${"-".repeat(5)}END `
	let result = ""
	let copied = 0
	let cursor = 0
	let changed = false
	while (cursor < text.length) {
		const end = text.indexOf(endMarker, cursor)
		if (end < 0) break
		const labelStart = end + endMarker.length
		const endEnd = text.indexOf("-----", labelStart)
		if (endEnd < 0) break
		const label = text.slice(labelStart, endEnd)
		if (!PRIVATE_KEY_LABEL_RE.test(label)) {
			cursor = end + endMarker.length
			continue
		}
		result += PRIVATE_KEY_MARKER
		copied = endEnd + 5
		cursor = copied
		changed = true
	}
	return changed ? result + text.slice(copied) : text
}

/** Redact values attached to secret-looking keys without recursive or backtracking expressions. */
export function scrubSecretAssignments(text: string): string {
	const replacements: Array<{ start: number; end: number }> = []
	let index = 0
	while (index < text.length) {
		const char = text[index]
		const possibleKey = keyCharacter(char) && !keyCharacter(text[index - 1])
		const possibleQuote = (char === '"' || char === "'" || char === "\\") && text[index - 1] !== "\\"
		if (!possibleKey && !possibleQuote) {
			index++
			continue
		}
		let match: Match | undefined
		if (possibleKey) match = matchUserCredential(text, index) ?? matchNetrc(text, index)
		match ??= matchAssignment(text, index)
		if (match === undefined) {
			index++
			continue
		}
		if (match.start !== undefined && match.valueEnd !== undefined) {
			replacements.push({ start: match.start, end: match.valueEnd })
		}
		index = Math.max(index + 1, match.end)
	}
	return applyReplacements(text, replacements)
}

function matchSecretValue(text: string, valueStart: number, key: string, direct: boolean, flag = false): Match {
	let cursor = valueStart
	const openingValueQuote = quoteAt(text, valueStart)
	if (openingValueQuote) {
		cursor = openingValueQuote.end
		const contentStart = cursor
		while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r") {
			const runStart = cursor
			if (text[cursor] === "\\") {
				while (text[cursor] === "\\") cursor++
			}
			const closingValueQuote = quoteAt(text, runStart)
			if (closingValueQuote && sameQuote(openingValueQuote, closingValueQuote)) {
				const value = text.slice(contentStart, runStart)
				return {
					end: closingValueQuote.end,
					...(excludedValue(value, key, false) ? {} : { start: contentStart, valueEnd: runStart }),
				}
			}
			if (cursor === runStart) cursor++
		}
		return { end: cursor }
	}
	if (flag && text[cursor] === "-") return { end: cursor }
	while (cursor < text.length && !/[\s;,&'"]/.test(text[cursor] ?? "")) cursor++
	const value = text.slice(valueStart, cursor)
	const allowed = direct || (/[A-Za-z]/.test(value) && /\d/.test(value))
	return {
		end: cursor,
		...(allowed && !excludedValue(value, key, true) ? { start: valueStart, valueEnd: cursor } : {}),
	}
}

function matchAssignment(text: string, start: number): Match | undefined {
	let cursor = start
	const openingKeyQuote = quoteAt(text, cursor)
	if (openingKeyQuote) cursor = openingKeyQuote.end
	const keyStart = cursor
	while (keyCharacter(text[cursor])) cursor++
	const key = text.slice(keyStart, cursor)
	if (key.length < 1 || key.length > 100 || !SECRET_KEY_RE.test(key)) return undefined
	if (openingKeyQuote) {
		const closingKeyQuote = quoteAt(text, cursor)
		if (!closingKeyQuote || !sameQuote(openingKeyQuote, closingKeyQuote)) return undefined
		cursor = closingKeyQuote.end
	}
	if (!openingKeyQuote && key.startsWith("--") && (text[cursor] === " " || text[cursor] === "\t")) {
		while (text[cursor] === " " || text[cursor] === "\t") cursor++
		return matchSecretValue(text, cursor, key, true, true)
	}
	while (text[cursor] === " " || text[cursor] === "\t") cursor++
	const separator = text[cursor]
	if (separator !== ":" && separator !== "=") return undefined
	const separatorIndex = cursor++
	const direct =
		separator === "=" &&
		text[separatorIndex - 1] !== " " &&
		text[separatorIndex - 1] !== "\t" &&
		text[cursor] !== " " &&
		text[cursor] !== "\t"
	while (text[cursor] === " " || text[cursor] === "\t") cursor++
	return matchSecretValue(text, cursor, key, direct)
}

function matchUserCredential(text: string, start: number): Match | undefined {
	const flag = USER_FLAGS.find(
		(candidate) =>
			text.startsWith(candidate, start) &&
			(text[start + candidate.length] === " " || text[start + candidate.length] === "\t"),
	)
	if (!flag) return undefined
	let cursor = start + flag.length
	while (text[cursor] === " " || text[cursor] === "\t") cursor++
	const openingQuote = quoteAt(text, cursor)
	let contentStart = cursor
	let contentEnd = cursor
	let end = cursor
	if (openingQuote) {
		contentStart = openingQuote.end
		cursor = contentStart
		let closed = false
		while (cursor < text.length && text[cursor] !== "\n" && text[cursor] !== "\r") {
			const runStart = cursor
			if (text[cursor] === "\\") while (text[cursor] === "\\") cursor++
			const closingQuote = quoteAt(text, runStart)
			if (closingQuote && sameQuote(openingQuote, closingQuote)) {
				contentEnd = runStart
				end = closingQuote.end
				closed = true
				break
			}
			if (cursor === runStart) cursor++
		}
		if (!closed) return { end: cursor }
	} else {
		while (cursor < text.length && !/\s/.test(text[cursor] ?? "")) cursor++
		contentEnd = cursor
		end = cursor
	}
	const colon = text.indexOf(":", contentStart)
	if (colon < 0 || colon >= contentEnd) return { end }
	const user = text.slice(contentStart, colon)
	const value = text.substring(colon + 1, contentEnd)
	if (/^\d+$/.test(user) && /^\d+$/.test(value)) return { end }
	return {
		end,
		...(excludedValue(value, "password", true) ? {} : { start: colon + 1, valueEnd: contentEnd }),
	}
}

function skipWhitespace(text: string, start: number): number {
	let cursor = start
	while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor++
	return cursor
}

function matchNetrc(text: string, start: number): Match | undefined {
	if (!text.startsWith("login", start) || keyCharacter(text[start + 5])) return undefined
	let cursor = skipWhitespace(text, start + 5)
	if (cursor === start + 5) return undefined
	while (cursor < text.length && !/\s/.test(text[cursor] ?? "")) cursor++
	cursor = skipWhitespace(text, cursor)
	if (!text.startsWith("password", cursor) || keyCharacter(text[cursor + 8])) return undefined
	const valueStart = skipWhitespace(text, cursor + 8)
	if (valueStart === cursor + 8) return { end: cursor + 8 }
	return matchSecretValue(text, valueStart, "password", true)
}
