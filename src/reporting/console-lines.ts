import { format } from "node:util"
import type { ConsoleLogLevel, RememberedConsoleLine } from "./log-texts.js"

const LIMIT = 100
const TEXT_LIMIT = 4_000
const METHODS = ["log", "info", "warn", "error", "debug"] as const
const instrumented = Symbol("kimchi.console-line-capture")

type ConsoleTarget = Pick<typeof console, (typeof METHODS)[number]> & { [instrumented]?: boolean }

let enabled = false
let remembering = false
let lines: RememberedConsoleLine[] = []

function remember(level: ConsoleLogLevel, args: readonly unknown[], at = Date.now()): void {
	if (!enabled || remembering) return
	remembering = true
	try {
		lines.push({ at, level, text: format(...args).slice(0, TEXT_LIMIT) })
		if (lines.length > LIMIT) lines.splice(0, lines.length - LIMIT)
	} catch {
		// A console value with a hostile inspection hook does not affect the run.
	} finally {
		remembering = false
	}
}

/** Remember one line through the same bounded buffer used by the console wrappers. */
export function rememberConsoleLine(level: ConsoleLogLevel, args: readonly unknown[]): void {
	remember(level, args)
}

/** Emit an already remembered line without recording it again through an instrumented console. */
export function withoutConsoleLineCapture(operation: () => void): void {
	const previous = remembering
	remembering = true
	try {
		operation()
	} finally {
		remembering = previous
	}
}

/** Keep the console's original behavior while observing its five level-bearing methods. */
export function instrumentConsoleLines(target: ConsoleTarget): void {
	if (target[instrumented]) return
	for (const level of METHODS) {
		const original = target[level]
		target[level] = (...args: unknown[]) => {
			remember(level, args)
			return original.apply(target, args)
		}
	}
	Object.defineProperty(target, instrumented, { value: true })
}

/** Begin remembering lines after reporting startup established that sending is configured. */
export function startConsoleLineCapture(): void {
	lines = []
	enabled = true
	instrumentConsoleLines(globalThis.console)
}

/** Stop remembering and discard retained text when reporting is disabled. */
export function stopConsoleLineCapture(): void {
	enabled = false
	lines = []
}

export function rememberedConsoleLines(): readonly RememberedConsoleLine[] {
	return lines
}

/** Deterministic test entry to the same bounded in-memory buffer used by console wrappers. */
export function rememberConsoleLineForTests(level: ConsoleLogLevel, args: readonly unknown[], at: number): void {
	remember(level, args, at)
}
