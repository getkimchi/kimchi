import { isFixedErrorMessage } from "./fixed-messages.js"
import { toBasename } from "./scrub.js"
import { isOwnSourceFile } from "./source-files.js"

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

const ERROR_TYPE = /^[A-Z][A-Za-z0-9]{0,63}$/
const ERROR_CODE = /^(?:E[A-Z0-9]{2,20}|ERR_[A-Z0-9_]{2,60})$/
const FRAME_FUNCTION = /^(?:async |new )?[A-Za-z_$][\w$.<>]{0,98}$/
const FRAME_FILENAME = /^[\w.$-]{1,80}$/
const BUNDLED_DEPENDENCY_PATH = /^(?:@[\w.-]{1,60}\/)?[\w.-]{1,60}(?:\/[\w.$-]{1,80}){1,12}$/

interface ParsedFrame {
	path: string
	function?: string
	lineno: number
	colno: number
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeFramePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/[?#].*$/, "")
}

function isBundledDependencyPath(path: string): boolean {
	return (
		!path.startsWith("/") &&
		!/^[A-Za-z]:\//.test(path) &&
		path.startsWith("node_modules/") &&
		!path.split("/").includes("..")
	)
}

export function isOwnFramePath(path: string): boolean {
	const normalized = normalizeFramePath(path)
	return (
		normalized.startsWith("/$bunfs/root/") ||
		normalized.startsWith("B:/~BUN/root/") ||
		isOwnSourceFile(normalized) ||
		isBundledDependencyPath(normalized)
	)
}

/** Whether a cleaned frame file name is Kimchi's own code (true), a bundled dependency (false), or unknown (undefined). */
export function frameInApp(filename: string): boolean | undefined {
	const candidate: unknown = filename
	if (isOwnSourceFile(candidate)) return true
	if (filename.startsWith("node_modules/")) return false
	return undefined
}

export function cleanErrorCode(code: unknown): string | undefined {
	return typeof code === "string" && ERROR_CODE.test(code) ? code : undefined
}

export function cleanErrorType(type: unknown, allowNonError = false): string | undefined {
	if (allowNonError && type === "NonError") return "NonError"
	return typeof type === "string" && ERROR_TYPE.test(type) ? type : undefined
}

/** Apply the frame allowlist shared by live errors, stored records, and Sentry events. */
export function cleanReportFrame(value: unknown): ReportFrame | undefined {
	if (!isObject(value) || typeof value.filename !== "string") return undefined
	if (typeof value.lineno !== "number" || !Number.isFinite(value.lineno) || !Number.isInteger(value.lineno))
		return undefined
	if (typeof value.colno !== "number" || !Number.isFinite(value.colno) || !Number.isInteger(value.colno))
		return undefined
	const path = normalizeFramePath(value.filename)
	const candidate: unknown = path
	let filename: string | undefined
	if (isOwnSourceFile(candidate)) {
		filename = path
	} else if (isBundledDependencyPath(path)) {
		const dependencyPath = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length)
		if (BUNDLED_DEPENDENCY_PATH.test(dependencyPath)) filename = `node_modules/${dependencyPath}`
	}
	if (filename === undefined) {
		const basename = toBasename(path)
		filename = FRAME_FILENAME.test(basename) ? basename : "kimchi"
	}
	return {
		...(typeof value.function === "string" && FRAME_FUNCTION.test(value.function) ? { function: value.function } : {}),
		filename,
		lineno: value.lineno,
		colno: value.colno,
	}
}

/** Rebuild persisted facts through the error-field allow lists. */
export function parseErrorFacts(value: unknown): ErrorFacts | undefined {
	if (!isObject(value)) return undefined
	const type = cleanErrorType(value.type, true)
	if (type === undefined) return undefined
	const code = cleanErrorCode(value.code)
	const message = isFixedErrorMessage(value.message) ? value.message : undefined
	const error: ErrorFacts = {
		type,
		...(code !== undefined ? { code } : {}),
		...(message !== undefined ? { message } : {}),
	}
	if (Array.isArray(value.frames)) {
		error.frames = value.frames
			.slice(0, 50)
			.map(cleanReportFrame)
			.filter((frame): frame is ReportFrame => frame !== undefined)
	}
	return error
}

function parseFrameLine(line: string): ParsedFrame | undefined {
	if (line.length > 1000) return undefined
	const withFunction = /^\s*at\s+(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/.exec(line)
	const withoutFunction = /^\s*at\s+(.+):(\d+):(\d+)\s*$/.exec(line)
	const path = withFunction?.[2] ?? withoutFunction?.[1]
	const lineText = withFunction?.[3] ?? withoutFunction?.[2]
	const columnText = withFunction?.[4] ?? withoutFunction?.[3]
	if (!path || !lineText || !columnText) return undefined
	const lineno = Number(lineText)
	const colno = Number(columnText)
	if (!Number.isFinite(lineno) || !Number.isFinite(colno)) return undefined
	const functionName = withFunction?.[1]?.trim()
	return {
		path,
		...(functionName !== undefined ? { function: functionName } : {}),
		lineno,
		colno,
	}
}

function stackFacts(
	stack: string,
	isOwnFrame: (path: string) => boolean,
): { firstFrameOwn: boolean; frames: ReportFrame[] } {
	if (stack.length > 64_000) return { firstFrameOwn: false, frames: [] }
	const lines = stack.split(/\r?\n/)
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
	const parsed: ParsedFrame[] = []
	for (let index = lines.length - 1; index >= 0; index--) {
		const frame = parseFrameLine(lines[index])
		if (frame === undefined) break
		parsed.unshift(frame)
	}
	const frames = parsed
		.filter((frame) => isOwnFrame(frame.path))
		.slice(0, 50)
		.map((frame) =>
			cleanReportFrame({
				function: frame.function,
				filename: frame.path,
				lineno: frame.lineno,
				colno: frame.colno,
			}),
		)
		.filter((frame): frame is ReportFrame => frame !== undefined)
	return {
		firstFrameOwn: parsed.length > 0 && isOwnFrame(parsed[0].path),
		frames,
	}
}

export function describeErrorText(
	stack: string,
	isOwnFrame: (path: string) => boolean = isOwnFramePath,
	message?: string,
): ErrorFacts {
	const fixedMessage = isFixedErrorMessage(message) ? message : undefined
	try {
		const parsed = stackFacts(stack, isOwnFrame)
		return {
			type: "Error",
			...(fixedMessage !== undefined ? { message: fixedMessage } : {}),
			...(parsed.frames.length > 0 ? { frames: parsed.frames } : {}),
		}
	} catch {
		return { type: "Error", ...(fixedMessage !== undefined ? { message: fixedMessage } : {}) }
	}
}

function fixedErrorMessage(error: Error): string | undefined {
	try {
		return isFixedErrorMessage(error.message) ? error.message : undefined
	} catch {
		return undefined
	}
}

export function describeError(error: unknown, isOwnFrame: (path: string) => boolean = isOwnFramePath): ErrorFacts {
	try {
		if (!(error instanceof Error)) return { type: "NonError" }
		const code = cleanErrorCode((error as Error & { code?: unknown }).code)
		const message = fixedErrorMessage(error)
		if (typeof error.stack !== "string")
			return {
				type: "Error",
				...(code !== undefined ? { code } : {}),
				...(message !== undefined ? { message } : {}),
			}
		const parsed = stackFacts(error.stack, isOwnFrame)
		const type = parsed.firstFrameOwn ? (cleanErrorType(error.name) ?? "Error") : "Error"
		return {
			type,
			...(code !== undefined ? { code } : {}),
			...(message !== undefined ? { message } : {}),
			...(parsed.frames.length > 0 ? { frames: parsed.frames } : {}),
		}
	} catch {
		return { type: "Error" }
	}
}
