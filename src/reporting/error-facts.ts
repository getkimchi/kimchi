import { scrubText, toBasename } from "./scrub.js"

export interface ReportFrame {
	function?: string
	filename: string
	lineno: number
	colno: number
}

export interface ErrorFacts {
	type: string
	code?: string
	message?: string
	frames?: ReportFrame[]
}

/** Classes thrown by our own code whose message is fixed text, or built only from values we chose. */
export const OWN_FIXED_MESSAGE_ERRORS: ReadonlySet<string> = new Set()

const ERROR_TYPE = /^[A-Za-z_$][\w$]{0,63}$/
const STACK_ERROR_TYPE = /^([A-Za-z_$][\w$]{0,63}): /
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,39}$/
const FRAME_FUNCTION = /^[\w$.<>[\] #]{1,100}$/
const MESSAGE_PREFIX = /^[A-Za-z][A-Za-z0-9_]{1,39}: /
const ERROR_CODE_PREFIX = /^E[A-Z0-9]{2,}$/
const CONSTANT_PREFIX = /^[A-Z0-9]+(?:_[A-Z0-9]+)+$/
const PATH_TOKEN = /\S*[\\/]\S*/g
const HOSTNAME = /\b(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*\b/gi

function cleanType(error: Error): string {
	const name = error.name || error.constructor?.name
	return typeof name === "string" && ERROR_TYPE.test(name) ? name : "Error"
}

function cleanCode(code: unknown): string | undefined {
	if (typeof code === "string") return ERROR_CODE.test(code) ? code : undefined
	if (typeof code === "number" && Number.isFinite(code) && Number.isInteger(code)) return String(code)
	return undefined
}

function isQuote(value: string, index: number): boolean {
	const character = value[index]
	if (character === '"' || character === "`" || character === "“" || character === "”") return true
	if (character !== "'" && character !== "‘" && character !== "’") return false
	return !(/[A-Za-z]/.test(value[index - 1] ?? "") && /[A-Za-z]/.test(value[index + 1] ?? ""))
}

/** Quoted spans often contain user files or prompts, including nested quotes. */
function removeQuotedText(value: string): string {
	const quotes: number[] = []
	for (let index = 0; index < value.length; index++) {
		if (isQuote(value, index)) quotes.push(index)
	}
	if (quotes.length === 0) return value
	const first = quotes[0]
	const last = quotes.length === 1 ? value.length - 1 : quotes[quotes.length - 1]
	return `${value.slice(0, first)}<text>${value.slice(last + 1)}`
}

/** Apply the content rules shared by live errors and records loaded from disk. */
export function scrubErrorMessage(value: string): string {
	return scrubText(value).replace(PATH_TOKEN, "<path>").replace(HOSTNAME, "<host>")
}

function cleanMessage(message: string, own: boolean): string {
	const firstLine = message.split(/\r?\n/, 1)[0]
	if (own) return scrubText(firstLine).slice(0, 200)

	let value = removeQuotedText(firstLine.trim().slice(0, 1000))
	value = scrubErrorMessage(value)

	let prefix = ""
	let rest = value
	const match = MESSAGE_PREFIX.exec(value)
	const word = match?.[0].slice(0, -2)
	if (
		match &&
		word &&
		(/(?:Error|Exception)$/.test(word) || ERROR_CODE_PREFIX.test(word) || CONSTANT_PREFIX.test(word))
	) {
		prefix = match[0]
		rest = value.slice(prefix.length)
	}
	const cut = rest.search(/:| \(/)
	if (cut >= 0) rest = rest.slice(0, cut)
	return `${prefix}${rest.trimEnd()}`.replace(/\d+/g, "<n>").slice(0, 200)
}

function parseFrames(stack: string): ReportFrame[] {
	const frames: ReportFrame[] = []
	for (const line of stack.slice(0, 64_000).split(/\r?\n/)) {
		if (frames.length >= 50) break
		if (line.length > 1000) continue
		const withFunction = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/.exec(line)
		const withoutFunction = /^\s*at\s+(.+):(\d+):(\d+)\s*$/.exec(line)
		const filename = withFunction?.[2] ?? withoutFunction?.[1]
		const lineText = withFunction?.[3] ?? withoutFunction?.[2]
		const columnText = withFunction?.[4] ?? withoutFunction?.[3]
		if (!filename || !lineText || !columnText) continue
		const lineno = Number(lineText)
		const colno = Number(columnText)
		if (!Number.isFinite(lineno) || !Number.isFinite(colno)) continue
		const functionName = withFunction?.[1]?.trim()
		frames.push({
			...(functionName && FRAME_FUNCTION.test(functionName) ? { function: functionName } : {}),
			filename: toBasename(filename.replace(/[?#].*$/, "")),
			lineno,
			colno,
		})
	}
	return frames
}

function describeErrorParts(type: string, message: unknown, stack: unknown, own: boolean, code?: string): ErrorFacts {
	const facts: ErrorFacts = {
		type,
		...(code !== undefined ? { code } : {}),
	}
	if (typeof message === "string") facts.message = cleanMessage(message, own)
	if (typeof stack === "string") {
		const frames = parseFrames(stack)
		if (frames.length > 0) facts.frames = frames
	}
	return facts
}

export function describeErrorText(message: unknown, stack: unknown): ErrorFacts {
	try {
		const firstLine = typeof stack === "string" ? stack.split(/\r?\n/, 1)[0] : ""
		const type = STACK_ERROR_TYPE.exec(firstLine)?.[1] ?? "Error"
		return describeErrorParts(type, message, stack, false)
	} catch {
		return { type: "Error" }
	}
}

export function describeError(error: unknown, ownErrors: ReadonlySet<string> = OWN_FIXED_MESSAGE_ERRORS): ErrorFacts {
	try {
		if (!(error instanceof Error)) return { type: "NonError" }
		const type = cleanType(error)
		const code = cleanCode((error as Error & { code?: unknown }).code)
		return describeErrorParts(type, error.message, error.stack, ownErrors.has(type), code)
	} catch {
		return { type: "Error" }
	}
}
