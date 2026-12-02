import type { Node } from "web-tree-sitter"
import type { Draft, ParsedBash, Word } from "./bash-model.js"

type Quote = "'" | '"' | "ansi-c"
export type ConvertBody = (body: Node) => Draft<ParsedBash> | null
type NodeText = (node: Node) => string

function isWordDelimiter(char: string): boolean {
	return /[ \t\n]/.test(char) || ";|&<>()".includes(char)
}

// Separators inside nested braces belong to the nested form, not this candidate.
export function isBraceForm(text: string, openIndex: number): boolean {
	let depth = 1
	let hasSeparator = false
	let quote: Quote | undefined

	for (let i = openIndex + 1; i < text.length; i++) {
		const char = text[i]
		if (quote !== undefined) {
			if (char === "\\" && (quote === '"' || quote === "ansi-c") && i + 1 < text.length) i++
			else if (char === (quote === "ansi-c" ? "'" : quote)) quote = undefined
			continue
		}
		if (char === "$" && text[i + 1] === "'") {
			quote = "ansi-c"
			i++
			continue
		}
		if (char === "\\") {
			i++
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			continue
		}
		if (isWordDelimiter(char)) return false
		if (char === "{") {
			depth++
			continue
		}
		if (char === "}") {
			if (depth === 1) return hasSeparator
			depth--
			continue
		}
		if (depth !== 1) continue
		if (char === "," || (char === "." && text[i + 1] === ".")) hasSeparator = true
	}
	return false
}

export function emptyWord(): Draft<Word> {
	return { text: "", unknown: false, quoted: false, globs: false, brace: false, nested: [], procSubst: false }
}

export function merge(into: Draft<Word>, part: Draft<Word>): void {
	into.text += part.text
	into.unknown ||= part.unknown
	into.globs ||= part.globs
	into.brace ||= part.brace
	into.procSubst ||= part.procSubst
	into.nested.push(...part.nested)
}

function scanWordFlags(text: string): { globs: boolean; brace: boolean } {
	let quote: Quote | undefined
	let bracketOpen = false
	const braces: boolean[] = []
	const flags = { globs: false, brace: false }

	for (let i = 0; i < text.length; i++) {
		const char = text[i]
		if (quote !== undefined) {
			if (char === "\\" && (quote === '"' || quote === "ansi-c") && i + 1 < text.length) i++
			else if (char === (quote === "ansi-c" ? "'" : quote)) quote = undefined
			continue
		}
		if (char === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) {
			quote = text[i + 1] === "'" ? "ansi-c" : '"'
			i++
			continue
		}
		if (char === "\\") {
			i++
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			continue
		}
		if (isWordDelimiter(char)) {
			bracketOpen = false
			braces.length = 0
			continue
		}
		if (char === "*" || char === "?") flags.globs = true
		else if (char === "[") bracketOpen = true
		else if (char === "]" && bracketOpen) {
			flags.globs = true
			bracketOpen = false
		} else if (char === "{") braces.push(false)
		else if (char === "}" && braces.length > 0) {
			if (braces.pop()) flags.brace = true
		} else if (braces.length > 0 && (char === "," || (char === "." && text[i + 1] === "."))) {
			// A separator belongs to the innermost open brace, so `{{a,b}}` expands.
			braces[braces.length - 1] = true
		}
	}
	return flags
}

function cookUnquoted(text: string): Draft<Word> {
	const word = emptyWord()
	Object.assign(word, scanWordFlags(text))
	for (let i = 0; i < text.length; i++) {
		const char = text[i]
		if (char === "\\" && i + 1 < text.length) {
			const escaped = text[++i]
			if (escaped !== "\n") word.text += escaped
			continue
		}
		word.text += char
	}
	return word
}

function cookStringContent(text: string): string {
	let cooked = ""
	for (let i = 0; i < text.length; i++) {
		const char = text[i]
		if (char !== "\\" || i + 1 >= text.length) {
			cooked += char
			continue
		}
		const next = text[++i]
		if (next === "\n") continue
		if (next === "$" || next === "`" || next === '"' || next === "\\") cooked += next
		else cooked += `\\${next}`
	}
	return cooked
}

const ANSI_SIMPLE_ESCAPES: Record<string, string> = {
	a: "\u0007",
	b: "\b",
	e: "\u001b",
	E: "\u001b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
}

// Digit count limits match bash: \nnn, \xHH, \uHHHH, \UHHHHHHHH.
const ANSI_NUMERIC_ESCAPES: Record<string, { digits: RegExp; radix: number; versioned: boolean }> = {
	x: { digits: /^[0-9A-Fa-f]{1,2}/, radix: 16, versioned: false },
	u: { digits: /^[0-9A-Fa-f]{1,4}/, radix: 16, versioned: true },
	U: { digits: /^[0-9A-Fa-f]{1,8}/, radix: 16, versioned: true },
}

function isControl(char: string): boolean {
	return char < " " || char === "\u007f"
}

/**
 * Decode the content of a `$'...'` string the way bash 4.2+ does. `unknown`
 * is set when the result depends on the bash version or locale: bash 3.2 keeps
 * `\u` literally, and bytes above 0x7f depend on the locale. Control
 * characters are unknown too, except an escaped newline or tab. The text is
 * still the best guess, so deny rules and hard blocks can match it.
 */
export function decodeAnsiC(content: string): { text: string; unknown: boolean } {
	let text = ""
	let unknown = false
	// Bash ends the string at the first NUL byte.
	const append = (code: number, versioned: boolean): boolean => {
		if (code === 0) return false
		const char = String.fromCodePoint(Math.min(code, 0x10ffff))
		if (code > 0x7f || versioned || isControl(char)) unknown = true
		text += char
		return true
	}

	for (let i = 0; i < content.length; i++) {
		const char = content[i]
		if (char !== "\\" || i + 1 >= content.length) {
			if (isControl(char)) unknown = true
			text += char
			continue
		}
		const next = content[++i]
		const simple = ANSI_SIMPLE_ESCAPES[next]
		if (simple !== undefined) {
			if (isControl(simple) && simple !== "\n" && simple !== "\t") unknown = true
			text += simple
			continue
		}
		const octal = /^[0-7]{1,3}/.exec(content.slice(i))
		if (octal) {
			i += octal[0].length - 1
			if (!append(Number.parseInt(octal[0], 8) & 0xff, false)) break
			continue
		}
		const numeric = ANSI_NUMERIC_ESCAPES[next]
		const digits = numeric?.digits.exec(content.slice(i + 1))
		if (numeric && digits) {
			i += digits[0].length
			if (!append(Number.parseInt(digits[0], numeric.radix), numeric.versioned)) break
			continue
		}
		if (next === "c" && i + 1 < content.length) {
			const control = content[++i]
			if (control > "\u007f") unknown = true
			if (!append(control === "?" ? 0x7f : control.toUpperCase().charCodeAt(0) & 0x1f, false)) break
			continue
		}
		// Bash keeps an unknown escape, and a numeric escape without digits, as typed.
		text += `\\${next}`
	}
	return { text, unknown }
}

function cookAnsi(text: string): Draft<Word> {
	const word = emptyWord()
	word.quoted = true
	Object.assign(word, decodeAnsiC(text.startsWith("$'") ? text.slice(2, -1) : text.slice(1, -1)))
	return word
}

function cookNestedBody(node: Node, convertBody: ConvertBody, text: NodeText): Draft<ParsedBash> {
	const raw = text(node)
	if (raw.startsWith("`") && raw.slice(1, -1).includes("`")) throw new UnsupportedWord()
	const body = convertBody(node)
	if (!body) throw new UnsupportedWord()
	return body
}

class UnsupportedWord extends Error {}

const PARAMETER_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/
// These operators select or transform text. All other forms fail closed.
const REVIEWED_PARAMETER_OPERATOR_PREFIX = /^(?::?[-+?]|##?|%%?|\/(?:\/|#|%)?|\^\^?|,,?)/

function isReviewedExpansion(raw: string): boolean {
	if (!raw.startsWith("${") || !raw.endsWith("}")) return true
	const body = raw.slice(2, -1)
	const lengthPrefix = body.startsWith("#") && body !== "#"
	const parameter = lengthPrefix ? body.slice(1) : body
	const match = PARAMETER_PREFIX.exec(parameter)
	if (!match) return false
	const operator = parameter.slice(match[0].length)
	if (lengthPrefix && operator !== "") return false
	return operator === "" || REVIEWED_PARAMETER_OPERATOR_PREFIX.test(operator)
}

// tree-sitter-bash keeps these as plain text in some contexts, but bash still
// runs them. Escaped forms are refused too, because failing closed is cheap.
// `$[...]` is legacy arithmetic, and a subscript inside it can run `$(...)`.
const UNPARSED_SUBSTITUTION = /`|[$<>]\(|\$\[/

function hasUnparsedSubstitution(raw: string): boolean {
	return UNPARSED_SUBSTITUTION.test(raw)
}

function collectExpansionParts(node: Node, into: Draft<Word>, convertBody: ConvertBody, text: NodeText): void {
	for (const child of node.namedChildren) {
		// The operator word of `${X:-...}` is a plain `word` leaf even when it
		// holds a backtick or process substitution that bash runs.
		if (
			child.namedChildCount === 0 &&
			child.type !== "command_substitution" &&
			child.type !== "process_substitution" &&
			hasUnparsedSubstitution(text(child))
		) {
			throw new UnsupportedWord()
		}
		if ((child.type === "expansion" || child.type === "simple_expansion") && !isReviewedExpansion(text(child))) {
			throw new UnsupportedWord()
		}
		if (child.type === "command_substitution") {
			into.unknown = true
			into.nested.push(cookNestedBody(child, convertBody, text))
			continue
		}
		if (child.type === "process_substitution") {
			if (!text(child).startsWith("<")) throw new UnsupportedWord()
			into.nested.push(cookNestedBody(child, convertBody, text))
			continue
		}
		if (child.type === "arithmetic_expansion") throw new UnsupportedWord()
		collectExpansionParts(child, into, convertBody, text)
	}
}

function cook(node: Node, convertBody: ConvertBody, text: NodeText): Draft<Word> {
	const raw = text(node)
	switch (node.type) {
		case "word":
		case "number":
			return cookUnquoted(raw)
		case "raw_string": {
			const word = emptyWord()
			word.text = raw.slice(1, -1)
			word.quoted = true
			return word
		}
		case "ansi_c_string":
			return cookAnsi(raw)
		case "$":
			return cookUnquoted(raw)
		case "string":
		case "translated_string":
		case "concatenation": {
			const word = emptyWord()
			word.quoted = node.type !== "concatenation"
			Object.assign(word, scanWordFlags(raw))
			if (node.type === "string" && node.namedChildCount === 0) {
				word.text = cookStringContent(raw.slice(1, -1))
				return word
			}
			let contentCursor = node.type === "concatenation" ? 0 : 1
			for (const child of node.namedChildren) {
				if (node.type === "string" || node.type === "concatenation") {
					const childStart = child.startIndex - node.startIndex
					const gap = raw.slice(contentCursor, childStart)
					if (node.type === "string") word.text += cookStringContent(gap)
					else {
						// An anonymous `$` before a double-quoted part is bash's locale prefix.
						const cookedGap = child.type === "string" && gap.endsWith("$") ? gap.slice(0, -1) : gap
						merge(word, cookUnquoted(cookedGap))
					}
					contentCursor = child.endIndex - node.startIndex
				}
				const part = cook(child, convertBody, text)
				merge(word, part)
			}
			if (node.type === "string") word.text += cookStringContent(raw.slice(contentCursor, -1))
			else if (node.type === "concatenation") merge(word, cookUnquoted(raw.slice(contentCursor)))
			return word
		}
		case "string_content": {
			const word = emptyWord()
			word.text = cookStringContent(raw)
			return word
		}
		case "brace_expression": {
			const word = emptyWord()
			word.text = raw
			word.brace = true
			return word
		}
		case "simple_expansion":
		case "expansion": {
			if (!isReviewedExpansion(raw)) throw new UnsupportedWord()
			const word = emptyWord()
			word.text = raw
			// tree-sitter-bash represents `$` before whitespace in a string as
			// an expansion, but bash passes it through literally.
			word.unknown = node.type !== "simple_expansion" || !/^\$\s/.test(raw)
			collectExpansionParts(node, word, convertBody, text)
			return word
		}
		case "command_substitution": {
			const word = emptyWord()
			word.text = raw
			word.unknown = true
			word.nested.push(cookNestedBody(node, convertBody, text))
			return word
		}
		case "process_substitution": {
			if (!raw.startsWith("<")) throw new UnsupportedWord()
			const word = emptyWord()
			word.text = "/dev/fd/63"
			word.procSubst = true
			word.nested.push(cookNestedBody(node, convertBody, text))
			return word
		}
		case "heredoc_body": {
			const word = emptyWord()
			word.quoted = true
			// Raw text keeps parts that the grammar leaves between child nodes,
			// such as backticks, so deny rules still see them.
			word.text = raw
			const start = node.parent?.children.find((child) => child.type === "heredoc_start")
			// Bash removes the `$` quote prefix from the delimiter, but the grammar
			// keeps it. The body would then end later than in bash.
			if (start !== undefined && /\$["']/.test(text(start))) throw new UnsupportedWord()
			const literalBody = start !== undefined && /['"\\]/.test(text(start))
			if (literalBody) return word
			// The grammar does not parse backticks in a heredoc body, but bash runs
			// them. Bash also joins a backslash-newline, which can form the delimiter.
			if (raw.includes("`") || raw.includes("\\\n")) throw new UnsupportedWord()
			for (const child of node.namedChildren) {
				if (child.type === "heredoc_content") continue
				const part = cook(child, convertBody, text)
				merge(word, { ...part, text: "" })
			}
			return word
		}
		case "arithmetic_expansion":
			throw new UnsupportedWord()
		default:
			throw new UnsupportedWord()
	}
}

/** Cook one AST word. Null means that the whole parse must fail closed. */
export function cookWord(node: Node, convertBody: ConvertBody, source?: string): Draft<Word> | null {
	const text = (current: Node): string => source?.slice(current.startIndex, current.endIndex) ?? current.text
	try {
		const word = cook(node, convertBody, text)
		word.start = node.startIndex
		return word
	} catch (error) {
		if (error instanceof UnsupportedWord) return null
		throw error
	}
}
