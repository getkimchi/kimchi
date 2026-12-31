import { isBrokenPipeError } from "../broken-pipe.js"
import { markRunCrashed, reportProblem } from "./report.js"
import type { ReportClass } from "./sites.js"

const PROGRAMMING_ERROR_TYPES = new Set(["TypeError", "ReferenceError", "RangeError", "AssertionError"])

const EXPECTED_STARTUP_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"ERR_INVALID_URL",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
])

/** Only programmer errors are product issues; user and operational failures are handled. */
export function startupFailureClass(error: unknown): ReportClass {
	let current = error
	for (let depth = 0; depth < 5; depth++) {
		if ((typeof current !== "object" && typeof current !== "function") || current === null) break
		try {
			const code = (current as { code?: unknown }).code
			const name = (current as { name?: unknown }).name
			if (
				(typeof code === "string" &&
					(EXPECTED_STARTUP_CODES.has(code) || code.startsWith("CERT_") || code.startsWith("ERR_TLS_"))) ||
				name === "TimeoutError" ||
				name === "AbortError"
			) {
				return "handled"
			}
			current = (current as { cause?: unknown }).cause
		} catch {
			break
		}
	}

	current = error
	for (let depth = 0; depth < 5; depth++) {
		if ((typeof current !== "object" && typeof current !== "function") || current === null) break
		try {
			const name = (current as { name?: unknown }).name
			if (typeof name === "string" && PROGRAMMING_ERROR_TYPES.has(name)) return "issue"
			current = (current as { cause?: unknown }).cause
		} catch {
			break
		}
	}
	return "handled"
}

type CrashKind = "uncaught_exception" | "fatal_error"
type CrashReason = "uncaught_exception" | "unhandled_rejection" | "session_start_failed"

interface CrashSession {
	session?: { sessionId?: unknown }
}

type RecordCrash = (this: CrashSession, kind: CrashKind, error: unknown) => unknown

export interface CrashInteractiveModeClass {
	prototype: {
		recordCrash?: RecordCrash
		_kimchiCrashReportingPatch?: boolean
	}
}

export interface CrashProcess {
	on(event: "uncaughtExceptionMonitor" | "unhandledRejection", listener: (error: unknown) => void): unknown
	removeListener(event: "unhandledRejection", listener: (error: unknown) => void): unknown
	listenerCount(event: "uncaughtException" | "unhandledRejection"): number
}

const installedProcesses = new WeakSet<CrashProcess>()
let rethrownRejection: { reason: unknown } | undefined

function reportCrash(reason: CrashReason, error: unknown, sessionId?: string): void {
	try {
		markRunCrashed()
		reportProblem(
			{ site: "crash", reason, class: "issue", error, ...(sessionId ? { sessionId } : {}) },
			{ persist: true },
		)
	} catch {
		// Crash reporting must never choose the process's outcome.
	}
}

function wrapInteractiveMode(interactiveMode: CrashInteractiveModeClass | undefined): void {
	if (!interactiveMode) return
	const proto = interactiveMode.prototype
	if (proto._kimchiCrashReportingPatch) return
	const original = proto.recordCrash
	if (!original) return

	proto.recordCrash = function (this: CrashSession, kind: CrashKind, error: unknown): unknown {
		const isRethrownRejection = rethrownRejection !== undefined && Object.is(rethrownRejection.reason, error)
		if (isRethrownRejection) rethrownRejection = undefined
		if (!isRethrownRejection) {
			let sessionId: string | undefined
			try {
				const candidate = this.session?.sessionId
				if (typeof candidate === "string") sessionId = candidate
			} catch {
				// A dying session need not still expose its metadata.
			}
			reportCrash(kind === "fatal_error" ? "session_start_failed" : "uncaught_exception", error, sessionId)
		}
		return original.call(this, kind, error)
	}
	proto._kimchiCrashReportingPatch = true
}

function installProcessHooks(crashProcess: CrashProcess, reject: (reason: unknown) => void): void {
	if (installedProcesses.has(crashProcess)) return
	installedProcesses.add(crashProcess)

	crashProcess.on("uncaughtExceptionMonitor", (error) => {
		try {
			if (crashProcess.listenerCount("uncaughtException") === 0) {
				const isRethrownRejection = rethrownRejection !== undefined && Object.is(rethrownRejection.reason, error)
				if (isRethrownRejection) rethrownRejection = undefined
				else reportCrash("uncaught_exception", error)
			}
		} catch {
			// The runtime still owns the uncaught exception and its exit.
		}
	})

	const onUnhandledRejection = (error: unknown): void => {
		try {
			const ownedByAnotherListener = crashProcess.listenerCount("unhandledRejection") > 1
			// A broken pipe is only survivable where an uncaughtException listener (the terminal UI's guard) takes it.
			const survives = isBrokenPipeError(error) && crashProcess.listenerCount("uncaughtException") > 0
			if (!survives && !ownedByAnotherListener) reportCrash("unhandled_rejection", error)
			if (ownedByAnotherListener) return
			if (crashProcess.listenerCount("uncaughtException") > 0) {
				rethrownRejection = { reason: error }
				throw error
			}
			crashProcess.removeListener("unhandledRejection", onUnhandledRejection)
			rethrownRejection = { reason: error }
			reject(error)
		} catch (thrown) {
			// Only the deliberate rethrow above may reach the runtime.
			if (Object.is(thrown, error) && rethrownRejection !== undefined && Object.is(rethrownRejection.reason, error)) {
				throw thrown
			}
		}
	}
	crashProcess.on("unhandledRejection", onUnhandledRejection)
}

export function installCrashHooks(options: {
	interactiveMode?: CrashInteractiveModeClass
	process?: CrashProcess
	reject?: (reason: unknown) => void
}): void {
	try {
		wrapInteractiveMode(options.interactiveMode)
		installProcessHooks(options.process ?? process, options.reject ?? ((reason) => Promise.reject(reason)))
	} catch {
		// A missing runtime surface leaves crash reporting inactive.
	}
}
