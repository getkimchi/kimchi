import { Console } from "node:console"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Writable } from "node:stream"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { ProcessTerminal } from "@earendil-works/pi-tui"
import { IS_ACP_MODE } from "./modes/acp/state.js"
import { instrumentConsoleLines, rememberConsoleLine, withoutConsoleLineCapture } from "./reporting/console-lines.js"

const MAX_LOG_BYTES = 1024 * 1024
let uninstall: (() => void) | undefined
// Resolved once per file per installation; getAgentDir() is not safe to call per line
// (any log emitted from its own dependencies would feed back into this file).
const logPaths = new Map<string, string>()
let writingDiagnostic = false

export function tuiConsoleLogPath(): string {
	return join(getAgentDir(), "logs", "tui.log")
}

function writeDiagnostic(chunk: Buffer, fileName: string): void {
	try {
		let path = logPaths.get(fileName)
		if (!path) {
			path = join(getAgentDir(), "logs", fileName)
			logPaths.set(fileName, path)
		}
		const data = Buffer.concat([Buffer.from(`${new Date().toISOString()} ${process.pid} `), chunk]).subarray(
			-MAX_LOG_BYTES,
		)
		// ponytail: one shared log; simultaneous writers may briefly exceed the rotation threshold.
		// Other processes rotate and delete this file too, so its size is re-read per line.
		let size = 0
		try {
			size = statSync(path).size
		} catch {
			// ENOENT (missing log or logs dir) / ENOTDIR (a file blocks "logs") → treat as empty.
		}
		const full = size + data.length > MAX_LOG_BYTES
		try {
			writeFileSync(path, data, { flag: full ? "w" : "a", mode: 0o600 })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
			writeFileSync(path, data, { flag: full ? "w" : "a", mode: 0o600 })
		}
	} catch {
		// Logging must neither interrupt the session nor fall back to the live terminal.
	}
}

/**
 * Log a Kimchi notice to tui.log while TUI logging is installed, to acp.log and
 * stderr in ACP mode, or to stderr elsewhere, without drawing over the terminal.
 */
export function logTuiNotice(message: string): void {
	try {
		const text = `kimchi: ${message}`
		rememberConsoleLine("warn", [text])
		if (uninstall) {
			writeDiagnostic(Buffer.from(`${text}\n`), "tui.log")
			return
		}
		if (IS_ACP_MODE) {
			writeDiagnostic(Buffer.from(`${text}\n`), "acp.log")
		}
		withoutConsoleLineCapture(() => console.warn(text))
	} catch {
		// Notices are diagnostic only and must never interrupt their caller.
	}
}

/** Keep third-party console output off the screen only while Pi owns the terminal. */
export function installTuiConsoleLogging(): () => void {
	if (uninstall) return uninstall
	const prototype = ProcessTerminal.prototype
	const { start, stop } = prototype
	const active = new Set<ProcessTerminal>()
	let previousConsole: typeof console | undefined
	const sink = new Writable({
		write(chunk: Buffer, _encoding, callback) {
			writingDiagnostic = true
			try {
				writeDiagnostic(chunk, "tui.log")
			} finally {
				writingDiagnostic = false
			}
			callback()
		},
	})
	// Writes arriving while the logger is mid-write come from code inside the logger's
	// own dependencies. Node buffers writes made during _write and replays them after,
	// so they must be dropped at the entry, before they reach the buffer.
	const sinkWrite = sink.write.bind(sink)
	sink.write = (chunk: unknown, ...rest: unknown[]) => {
		if (writingDiagnostic) return true
		return (sinkWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
	}
	const diagnosticConsole = new Console({ stdout: sink, stderr: sink, colorMode: false })
	instrumentConsoleLines(diagnosticConsole)
	const release = (terminal: ProcessTerminal): void => {
		active.delete(terminal)
		if (active.size === 0 && previousConsole) {
			globalThis.console = previousConsole
			previousConsole = undefined
		}
	}
	prototype.start = function (...args) {
		if (active.size === 0) {
			previousConsole = globalThis.console
			globalThis.console = diagnosticConsole
		}
		active.add(this)
		try {
			return start.apply(this, args)
		} catch (error) {
			release(this)
			throw error
		}
	}
	prototype.stop = function () {
		try {
			return stop.call(this)
		} finally {
			release(this)
		}
	}

	uninstall = () => {
		prototype.start = start
		prototype.stop = stop
		if (previousConsole) globalThis.console = previousConsole
		active.clear()
		sink.end()
		logPaths.clear()
		uninstall = undefined
	}
	return uninstall
}
