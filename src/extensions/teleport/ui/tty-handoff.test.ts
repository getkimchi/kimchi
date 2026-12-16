import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { type Terminal, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ getSideChatHost: vi.fn() }))
vi.mock("../../side-chat/harness.js", () => ({ getSideChatHost: m.getSideChatHost }))

import { createSideChatHost } from "../../__mocks__/side-chat-host.js"
import { type HandoffTui, runChildWithTTYHandoff, type SpawnLike } from "./tty-handoff.js"

const CHILD_ENTRY = "\x1b[?1049h\x1b[?25h\x1b[0m\x1b[H"
const CHILD_EXIT = "\x1b[?1049l"
const TUI_OWNED_CODES = [
	"\x1b[?1000",
	"\x1b[?1002",
	"\x1b[?1003",
	"\x1b[?1004",
	"\x1b[?1006",
	"\x1b[?2004",
	"\x1b[<u",
	"\x1b[>7u",
	"\x1b[>4;0m",
]

// One ordered log for terminal writes, TUI lifecycle calls and the spawn.
const log: string[] = []
const stderrWrites: string[] = []
let failNextStdoutWrite = false

beforeEach(() => {
	m.getSideChatHost.mockReset()
	log.length = 0
	stderrWrites.length = 0
	failNextStdoutWrite = false
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
		if (failNextStdoutWrite) {
			failNextStdoutWrite = false
			throw new Error("stdout failed")
		}
		log.push(`write:${String(chunk)}`)
		return true
	}) as typeof process.stdout.write)
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderrWrites.push(String(chunk))
		return true
	}) as typeof process.stderr.write)
})

afterEach(() => {
	vi.restoreAllMocks()
})

/** `throws` maps a TUI method to the value it throws. */
function makeTui(throws: Partial<Record<keyof HandoffTui, unknown>> = {}) {
	const fail = (method: keyof HandoffTui) => {
		if (method in throws) throw throws[method]
	}
	return {
		stop: vi.fn((options?: { preserveScreen?: boolean }) => {
			log.push(`stop:${JSON.stringify(options)}`)
			fail("stop")
		}),
		start: vi.fn(() => {
			log.push("start")
			fail("start")
		}),
		renderNow: vi.fn(() => {
			log.push("render")
			fail("renderNow")
		}),
	}
}

function makeSpawn() {
	const child = Object.assign(new EventEmitter(), { kill: vi.fn() })
	const spawnChild: SpawnLike = vi.fn(() => {
		log.push("spawn")
		return child as unknown as ChildProcess
	})
	return { child, spawnChild }
}

function startHandoff(tui: HandoffTui = makeTui(), signal?: AbortSignal) {
	const { child, spawnChild } = makeSpawn()
	const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, signal, _spawn: spawnChild })
	expect(spawnChild).toHaveBeenCalledWith("ssh", [], { stdio: "inherit", env: process.env })
	return { child, result }
}

const FULL_LIFECYCLE = [
	'stop:{"preserveScreen":true}',
	`write:${CHILD_ENTRY}`,
	"spawn",
	`write:${CHILD_EXIT}`,
	"start",
	"render",
]

const CHILD_ENDINGS = [
	["the child exits", (child: EventEmitter) => child.emit("exit", 0, null)],
	["the spawn fails", (child: EventEmitter) => child.emit("error", new Error("spawn failed"))],
] as const

/** Both writers reach the test spies again, so the handoff put the real ones back. */
function expectWritersRestored() {
	process.stdout.write("stdout-after")
	process.stderr.write("stderr-after")
	expect(log.at(-1)).toBe("write:stdout-after")
	expect(stderrWrites).toEqual(["stderr-after"])
}

describe("runChildWithTTYHandoff: terminal title", () => {
	function titleHost(setTitle: () => void) {
		const { host } = createSideChatHost()
		vi.mocked(host.restoreTerminalTitle).mockImplementation(setTitle)
		m.getSideChatHost.mockReturnValue(host)
	}
	const failingTitle = () => {
		throw new Error("no terminal")
	}

	it.each(CHILD_ENDINGS)("sets kimchi's own title again after the repaint when %s", async (_label, end) => {
		titleHost(() => {
			log.push("title")
		})
		const { child, result } = startHandoff()
		end(child as EventEmitter)
		await result.catch(() => {})
		expect(log.slice(-2)).toEqual(["render", "title"])
	})

	it("keeps the exit code when the title cannot be set", async () => {
		titleHost(failingTitle)
		const { child, result } = startHandoff()
		child.emit("exit", 3, null)
		await expect(result).resolves.toBe(3)
	})

	it("keeps the spawn error when the title cannot be set", async () => {
		titleHost(failingTitle)
		const { child, result } = startHandoff()
		child.emit("error", new Error("spawn failed"))
		await expect(result).rejects.toThrow("spawn failed")
	})
})

describe("runChildWithTTYHandoff", () => {
	it("stops the TUI and gives the child a clean screen, then restarts and repaints the TUI", async () => {
		const { child, result } = startHandoff()
		child.emit("exit", 0, null)

		await expect(result).resolves.toBe(0)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("leaves mouse, paste and keyboard modes to the TUI", async () => {
		const { child, result } = startHandoff()
		child.emit("exit", 0, null)
		await result

		const written = log.filter((entry) => entry.startsWith("write:")).join("")
		for (const code of TUI_OWNED_CODES) expect(written).not.toContain(code)
	})

	it("returns a nonzero exit code and restarts the TUI", async () => {
		const { child, result } = startHandoff()
		child.emit("exit", 42, null)

		await expect(result).resolves.toBe(42)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("returns 128 on a signal exit and restarts the TUI", async () => {
		const { child, result } = startHandoff()
		child.emit("exit", null, "SIGTERM")

		await expect(result).resolves.toBe(128)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("kills the child on abort and restarts the TUI", async () => {
		const controller = new AbortController()
		const { child, result } = startHandoff(makeTui(), controller.signal)
		controller.abort()
		expect(child.kill).toHaveBeenCalledWith("SIGTERM")
		child.emit("exit", null, "SIGTERM")

		await expect(result).resolves.toBe(128)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("rejects with the spawn error and restarts the TUI", async () => {
		const { child, result } = startHandoff()
		child.emit("error", new Error("spawn failed"))

		await expect(result).rejects.toThrow("spawn failed")
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("rejects, restarts the TUI and restores writers when spawn throws synchronously", async () => {
		const spawnChild: SpawnLike = vi.fn(() => {
			log.push("spawn")
			throw new Error("spawn threw")
		})

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui: makeTui(), _spawn: spawnChild })).rejects.toThrow(
			"spawn threw",
		)
		expect(log).toEqual(FULL_LIFECYCLE)
		expectWritersRestored()
	})

	it("does not start the child and resumes the TUI when stop throws", async () => {
		const tui = makeTui({ stop: new Error("stop failed") })
		const { spawnChild } = makeSpawn()

		const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })

		await expect(result).rejects.toThrow("Could not pause the Kimchi screen: stop failed")
		expect(spawnChild).not.toHaveBeenCalled()
		expect(log).toEqual(['stop:{"preserveScreen":true}', "start", "render"])
	})

	it("names a non-Error stop failure in the rejection", async () => {
		const tui = makeTui({ stop: "boom" })
		const { spawnChild } = makeSpawn()

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })).rejects.toThrow(
			"Could not pause the Kimchi screen: boom",
		)
		expect(spawnChild).not.toHaveBeenCalled()
	})

	it("keeps the stop error and still renders when stop and start both throw", async () => {
		const tui = makeTui({
			stop: new Error("stop failed"),
			start: new Error("start failed"),
		})
		const { spawnChild } = makeSpawn()

		const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })

		await expect(result).rejects.toThrow("Could not pause the Kimchi screen: stop failed")
		expect(spawnChild).not.toHaveBeenCalled()
		expect(log).toEqual(['stop:{"preserveScreen":true}', "start", "render"])
	})

	it("keeps parent writes working when stop throws", async () => {
		const tui = makeTui({ stop: new Error("stop failed") })
		const { spawnChild } = makeSpawn()

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })).rejects.toThrow()

		expectWritersRestored()
	})

	it("keeps the child result and restores writers when start throws", async () => {
		const tui = makeTui({ start: new Error("start failed") })
		const { child, result } = startHandoff(tui)
		child.emit("exit", 7, null)

		await expect(result).resolves.toBe(7)
		expect(log).toEqual(FULL_LIFECYCLE)
		expectWritersRestored()
	})

	it("keeps the spawn error when start throws", async () => {
		const tui = makeTui({ start: new Error("start failed") })
		const { child, result } = startHandoff(tui)
		child.emit("error", new Error("spawn failed"))

		await expect(result).rejects.toThrow("spawn failed")
	})

	it("keeps the child result when renderNow throws", async () => {
		const tui = makeTui({ renderNow: new Error("render failed") })
		const { child, result } = startHandoff(tui)
		child.emit("exit", 0, null)

		await expect(result).resolves.toBe(0)
	})

	it("keeps the child result and restarts the TUI after a terminal write error", async () => {
		failNextStdoutWrite = true
		const { child, result } = startHandoff()
		child.emit("exit", 0, null)

		await expect(result).resolves.toBe(0)
		expect(log).toEqual(['stop:{"preserveScreen":true}', "spawn", `write:${CHILD_EXIT}`, "start", "render"])
	})

	it("swallows other writes while the child owns the terminal", async () => {
		const { child, result } = startHandoff()
		process.stdout.write("stdout-during")
		process.stderr.write("stderr-during")
		child.emit("exit", 0, null)
		await result

		expect(log).toEqual(FULL_LIFECYCLE)
		expect(stderrWrites).toEqual([])
	})

	it.each(CHILD_ENDINGS)("restores stdout and stderr writers after %s", async (_name, end) => {
		const { child, result } = startHandoff()
		end(child)
		await result.catch(() => undefined)

		expectWritersRestored()
	})
})

describe("runChildWithTTYHandoff: banner", () => {
	function startWithBanner(banner: string | undefined) {
		const { child, spawnChild } = makeSpawn()
		const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui: makeTui(), banner, _spawn: spawnChild })
		return { child, result }
	}

	it("writes the banner on the child screen after entering it and before the spawn", async () => {
		const { child, result } = startWithBanner("Connecting to QA Fix 1…")
		child.emit("exit", 0, null)
		await expect(result).resolves.toBe(0)
		expect(log).toEqual([
			'stop:{"preserveScreen":true}',
			`write:${CHILD_ENTRY}`,
			"write:Connecting to QA Fix 1…\r\n",
			"spawn",
			`write:${CHILD_EXIT}`,
			"start",
			"render",
		])
	})

	it.each([
		["unset", undefined],
		["empty", ""],
	])("writes no banner when it is %s", async (_label, banner) => {
		const { child, result } = startWithBanner(banner)
		child.emit("exit", 0, null)
		await result
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("uses the real writer for the banner while later parent writes are swallowed", async () => {
		const { child, result } = startWithBanner("Connecting to QA Fix 1…")
		process.stdout.write("stdout-during")
		child.emit("exit", 0, null)
		await result
		const writes = log.filter((entry) => entry.startsWith("write:"))
		expect(writes).toContain("write:Connecting to QA Fix 1…\r\n")
		expect(writes).not.toContain("write:stdout-during")
	})

	it("removes control characters, so a remote name cannot drive the terminal", async () => {
		const { child, result } = startWithBanner("Connecting to \x1b[2Jevil\x07\n\u009bname…")
		child.emit("exit", 0, null)
		await result
		expect(log).toContain("write:Connecting to evilname…\r\n")
	})

	it("writes nothing when the banner holds only control characters", async () => {
		const { child, result } = startWithBanner("\x1b\x07")
		child.emit("exit", 0, null)
		await result
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("skips the banner and still runs the child when entering the child screen fails", async () => {
		failNextStdoutWrite = true
		const { child, result } = startWithBanner("Connecting to QA Fix 1…")
		child.emit("exit", 0, null)
		await expect(result).resolves.toBe(0)
		expect(log).toEqual(['stop:{"preserveScreen":true}', "spawn", `write:${CHILD_EXIT}`, "start", "render"])
	})
})

function makeFakeTerminal(size = { columns: 40, rows: 10 }) {
	const writes: string[] = []
	const noop = () => {}
	const terminal: Terminal = {
		start: noop,
		stop: noop,
		drainInput: async () => {},
		write: (data: string) => {
			writes.push(data)
		},
		get columns() {
			return size.columns
		},
		get rows() {
			return size.rows
		},
		get kittyProtocolActive() {
			return false
		},
		moveBy: noop,
		hideCursor: noop,
		showCursor: noop,
		clearLine: noop,
		clearFromCursor: noop,
		clearScreen: noop,
		setTitle: noop,
		setProgress: noop,
		setProgramStatus: noop,
	}
	return { terminal, writes, size }
}

// Lets pending nextTick and throttled renders finish.
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 50))
}

async function runRealHandoff(tui: HandoffTui, duringChild?: () => void): Promise<number> {
	const { child, result } = startHandoff(tui)
	duringChild?.()
	// A real child runs for at least one macrotask, so a queued pi-tui nextTick fires while the TUI is stopped.
	await new Promise((resolve) => setTimeout(resolve, 0))
	child.emit("exit", 0, null)
	return result
}

describe("with a real renderer", () => {
	// Stop in afterEach so a failed assertion does not leave a renderer running.
	const liveTuis: HandoffTui[] = []
	afterEach(() => {
		for (const tui of liveTuis.splice(0)) tui.stop()
	})

	/** Starts a real renderer on a fake terminal and marks where its first paint ends. */
	async function startRealTui(Screen: typeof TuiMainScreen | typeof TuiAltScreen) {
		const { terminal, writes, size } = makeFakeTerminal()
		const lines = ["line one", "line two"]
		const tui = new Screen(terminal, false)
		liveTuis.push(tui)
		tui.addChild({ render: () => [...lines], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length
		return { tui, lines, size, writtenSinceStart: () => writes.slice(mark).join("") }
	}

	it("keeps the scrollback and does not repaint in regular mode", async () => {
		const { tui, writtenSinceStart } = await startRealTui(TuiMainScreen)

		await expect(runRealHandoff(tui)).resolves.toBe(0)
		await settle()

		const after = writtenSinceStart()
		expect(after).not.toContain("\x1b[3J")
		expect(after).not.toContain("\x1b[2J")
		expect(after).not.toContain("line one")
	})

	it("paints output that arrived during the child, without clearing, in regular mode", async () => {
		const { tui, lines, writtenSinceStart } = await startRealTui(TuiMainScreen)

		await expect(
			runRealHandoff(tui, () => {
				lines.push("notice")
				tui.requestRender()
			}),
		).resolves.toBe(0)
		await settle()

		const after = writtenSinceStart()
		expect(after).toContain("notice")
		expect(after).not.toContain("\x1b[3J")
		expect(after).not.toContain("\x1b[2J")
	})

	it("redraws at the new width after a resize during the child, in regular mode", async () => {
		const { tui, size, writtenSinceStart } = await startRealTui(TuiMainScreen)

		await expect(
			runRealHandoff(tui, () => {
				size.columns = 60
			}),
		).resolves.toBe(0)
		await settle()

		const after = writtenSinceStart()
		expect(after).toContain("line one")
	})

	it("re-enters the alt screen, turns the mouse back on and repaints, in fullscreen mode", async () => {
		const { tui, writtenSinceStart } = await startRealTui(TuiAltScreen)

		await expect(runRealHandoff(tui)).resolves.toBe(0)
		await settle()

		const after = writtenSinceStart()
		expect(after).toContain("\x1b[?1049h")
		expect(after).toContain("\x1b[?1000h")
		expect(after).toContain("\x1b[?1006h")
		expect(after).toContain("line one")
	})

	it("repaints a render requested during the child, in fullscreen mode", async () => {
		const { tui, lines, writtenSinceStart } = await startRealTui(TuiAltScreen)

		await expect(
			runRealHandoff(tui, () => {
				lines.push("notice")
				tui.requestRender()
			}),
		).resolves.toBe(0)
		await settle()

		const after = writtenSinceStart()
		expect(after).toContain("line one")
		expect(after).toContain("notice")
	})
})
