import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { installCrashHooks, startupFailureClass } from "./crash-hooks.js"
import {
	initReporting,
	markSessionRun,
	recordRunAtExitForTests,
	reportProblem,
	resetReportingForTests,
} from "./report.js"

vi.mock("./report.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./report.js")>()
	return { ...actual, reportProblem: vi.fn() }
})

const reportProblemMock = vi.mocked(reportProblem)
const directories: string[] = []
type Listener = (error: unknown) => void

class FakeProcess {
	listeners = new Map<string, Listener[]>()

	on(event: string, listener: Listener): this {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
		return this
	}

	removeListener(event: string, listener: Listener): this {
		this.listeners.set(
			event,
			(this.listeners.get(event) ?? []).filter((candidate) => candidate !== listener),
		)
		return this
	}

	listenerCount(event: string): number {
		return this.listeners.get(event)?.length ?? 0
	}

	emit(event: string, error: unknown): void {
		for (const listener of [...(this.listeners.get(event) ?? [])]) listener(error)
	}
}

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	resetReportingForTests()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("startup failure classification", () => {
	it.each([
		"ECONNREFUSED",
		"ECONNRESET",
		"ENOTFOUND",
		"ETIMEDOUT",
		"EAI_AGAIN",
		"ENETUNREACH",
		"EHOSTUNREACH",
		"UND_ERR_CONNECT_TIMEOUT",
		"CERT_EXPIRED",
		"ERR_TLS_CERT_ALTNAME_INVALID",
	])("treats %s as an expected startup failure", (code) => {
		expect(startupFailureClass(Object.assign(new Error("network"), { code }))).toBe("handled")
	})

	it.each([
		"ECONNREFUSED",
		"ENOTFOUND",
		"ERR_INVALID_URL",
	])("treats a TypeError with %s as an expected startup failure", (code) => {
		expect(startupFailureClass(Object.assign(new TypeError("network"), { code }))).toBe("handled")
	})

	it("treats an expected network failure in a TypeError's cause chain as handled", () => {
		const failure = Object.assign(new TypeError("network"), { code: "ECONNREFUSED" })
		expect(startupFailureClass(new Error("wrapped", { cause: failure }))).toBe("handled")
	})

	it("treats an abort in a TypeError's cause chain as handled", () => {
		const failure = Object.assign(new Error("stopped"), { name: "AbortError" })
		expect(startupFailureClass(new TypeError("interrupted", { cause: failure }))).toBe("handled")
	})

	it("still treats programming errors without operational codes as issues", () => {
		expect(startupFailureClass(new TypeError("x is not a function"))).toBe("issue")
		expect(startupFailureClass(new Error("wrapped", { cause: new ReferenceError("missing") }))).toBe("issue")
	})

	it.each(["TimeoutError", "AbortError"])("treats %s as an expected startup failure", (name) => {
		expect(startupFailureClass(Object.assign(new Error("stopped"), { name }))).toBe("handled")
	})

	it.each([
		"TypeError",
		"ReferenceError",
		"RangeError",
		"AssertionError",
	])("treats programming error %s as an issue", (name) => {
		expect(startupFailureClass(Object.assign(new Error("bug"), { name }))).toBe("issue")
	})

	it("finds a programming error in the cause chain", () => {
		const failure = new TypeError("bug")
		const wrapped = new Error("wrapper", { cause: failure })
		expect(startupFailureClass(wrapped)).toBe("issue")
	})

	it("checks five errors in the cause chain", () => {
		const failure = Object.assign(new Error("network"), { code: "ECONNREFUSED" })
		let wrapped: Error = failure
		for (let depth = 0; depth < 4; depth++) wrapped = new Error("wrapper", { cause: wrapped })
		expect(startupFailureClass(wrapped)).toBe("handled")
		expect(startupFailureClass(new Error("outside the chain", { cause: wrapped }))).toBe("handled")
	})

	it("treats non-programming and hostile failures as handled", () => {
		expect(startupFailureClass(new Error("user input"))).toBe("handled")
		expect(
			startupFailureClass(
				new Proxy(
					{},
					{
						get() {
							throw new Error("hostile")
						},
					},
				),
			),
		).toBe("handled")
	})
})

describe("interactive crash reporting", () => {
	it("reports before recording a TUI crash and preserves its result", () => {
		const calls: string[] = []
		class FakeInteractiveMode {
			session = { sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
			recordCrash(kind: string, error: unknown): string {
				expect(reportProblemMock).toHaveBeenCalledWith(
					{ site: "crash", reason: "uncaught_exception", class: "issue", sessionId: this.session.sessionId, error },
					{ persist: true },
				)
				calls.push(`${kind}:${String(error)}`)
				return "recorded"
			}
		}
		const crashProcess = new FakeProcess()
		installCrashHooks({ interactiveMode: FakeInteractiveMode, process: crashProcess, reject: () => {} })
		const error = new Error("failure")

		expect(new FakeInteractiveMode().recordCrash("uncaught_exception", error)).toBe("recorded")
		expect(calls).toEqual(["uncaught_exception:Error: failure"])
	})

	it("maps fatal_error to session_start_failed", () => {
		class FakeInteractiveMode {
			session = { sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
			recordCrash(_kind: string, _error: unknown): boolean {
				return false
			}
		}
		installCrashHooks({ interactiveMode: FakeInteractiveMode, process: new FakeProcess(), reject: () => {} })
		const error = new Error("startup")

		new FakeInteractiveMode().recordCrash("fatal_error", error)

		expect(reportProblemMock).toHaveBeenCalledWith(
			expect.objectContaining({ site: "crash", reason: "session_start_failed", error }),
			{ persist: true },
		)
	})

	it("wraps only once and leaves a missing upstream method alone", () => {
		class FakeInteractiveMode {
			recordCrash(): boolean {
				return true
			}
		}
		const options = { interactiveMode: FakeInteractiveMode, process: new FakeProcess(), reject: () => {} }
		installCrashHooks(options)
		const wrapped = FakeInteractiveMode.prototype.recordCrash
		installCrashHooks(options)
		expect(FakeInteractiveMode.prototype.recordCrash).toBe(wrapped)

		expect(() =>
			installCrashHooks({ interactiveMode: class {}, process: new FakeProcess(), reject: () => {} }),
		).not.toThrow()
	})

	it("still records a crash when session metadata is unavailable", () => {
		class FakeInteractiveMode {
			get session(): { sessionId?: string } {
				throw new Error("gone")
			}
			recordCrash(_kind: string, _error: unknown): boolean {
				return true
			}
		}
		installCrashHooks({ interactiveMode: FakeInteractiveMode, process: new FakeProcess(), reject: () => {} })
		const error = new Error("failure")

		expect(new FakeInteractiveMode().recordCrash("uncaught_exception", error)).toBe(true)
		expect(reportProblemMock).toHaveBeenCalledWith(
			{ site: "crash", reason: "uncaught_exception", class: "issue", error },
			{ persist: true },
		)
	})
})

describe("process crash reporting", () => {
	it("reports non-TUI uncaught exceptions from the monitor", () => {
		const crashProcess = new FakeProcess()
		installCrashHooks({ process: crashProcess, reject: () => {} })
		const error = new Error("failure")

		crashProcess.emit("uncaughtExceptionMonitor", error)

		expect(reportProblemMock).toHaveBeenCalledWith(
			{ site: "crash", reason: "uncaught_exception", class: "issue", error },
			{ persist: true },
		)
	})

	it("marks a reported crash as crashed through the process-exit seam", () => {
		const directory = mkdtempSync(join(tmpdir(), "reporting-crash-hooks-"))
		directories.push(directory)
		const runCountsDir = join(directory, "report-runs")
		initReporting({
			gate: {
				state: () => "allowed",
				userReportState: () => "allowed",
				revision: () => 1,
				account: () => "AccountA",
				policyKnown: () => true,
				onChange: () => () => {},
				dispose: () => {},
			},
			facts: () => ({ version: "1.2.3", channel: "release", os: "darwin", arch: "arm64", runMode: "acp" }),
			pendingDir: join(directory, "pending-reports"),
			runCountsDir,
			release: "1.2.3",
			channel: "release",
			loadDestination: async () => ({ send() {}, sendFeedback: async () => "sent" as const, flush: async () => true }),
		})
		const crashProcess = new FakeProcess()
		installCrashHooks({ process: crashProcess, reject: () => {} })

		markSessionRun()
		crashProcess.emit("uncaughtExceptionMonitor", new Error("failure"))
		recordRunAtExitForTests()

		const files = readdirSync(runCountsDir)
		expect(files).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(runCountsDir, files[0]), "utf8"))).toMatchObject({ outcome: "crashed" })
	})

	it("leaves exceptions to an existing uncaughtException listener", () => {
		const crashProcess = new FakeProcess()
		crashProcess.on("uncaughtException", () => {})
		installCrashHooks({ process: crashProcess, reject: () => {} })

		crashProcess.emit("uncaughtExceptionMonitor", new Error("failure"))

		expect(reportProblemMock).not.toHaveBeenCalled()
	})

	it("removes its listener and rejects again outside the TUI", () => {
		const crashProcess = new FakeProcess()
		const reject = vi.fn()
		installCrashHooks({ process: crashProcess, reject })
		const error = new Error("rejection")

		crashProcess.emit("unhandledRejection", error)

		expect(reportProblemMock).toHaveBeenCalledWith(
			{ site: "crash", reason: "unhandled_rejection", class: "issue", error },
			{ persist: true },
		)
		expect(crashProcess.listenerCount("unhandledRejection")).toBe(0)
		expect(reject).toHaveBeenCalledWith(error)
	})

	it.each(["EPIPE", "ECONNRESET"])("does not report a swallowed %s rejection as a crash", (code) => {
		const crashProcess = new FakeProcess()
		crashProcess.on("uncaughtException", () => {})
		const reject = vi.fn()
		installCrashHooks({ process: crashProcess, reject })
		const error = Object.assign(new Error("reader closed"), { code })

		expect(() => crashProcess.emit("unhandledRejection", error)).toThrow(error)

		expect(reportProblemMock).not.toHaveBeenCalled()
		expect(reject).not.toHaveBeenCalled()
		expect(crashProcess.listenerCount("unhandledRejection")).toBe(1)
	})

	it.each(["EPIPE", "ECONNRESET"])("reports a %s rejection when nothing can keep the process alive", (code) => {
		const crashProcess = new FakeProcess()
		const reject = vi.fn()
		installCrashHooks({ process: crashProcess, reject })
		const error = Object.assign(new Error("reader closed"), { code })

		crashProcess.emit("unhandledRejection", error)

		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith(
			{ site: "crash", reason: "unhandled_rejection", class: "issue", error },
			{ persist: true },
		)
		expect(reject).toHaveBeenCalledExactlyOnceWith(error)
		expect(crashProcess.listenerCount("unhandledRejection")).toBe(0)
	})

	it("reports a rejection only once when rejecting again reaches the monitor", () => {
		const crashProcess = new FakeProcess()
		const reject = vi.fn((reason: unknown) => crashProcess.emit("uncaughtExceptionMonitor", reason))
		installCrashHooks({ process: crashProcess, reject })
		const reason = "rejection"

		crashProcess.emit("unhandledRejection", reason)

		expect(reportProblemMock).toHaveBeenCalledExactlyOnceWith(
			{ site: "crash", reason: "unhandled_rejection", class: "issue", error: reason },
			{ persist: true },
		)

		const laterError = new Error("later failure")
		crashProcess.emit("uncaughtExceptionMonitor", laterError)

		expect(reportProblemMock).toHaveBeenCalledTimes(2)
		expect(reportProblemMock).toHaveBeenLastCalledWith(
			{ site: "crash", reason: "uncaught_exception", class: "issue", error: laterError },
			{ persist: true },
		)
	})

	it("rethrows into an existing uncaughtException listener", () => {
		const crashProcess = new FakeProcess()
		crashProcess.on("uncaughtException", () => {})
		const reject = vi.fn()
		installCrashHooks({ process: crashProcess, reject })
		const error = new Error("rejection")

		expect(() => crashProcess.emit("unhandledRejection", error)).toThrow(error)

		expect(reportProblemMock).toHaveBeenCalledTimes(1)
		expect(reject).not.toHaveBeenCalled()
	})

	it("does not report when another unhandledRejection listener owns the outcome", () => {
		const crashProcess = new FakeProcess()
		crashProcess.on("unhandledRejection", () => {})
		crashProcess.on("uncaughtException", () => {})
		const reject = vi.fn()
		installCrashHooks({ process: crashProcess, reject })

		expect(() => crashProcess.emit("unhandledRejection", "not an error")).not.toThrow()

		expect(reportProblemMock).not.toHaveBeenCalled()
		expect(crashProcess.listenerCount("unhandledRejection")).toBe(2)
		expect(reject).not.toHaveBeenCalled()
	})

	it("does not report a rethrown rejection again as an uncaught exception", () => {
		class FakeInteractiveMode {
			session = { sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
			recordCrash(_kind: string, _error: unknown): boolean {
				return true
			}
		}
		const crashProcess = new FakeProcess()
		crashProcess.on("uncaughtException", () => {})
		installCrashHooks({ interactiveMode: FakeInteractiveMode, process: crashProcess, reject: () => {} })
		const error = new Error("rejection")

		expect(() => crashProcess.emit("unhandledRejection", error)).toThrow(error)
		new FakeInteractiveMode().recordCrash("uncaught_exception", error)

		expect(reportProblemMock).toHaveBeenCalledTimes(1)
		expect(reportProblemMock).toHaveBeenCalledWith(expect.objectContaining({ reason: "unhandled_rejection", error }), {
			persist: true,
		})
	})

	it("installs process listeners once", () => {
		const crashProcess = new FakeProcess()
		const options = { process: crashProcess, reject: () => {} }

		installCrashHooks(options)
		installCrashHooks(options)

		expect(crashProcess.listenerCount("uncaughtExceptionMonitor")).toBe(1)
		expect(crashProcess.listenerCount("unhandledRejection")).toBe(1)
	})
})
