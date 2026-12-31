declare const __KIMCHI_LOG_TEXTS__: readonly (readonly string[])[] | undefined

export type ConsoleLogLevel = "log" | "info" | "warn" | "error" | "debug"

export interface RememberedConsoleLine {
	at: number
	level: ConsoleLogLevel
	text: string
}

export interface ReportLogLine {
	at: string
	level: ConsoleLogLevel
	text: string
	count?: number
}

interface CompiledLogText {
	parts: readonly string[]
	fixedCharacters: number
	rendered: RegExp
}

const LEVELS = new Set<ConsoleLogLevel>(["log", "info", "warn", "error", "debug"])
const RETAINED_VARIABLE = String.raw`-?\d{1,9}(?:\.\d{1,3})?|true|false`
const MAX_COUNT = 100_000
const MAX_RENDERING_LENGTH = 600

function validBuiltInTexts(value: unknown): value is readonly (readonly string[])[] {
	return (
		Array.isArray(value) &&
		value.every((parts) => Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === "string"))
	)
}

const builtInTexts =
	typeof __KIMCHI_LOG_TEXTS__ !== "undefined" && validBuiltInTexts(__KIMCHI_LOG_TEXTS__) ? __KIMCHI_LOG_TEXTS__ : []

function escapeRegularExpression(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function compile(texts: readonly (readonly string[])[]): CompiledLogText[] {
	return texts.map((parts) => {
		const fixed = parts.map(escapeRegularExpression)
		return {
			parts,
			fixedCharacters: parts.reduce((total, part) => total + part.length, 0),
			rendered: new RegExp(`^${fixed.join(`((?:<…>|${RETAINED_VARIABLE}))`)}$`),
		}
	})
}

let compiled = compile(builtInTexts)

/** Tests only: replace the embedded texts, or restore them with `undefined`. */
export function setLogTextsForTests(texts: readonly (readonly string[])[] | undefined): void {
	compiled = compile(texts ?? builtInTexts)
}

function renderVariable(value: string): string {
	return new RegExp(`^(?:${RETAINED_VARIABLE})$`).test(value) ? value : "<…>"
}

function matchLine(parts: readonly string[], text: string): string[] | undefined {
	if (parts.length === 1) return text === parts[0] ? [] : undefined
	const lastPartIndex = parts.length - 1
	if (!text.startsWith(parts[0]) || !text.endsWith(parts[lastPartIndex])) return undefined
	let cursor = parts[0].length
	const end = text.length - parts[lastPartIndex].length
	if (cursor > end) return undefined
	const values: string[] = []
	for (let index = 1; index < lastPartIndex; index++) {
		const partStart = text.indexOf(parts[index], cursor)
		if (partStart === -1 || partStart + parts[index].length > end) return undefined
		values.push(text.slice(cursor, partStart))
		cursor = partStart + parts[index].length
	}
	values.push(text.slice(cursor, end))
	return values
}

function renderLine(text: string): string | undefined {
	let best: { candidate: CompiledLogText; values: string[] } | undefined
	for (const candidate of compiled) {
		const values = matchLine(candidate.parts, text)
		if (values !== undefined && (best === undefined || candidate.fixedCharacters > best.candidate.fixedCharacters)) {
			best = { candidate, values }
		}
	}
	if (best === undefined) return undefined
	let rendered = best.candidate.parts[0]
	for (const [index, value] of best.values.entries()) {
		rendered += renderVariable(value) + best.candidate.parts[index + 1]
	}
	return rendered.length <= MAX_RENDERING_LENGTH ? rendered : undefined
}

/** True only for a possible rendering of one of this binary's own log texts. */
export function isRenderedLogText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_RENDERING_LENGTH &&
		compiled.some((candidate) => candidate.rendered.test(value))
	)
}

/** Render, fold, and bound remembered lines, counting lines with no own-source text. */
export function renderConsoleLines(lines: readonly RememberedConsoleLine[]): {
	logLines: ReportLogLine[]
	unmatchedLogLines: number
} {
	const folded = new Map<string, ReportLogLine>()
	let unmatchedLogLines = 0
	for (const line of lines) {
		const text = renderLine(line.text)
		if (text === undefined) {
			unmatchedLogLines++
			continue
		}
		const at = new Date(line.at).toISOString()
		const key = `${line.level}\0${text}`
		const existing = folded.get(key)
		if (existing === undefined) {
			folded.set(key, { at, level: line.level, text })
		} else {
			existing.at = at
			existing.count = (existing.count ?? 1) + 1
		}
	}
	const logLines = [...folded.values()].sort((left, right) => Date.parse(left.at) - Date.parse(right.at)).slice(-30)
	return { logLines, unmatchedLogLines }
}

function validTime(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function validCount(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_COUNT
}

/** Rebuild stored log lines, retaining only valid renderings under the current binary's list. */
export function cleanReportLogLines(value: unknown): ReportLogLine[] | undefined {
	if (!Array.isArray(value)) return undefined
	const cleaned: ReportLogLine[] = []
	for (const line of value.slice(-30)) {
		if (typeof line !== "object" || line === null || Array.isArray(line)) continue
		const candidate = line as Record<string, unknown>
		if (!validTime(candidate.at) || typeof candidate.level !== "string") continue
		const level = candidate.level as ConsoleLogLevel
		if (!LEVELS.has(level) || !isRenderedLogText(candidate.text)) continue
		if (candidate.count !== undefined && !validCount(candidate.count)) continue
		cleaned.push({
			at: candidate.at,
			level,
			text: candidate.text,
			...(candidate.count !== undefined ? { count: candidate.count } : {}),
		})
	}
	return cleaned.length > 0 ? cleaned : undefined
}

export function cleanUnmatchedLogLineCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : undefined
}
