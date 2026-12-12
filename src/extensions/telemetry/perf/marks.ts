import { readFileSync } from "node:fs"

export interface StartMark {
	key: string
	t: number
	cpu: { user: number; system: number }
}

/** Readings taken when a submitted prompt enters pi's `input` hooks, before every other handler. */
export interface SubmitMark {
	t: number
	cpu: { user: number; system: number }
	/** End-of-input readings, taken by the perf extension's own last `input` handler when no earlier handler handled the input. */
	confirmed: { t: number; cpu: { user: number; system: number } } | undefined
}

export function sessionBytes(file: string | undefined, statSize: (path: string) => number): number | undefined {
	if (file === undefined) return 0
	try {
		return statSize(file)
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? 0 : undefined
	}
}

export function hasMessages(entries: ReadonlyArray<{ type: string }>): boolean {
	return entries.some((e) => e.type === "message")
}

export interface RunMark extends StartMark {
	sessionId: string
	parentId: string | undefined
	runIndex: number
	io: { rchar: number; wchar: number } | undefined
	/** cutime + cstime, in clock ticks. */
	childTicks: number | undefined
	/** Pre-run deltas for a consumed confirmed submit mark; undefined for runs without one. CPU values are microseconds. */
	preRun: { inputMs: number; inputCpuUs: number; prepareMs: number; prepareCpuUs: number } | undefined
}

/** Takes the text after the last `)`: index 0 is the state, cutime is 13, cstime is 14. */
export function parseProcStat(text: string): { cutime: number; cstime: number } | undefined {
	const end = text.lastIndexOf(")")
	if (end < 0) return undefined
	const fields = text
		.slice(end + 1)
		.trim()
		.split(/\s+/)
	if (fields.length < 15) return undefined
	const cutime = Number(fields[13])
	const cstime = Number(fields[14])
	if (!Number.isSafeInteger(cutime) || !Number.isSafeInteger(cstime)) return undefined
	return { cutime, cstime }
}

export function readProcSelfStat(): { cutime: number; cstime: number } | undefined {
	if (process.platform !== "linux") return undefined
	try {
		return parseProcStat(readFileSync("/proc/self/stat", "utf8"))
	} catch {
		return undefined
	}
}
