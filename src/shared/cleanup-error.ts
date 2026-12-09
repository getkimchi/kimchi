const MAX_CLEANUP_DEPTH = 4
const MAX_CLEANUP_ERRORS = 6
const MAX_CLEANUP_MESSAGE_LENGTH = 600
const MAX_CLEANUP_LENGTH = 8_000

function property(error: unknown, key: string): unknown {
	if ((typeof error !== "object" || error === null) && typeof error !== "function") return undefined
	try {
		return Reflect.get(error, key)
	} catch {
		return undefined
	}
}

function message(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error)
	} catch {
		return "Unprintable error"
	}
}

function bounded(value: string, limit: number): string {
	if (value.length <= limit) return value
	return `${value.slice(0, Math.max(0, limit - 13)).trimEnd()} [truncated]`
}

function errorCode(error: unknown): string | number | undefined {
	const code = property(error, "code")
	return typeof code === "string" || typeof code === "number" ? code : undefined
}

function formatCleanupError(error: unknown, depth = 0, seen = new Set<object>()): string {
	let formatted = bounded(message(error), MAX_CLEANUP_MESSAGE_LENGTH)
	const code = errorCode(error)
	const exitCode = property(error, "exitCode")
	const path = property(error, "path")
	if (code !== undefined) formatted += `\nCode: ${code}`
	if (typeof exitCode === "number" || typeof exitCode === "string") formatted += `\nexit code: ${exitCode}`
	if (typeof path === "string") formatted += `\nPath: ${path}`
	if ((typeof error !== "object" || error === null) && typeof error !== "function") return formatted
	if (seen.has(error)) return `${formatted}\n[already shown]`
	seen.add(error)

	const cause = property(error, "cause")
	const errors = property(error, "errors")
	if (depth >= MAX_CLEANUP_DEPTH) {
		if (cause !== undefined || (Array.isArray(errors) && errors.length > 0)) formatted += "\n[truncated]"
		return bounded(formatted, MAX_CLEANUP_LENGTH)
	}
	if (cause !== undefined) formatted += `\nCaused by: ${formatCleanupError(cause, depth + 1, seen)}`
	if (Array.isArray(errors)) {
		for (const nested of errors.slice(0, MAX_CLEANUP_ERRORS)) {
			formatted += `\n- ${formatCleanupError(nested, depth + 1, seen)}`
		}
		if (errors.length > MAX_CLEANUP_ERRORS) formatted += "\n[truncated]"
	}
	return bounded(formatted, MAX_CLEANUP_LENGTH)
}

class CombinedCleanupError extends AggregateError {
	readonly code: string | number | undefined

	constructor(primary: unknown, cleanup: unknown, combinedMessage: string) {
		super([primary, cleanup], combinedMessage, { cause: cleanup })
		this.code = errorCode(primary)
	}
}

export function isCombinedCleanupError(error: unknown): boolean {
	return error instanceof CombinedCleanupError
}

/** Keep the operation failure primary while retaining bounded cleanup diagnostics on every surface. */
export function withCleanupError(primary: unknown, cleanup: unknown): Error {
	const context = `Cleanup also failed: ${formatCleanupError(cleanup)}`
	return new CombinedCleanupError(primary, cleanup, `${message(primary)}\n${context}`)
}
