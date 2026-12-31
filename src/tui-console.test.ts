import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { ProcessTerminal } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest"
import { rememberedConsoleLines, startConsoleLineCapture, stopConsoleLineCapture } from "./reporting/console-lines.js"
import { renderConsoleLines, setLogTextsForTests } from "./reporting/log-texts.js"
import type { ProblemRecord } from "./reporting/record.js"
import { scrubEvent, toEvent } from "./reporting/sentry.js"
import { installTuiConsoleLogging, logTuiNotice } from "./tui-console.js"

const getAgentDirProbe = vi.hoisted(() => ({
	calls: 0,
	/** When set, each call writes this diagnostic to the console (cap-bounded). */
	emits: undefined as string | undefined,
	cap: 0,
}))
const acpModeProbe = vi.hoisted(() => ({ value: false }))

vi.mock("./modes/acp/state.js", async (importOriginal) => {
	const mod = await importOriginal<typeof import("./modes/acp/state.js")>()
	return {
		...mod,
		get IS_ACP_MODE() {
			return acpModeProbe.value
		},
	}
})

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const mod = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()
	return {
		...mod,
		getAgentDir: vi.fn(() => {
			getAgentDirProbe.calls += 1
			if (getAgentDirProbe.emits && getAgentDirProbe.calls <= getAgentDirProbe.cap) {
				globalThis.console.error(getAgentDirProbe.emits)
			}
			return mod.getAgentDir()
		}),
	}
})

describe("TUI console logging", () => {
	let directory: string
	let restore: (() => void) | undefined
	let originalConsole = globalThis.console
	let start: MockInstance<ProcessTerminal["start"]>
	let stop: MockInstance<ProcessTerminal["stop"]>

	beforeEach(() => {
		originalConsole = globalThis.console
		acpModeProbe.value = false
		directory = mkdtempSync(join(tmpdir(), "kimchi-tui-console-"))
		vi.stubEnv("PI_CODING_AGENT_DIR", directory)
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", directory)
		expect(getAgentDir()).toBe(directory)
		start = vi.spyOn(ProcessTerminal.prototype, "start").mockImplementation(() => {})
		stop = vi.spyOn(ProcessTerminal.prototype, "stop").mockImplementation(() => {})
		restore = installTuiConsoleLogging()
		getAgentDirProbe.calls = 0
		getAgentDirProbe.emits = undefined
		getAgentDirProbe.cap = 0
	})

	afterEach(() => {
		stopConsoleLineCapture()
		setLogTextsForTests(undefined)
		restore?.()
		globalThis.console = originalConsole
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		rmSync(directory, { recursive: true, force: true })
	})

	it("keeps ordinary output unchanged until a terminal starts, then saves all console formats privately", () => {
		const stdout = vi.spyOn(console, "log").mockImplementation(() => {})
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
		console.log("plain CLI output")
		expect(stdout).toHaveBeenCalledWith("plain CLI output")
		expect(existsSync(join(directory, "logs"))).toBe(false)
		stdout.mockClear()

		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		console.log("log %s", "message")
		console.info("info message")
		console.warn("warning message")
		console.error(new Error("third-party failure"))
		console.debug("debug message")
		console.table([{ message: "table message" }])
		console.trace("trace message")
		expect(stdout).not.toHaveBeenCalled()
		expect(stderr).not.toHaveBeenCalled()
		const log = readFileSync(join(directory, "logs", "tui.log"), "utf8")
		for (const message of [
			"log message",
			"info message",
			"warning message",
			"third-party failure",
			"debug message",
			"table message",
			"trace message",
		]) {
			expect(log).toContain(message)
		}
		if (process.platform !== "win32") {
			expect(statSync(join(directory, "logs")).mode & 0o777).toBe(0o700)
			expect(statSync(join(directory, "logs", "tui.log")).mode & 0o777).toBe(0o600)
		}
		terminal.stop()
		console.error("visible crash after terminal cleanup")
		expect(stderr).toHaveBeenCalledWith("visible crash after terminal cleanup")
	})

	it("restores output on suspension and captures it again on resume without double installation", () => {
		installTuiConsoleLogging()
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		terminal.start(vi.fn(), vi.fn())
		console.info("before suspend")
		terminal.stop()
		expect(globalThis.console).toBe(originalConsole)
		terminal.start(vi.fn(), vi.fn())
		console.info("after resume")
		terminal.stop()
		expect(globalThis.console).toBe(originalConsole)
		const log = readFileSync(join(directory, "logs", "tui.log"), "utf8")
		expect(log.match(/before suspend/g)).toHaveLength(1)
		expect(log.match(/after resume/g)).toHaveLength(1)
	})

	it("keeps logging private until the last active terminal stops", () => {
		const first = new ProcessTerminal()
		const second = new ProcessTerminal()
		first.start(vi.fn(), vi.fn())
		second.start(vi.fn(), vi.fn())
		first.stop()
		console.warn("second terminal still owns the screen")
		expect(globalThis.console).not.toBe(originalConsole)
		second.stop()
		expect(globalThis.console).toBe(originalConsole)
		expect(readFileSync(join(directory, "logs", "tui.log"), "utf8")).toContain("second terminal still owns the screen")
	})

	it("restores normal errors when terminal start or stop throws", () => {
		const terminal = new ProcessTerminal()
		start.mockImplementationOnce(() => {
			throw new Error("start failed")
		})
		expect(() => terminal.start(vi.fn(), vi.fn())).toThrow("start failed")
		expect(globalThis.console).toBe(originalConsole)
		terminal.start(vi.fn(), vi.fn())
		stop.mockImplementationOnce(() => {
			throw new Error("stop failed")
		})
		expect(() => terminal.stop()).toThrow("stop failed")
		expect(globalThis.console).toBe(originalConsole)
	})

	it("continues quietly when storage is blocked and saves later logs after it recovers", () => {
		writeFileSync(join(directory, "logs"), "blocked")
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		expect(() => console.error("cannot save this diagnostic")).not.toThrow()
		expect(stderr).not.toHaveBeenCalled()
		rmSync(join(directory, "logs"))
		console.error("storage recovered")
		expect(readFileSync(join(directory, "logs", "tui.log"), "utf8")).toContain("storage recovered")
	})

	it("does not feed back when resolving the log location writes to the console", () => {
		// Regression: the diagnostic logger used to call getAgentDir() per line; a
		// dependency of that call writing to the console produced the next line,
		// closing the loop. Cap-bounded so the pre-fix code fails here quickly.
		getAgentDirProbe.emits = "DBG getAgentDir"
		getAgentDirProbe.cap = 10_000
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		console.log("real line")
		terminal.stop()
		expect(getAgentDirProbe.calls).toBe(1)
		const log = readFileSync(join(directory, "logs", "tui.log"), "utf8")
		expect(log).toContain("real line")
		expect(log).not.toContain("DBG getAgentDir")
	})

	it("resolves the log location once per installation", () => {
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		for (let i = 0; i < 100; i++) console.log("line", i)
		expect(getAgentDirProbe.calls).toBe(1)
		terminal.stop()
		restore?.()
		restore = installTuiConsoleLogging()
		terminal.start(vi.fn(), vi.fn())
		console.log("after reinstall")
		expect(getAgentDirProbe.calls).toBe(2)
		terminal.stop()
	})

	it("remembers both process and replaced console lines with their own levels", () => {
		vi.spyOn(console, "info").mockImplementation(() => {})
		startConsoleLineCapture()
		console.info("process value %s", "one")
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		console.error("terminal value %s", "two")
		terminal.stop()

		expect(rememberedConsoleLines()).toEqual([
			{ at: expect.any(Number), level: "info", text: "process value one" },
			{ at: expect.any(Number), level: "error", text: "terminal value two" },
		])
		expect(readFileSync(join(directory, "logs", "tui.log"), "utf8")).toContain("terminal value two")
	})

	it("remembers exactly one notice in terminal mode", () => {
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		startConsoleLineCapture()

		logTuiNotice("terminal diagnostic")

		expect(rememberedConsoleLines()).toEqual([
			{ at: expect.any(Number), level: "warn", text: "kimchi: terminal diagnostic" },
		])
	})

	it("remembers exactly one notice without terminal logging", () => {
		restore?.()
		restore = undefined
		vi.spyOn(console, "warn").mockImplementation(() => {})
		startConsoleLineCapture()

		logTuiNotice("headless diagnostic")

		expect(rememberedConsoleLines()).toEqual([
			{ at: expect.any(Number), level: "warn", text: "kimchi: headless diagnostic" },
		])
	})

	it("does not remember notices when reporting is not configured", () => {
		logTuiNotice("terminal diagnostic")
		restore?.()
		restore = undefined
		vi.spyOn(console, "warn").mockImplementation(() => {})

		logTuiNotice("headless diagnostic")

		expect(rememberedConsoleLines()).toEqual([])
	})

	it("renders a template notice without retaining its path in the final event", () => {
		restore?.()
		restore = undefined
		vi.spyOn(console, "warn").mockImplementation(() => {})
		startConsoleLineCapture()
		setLogTextsForTests([["kimchi: could not read ", ""]])
		const path = join(directory, "private-report-path", "credentials.json")

		logTuiNotice(`could not read ${path}`)

		const rendered = renderConsoleLines(rememberedConsoleLines())
		expect(rendered).toEqual({
			logLines: [{ at: expect.any(String), level: "warn", text: "kimchi: could not read <…>" }],
			unmatchedLogLines: 0,
		})
		const record: ProblemRecord = {
			v: 1,
			at: new Date(0).toISOString(),
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			values: {},
			logLines: rendered.logLines,
			unmatchedLogLines: rendered.unmatchedLogLines,
		}
		const event = scrubEvent(toEvent(record))
		expect(JSON.stringify(event)).not.toContain(path)
	})

	it("replaces a full log and bounds an oversized diagnostic", () => {
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		console.log("old entry")
		const path = join(directory, "logs", "tui.log")
		writeFileSync(path, "x".repeat(1024 * 1024))
		console.log("new entry")
		expect(readFileSync(path, "utf8")).not.toContain("xxxx")
		console.log(`${"x".repeat(2 * 1024 * 1024)} final marker`)
		expect(statSync(path).size).toBeLessThanOrEqual(1024 * 1024)
		expect(readFileSync(path, "utf8")).toContain("final marker")
	})

	it("writes notices to the log while installed with the terminal stopped", () => {
		const terminal = new ProcessTerminal()
		terminal.start(vi.fn(), vi.fn())
		terminal.stop()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		logTuiNotice("editor remains unobstructed")

		expect(warn).not.toHaveBeenCalled()
		expect(readFileSync(join(directory, "logs", "tui.log"), "utf8")).toContain("kimchi: editor remains unobstructed")
	})

	it("uses console.warn with the kimchi prefix when not installed", () => {
		restore?.()
		restore = undefined
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		logTuiNotice("headless diagnostic")

		expect(warn).toHaveBeenCalledWith("kimchi: headless diagnostic")
	})

	it("writes ACP notices to acp.log and stderr without writing tui.log", () => {
		restore?.()
		restore = undefined
		acpModeProbe.value = true
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

		logTuiNotice("IDE diagnostic")

		expect(warn).toHaveBeenCalledWith("kimchi: IDE diagnostic")
		expect(readFileSync(join(directory, "logs", "acp.log"), "utf8")).toContain("kimchi: IDE diagnostic")
		expect(existsSync(join(directory, "logs", "tui.log"))).toBe(false)
	})

	it("rotates acp.log past 1 MiB", () => {
		restore?.()
		restore = undefined
		acpModeProbe.value = true
		vi.spyOn(console, "warn").mockImplementation(() => {})
		logTuiNotice("old ACP entry")
		const path = join(directory, "logs", "acp.log")
		writeFileSync(path, "x".repeat(1024 * 1024))

		logTuiNotice("new ACP entry")

		const log = readFileSync(path, "utf8")
		expect(log).not.toContain("xxxx")
		expect(log).toContain("kimchi: new ACP entry")
	})

	it("no source file writes a kimchi: line with console.warn instead of logTuiNotice", () => {
		const srcDir = fileURLToPath(new URL(".", import.meta.url))
		const offenders = readdirSync(srcDir, { recursive: true })
			.map(String)
			.filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && path !== "tui-console.ts")
			.filter((path) => /console\.warn\(\s*[`"']kimchi: /.test(readFileSync(join(srcDir, path), "utf8")))

		expect(offenders).toEqual([])
	})
})
