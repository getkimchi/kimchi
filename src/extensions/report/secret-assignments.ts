const MARKER = "[REDACTED-SECRET_FIELD]"
const PRIVATE_KEY_MARKER = "[REDACTED-PRIVATE_KEY]"
export const SECRET_KEY_RE =
	/password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|^key$/i
const PRIVATE_KEY_LABEL_RE = /^[A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*$/
const REDACTION_MARKERS_RE = /\[REDACTED-[^\]\r\n]+\]/g
const TYPE_NAME_RE = /^(?:[Uu]?[Ii]nt|[Ff]loat|[Bb]ig[Uu]?[Ii]nt)\d+\w*$/
const GENERAL_TYPE_NAME_RE = /^[A-Z][A-Za-z0-9<>[\]|]*$/
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const TYPE_WORDS = new Set([
	"string",
	"number",
	"boolean",
	"bigint",
	"any",
	"unknown",
	"never",
	"void",
	"null",
	"undefined",
	"object",
	"symbol",
	"str",
	"int",
	"float",
	"bool",
	"bytes",
	"dict",
	"list",
	"none",
	"true",
	"false",
])
const WHOLE_REFERENCE_RE =
	/^(?:\$[A-Z_][A-Z0-9_]*|\$\{[^}\r\n]+\}|\$\([^()\r\n]+\)|<[^<>\r\n]+>|\{\{[^{}\r\n]+\}\}|%[A-Z_][A-Z0-9_]*%)$/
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

function excludedValue(value: string, key: string, unquoted: boolean, colon = false): boolean {
	if (value.length === 0) return true
	if (onlyRedactionMarkers(value)) return true
	if (!unquoted) return WHOLE_REFERENCE_RE.test(value)
	const reference = value.startsWith("$") || value.startsWith("<") || value.startsWith("(") || value.startsWith("{")
	if (reference || value.includes("(")) return true
	if (TYPE_WORDS.has(value.toLowerCase())) return true
	if (/(?:token|tokens)$/i.test(key) && NUMBER_RE.test(value)) return true
	return unquoted && (TYPE_NAME_RE.test(value) || (colon && !/\d/.test(value) && GENERAL_TYPE_NAME_RE.test(value)))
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

interface KeyLineMatch {
	start: number
	end: number
}

/** Replace runs of base64 lines left when both private-key boundaries were cut off. */
export function scrubKeyMaterial(text: string): string {
	const parts = text.split(/(\r\n|\n|\r|\\+n)/)
	const keyLine = (line: string, finalLine: boolean, firstLine = false): KeyLineMatch | undefined => {
		const prefixLength = /^(?:\d+(?::\s*|\s+)|\t|[+-]\s?)/.exec(line)?.[0].length ?? 0
		const value = line.slice(prefixLength)
		const minimum = finalLine ? 8 : 60
		const head = new RegExp(`^([A-Za-z0-9+/]{${minimum},76}={0,2})`).exec(value)?.[0]
		if (head !== undefined && (finalLine || head.length === value.length)) {
			return { start: 0, end: prefixLength + head.length }
		}
		if (firstLine) {
			const tail = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{60,76}={0,2}$/.exec(line)
			if (tail) return { start: tail.index, end: line.length }
		}
		return undefined
	}
	let result = ""
	let index = 0
	while (index < parts.length) {
		const first = keyLine(parts[index] ?? "", false, true)
		if (!first) {
			result += (parts[index] ?? "") + (parts[index + 1] ?? "")
			index += 2
			continue
		}
		let end = index + 2
		let count = 1
		let last = first
		while (end < parts.length) {
			const middle = keyLine(parts[end] ?? "", false)
			if (!middle) break
			last = middle
			count++
			end += 2
		}
		if (end < parts.length) {
			const final = keyLine(parts[end] ?? "", true)
			if (final) {
				last = final
				count++
				end += 2
			}
		}
		if (count >= 3) {
			const lastLine = parts[end - 2] ?? ""
			result +=
				(parts[index] ?? "").slice(0, first.start) +
				"[REDACTED-KEY_MATERIAL]" +
				lastLine.slice(last.end) +
				(parts[end - 1] ?? "")
		} else result += parts.slice(index, end).join("")
		index = end
	}
	return result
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

function matchSecretValue(
	text: string,
	valueStart: number,
	key: string,
	direct: boolean,
	flag = false,
	colon = false,
): Match {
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
	while (
		cursor < text.length &&
		(direct ? !/[\s'"]/.test(text[cursor] ?? "") : !/[\s;,&'"}]/.test(text[cursor] ?? ""))
	) {
		cursor++
	}
	const spacedUpperCase = !direct && text[valueStart - 1] === " " && /^[A-Z0-9_.-]+$/.test(key)
	let end = cursor
	let value = text.slice(valueStart, end)
	if (!direct && !spacedUpperCase && /[);,]$/.test(value)) {
		end--
		value = text.slice(valueStart, end)
	}
	const allowed = direct || colon || spacedUpperCase || (/[A-Za-z]/.test(value) && /\d/.test(value))
	const excluded = excludedValue(value, key, true, colon)
	return {
		end: Math.max(cursor, end),
		...(allowed && !excluded ? { start: valueStart, valueEnd: end } : {}),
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
	return matchSecretValue(text, cursor, key, direct, false, separator === ":")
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
