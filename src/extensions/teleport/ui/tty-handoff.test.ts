import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { type Terminal, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type HandoffTui, type KeyInput, runChildWithTTYHandoff, type SpawnLike } from "./tty-handoff.js"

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

function makeTui(overrides: Partial<Record<keyof HandoffTui, () => never>> = {}) {
	return {
		stop: vi.fn((options?: { preserveScreen?: boolean }) => {
			log.push(`stop:${JSON.stringify(options)}`)
			overrides.stop?.()
		}),
		start: vi.fn(() => {
			log.push("start")
			overrides.start?.()
		}),
		renderNow: vi.fn(() => {
			log.push("render")
			overrides.renderNow?.()
		}),
	}
}

function makeSpawn() {
	const child = new EventEmitter()
	const spawnChild: SpawnLike = vi.fn(() => {
		log.push("spawn")
		return child as unknown as ChildProcess
	})
	return { child, spawnChild }
}

function startHandoff(tui: HandoffTui = makeTui()) {
	const { child, spawnChild } = makeSpawn()
	const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })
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
		process.stdout.write("stdout-after")
		process.stderr.write("stderr-after")
		expect(log.at(-1)).toBe("write:stdout-after")
		expect(stderrWrites).toEqual(["stderr-after"])
	})

	it("does not start the child and resumes the TUI when stop throws", async () => {
		const tui = makeTui({
			stop: () => {
				throw new Error("stop failed")
			},
		})
		const { spawnChild } = makeSpawn()

		const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })

		await expect(result).rejects.toThrow("Could not pause the Kimchi screen: stop failed")
		expect(spawnChild).not.toHaveBeenCalled()
		expect(log).toEqual(['stop:{"preserveScreen":true}', "start", "render"])
	})

	it("names a non-Error stop failure in the rejection", async () => {
		const tui = makeTui({
			stop: () => {
				throw "boom"
			},
		})
		const { spawnChild } = makeSpawn()

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })).rejects.toThrow(
			"Could not pause the Kimchi screen: boom",
		)
		expect(spawnChild).not.toHaveBeenCalled()
	})

	it("keeps the stop error and still renders when stop and start both throw", async () => {
		const tui = makeTui({
			stop: () => {
				throw new Error("stop failed")
			},
			start: () => {
				throw new Error("start failed")
			},
		})
		const { spawnChild } = makeSpawn()

		const result = runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })

		await expect(result).rejects.toThrow("Could not pause the Kimchi screen: stop failed")
		expect(spawnChild).not.toHaveBeenCalled()
		expect(log).toEqual(['stop:{"preserveScreen":true}', "start", "render"])
	})

	it("keeps parent writes working when stop throws", async () => {
		const tui = makeTui({
			stop: () => {
				throw new Error("stop failed")
			},
		})
		const { spawnChild } = makeSpawn()

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui, _spawn: spawnChild })).rejects.toThrow()
		process.stderr.write("stderr-after")

		expect(stderrWrites).toEqual(["stderr-after"])
	})

	it("keeps the child result and restores writers when start throws", async () => {
		const tui = makeTui({
			start: () => {
				throw new Error("start failed")
			},
		})
		const { child, result } = startHandoff(tui)
		child.emit("exit", 7, null)

		await expect(result).resolves.toBe(7)
		expect(log).toEqual(FULL_LIFECYCLE)
		process.stdout.write("stdout-after")
		expect(log.at(-1)).toBe("write:stdout-after")
	})

	it("keeps the spawn error when start throws", async () => {
		const tui = makeTui({
			start: () => {
				throw new Error("start failed")
			},
		})
		const { child, result } = startHandoff(tui)
		child.emit("error", new Error("spawn failed"))

		await expect(result).rejects.toThrow("spawn failed")
	})

	it("keeps the child result when renderNow throws", async () => {
		const tui = makeTui({
			renderNow: () => {
				throw new Error("render failed")
			},
		})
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

	it("refuses a second handoff while the first holds the terminal, and leaves the first intact", async () => {
		const { child, result } = startHandoff()
		const secondTui = makeTui()
		const secondSpawn = vi.fn()

		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui: secondTui, _spawn: secondSpawn })).rejects.toThrow(
			"Another program already has the terminal.",
		)
		expect(secondTui.stop).not.toHaveBeenCalled()
		expect(secondTui.start).not.toHaveBeenCalled()
		expect(secondSpawn).not.toHaveBeenCalled()

		child.emit("exit", 0, null)
		await expect(result).resolves.toBe(0)
		expect(log).toEqual(FULL_LIFECYCLE)
		process.stdout.write("stdout-after")
		process.stderr.write("stderr-after")
		expect(log.at(-1)).toBe("write:stdout-after")
		expect(stderrWrites).toEqual(["stderr-after"])
	})

	it.each([
		["the child exits", (child: EventEmitter) => child.emit("exit", 0, null)],
		["the spawn fails", (child: EventEmitter) => child.emit("error", new Error("spawn failed"))],
	])("allows a new handoff after %s", async (_name, end) => {
		const first = startHandoff()
		end(first.child)
		await first.result.catch(() => undefined)

		const second = startHandoff()
		second.child.emit("exit", 3, null)

		await expect(second.result).resolves.toBe(3)
	})

	it("allows a new handoff after stop throws", async () => {
		const failing = makeTui({
			stop: () => {
				throw new Error("stop failed")
			},
		})
		await expect(runChildWithTTYHandoff({ cmd: "ssh", args: [], tui: failing, _spawn: vi.fn() })).rejects.toThrow(
			"stop failed",
		)

		const { child, result } = startHandoff()
		child.emit("exit", 0, null)

		await expect(result).resolves.toBe(0)
	})

	it.each([
		["success", "exit"],
		["spawn error", "error"],
	])("restores stdout and stderr writers after %s", async (_name, event) => {
		const { child, result } = startHandoff()
		if (event === "exit") child.emit("exit", 0, null)
		else child.emit("error", new Error("spawn failed"))
		await result.catch(() => undefined)

		process.stdout.write("stdout-after")
		process.stderr.write("stderr-after")
		expect(log.at(-1)).toBe("write:stdout-after")
		expect(stderrWrites).toEqual(["stderr-after"])
	})
})

function makeStdin(over: { isTTY?: boolean; readableEnded?: boolean; setRawModeThrows?: boolean } = {}) {
	const stdin = Object.assign(new EventEmitter(), {
		isTTY: over.isTTY ?? true,
		isRaw: false,
		readableEnded: over.readableEnded ?? false,
		setRawMode: vi.fn((raw: boolean) => {
			log.push(`raw:${raw}`)
			if (over.setRawModeThrows) throw new Error("raw failed")
			return stdin
		}),
		resume: vi.fn(() => {
			log.push("resume")
			return stdin
		}),
		pause: vi.fn(() => {
			log.push("pause")
			return stdin
		}),
	})
	return stdin
}

const HOLD = "ssh failed. Press any key."
const KEY_WAIT_EVENTS = ["data", "end", "close", "error"] as const

function startHeldHandoff(
	stdin: ReturnType<typeof makeStdin>,
	holdScreen = vi.fn((code: number) => (code === 255 ? HOLD : undefined)),
) {
	const { child, spawnChild } = makeSpawn()
	const result = runChildWithTTYHandoff({
		cmd: "ssh",
		args: [],
		tui: makeTui(),
		holdScreen,
		_spawn: spawnChild,
		_stdin: stdin as unknown as KeyInput,
	})
	return { child, result, holdScreen }
}

describe("holding the child screen after exit", () => {
	it("shows the notice and leaves the child screen only after a key", async () => {
		const stdin = makeStdin()
		const { child, result } = startHeldHandoff(stdin)
		child.emit("exit", 255, null)
		await vi.waitFor(() => expect(stdin.listenerCount("data")).toBe(1))
		expect(log).not.toContain(`write:${CHILD_EXIT}`)

		stdin.emit("data", "x")

		await expect(result).resolves.toBe(255)
		expect(log).toEqual([
			'stop:{"preserveScreen":true}',
			`write:${CHILD_ENTRY}`,
			"spawn",
			`write:\r\n${HOLD}`,
			"raw:true",
			"resume",
			"pause",
			"raw:false",
			`write:${CHILD_EXIT}`,
			"start",
			"render",
		])
		for (const event of KEY_WAIT_EVENTS) expect(stdin.listenerCount(event)).toBe(0)
	})

	it.each(["end", "close", "error"] as const)("returns when the input emits %s instead of a key", async (event) => {
		const stdin = makeStdin()
		const { child, result } = startHeldHandoff(stdin)
		child.emit("exit", 255, null)
		await vi.waitFor(() => expect(stdin.listenerCount(event)).toBe(1))

		stdin.emit(event, new Error("EIO"))

		await expect(result).resolves.toBe(255)
		expect(log.slice(-3)).toEqual([`write:${CHILD_EXIT}`, "start", "render"])
		for (const name of KEY_WAIT_EVENTS) expect(stdin.listenerCount(name)).toBe(0)
	})

	it("does not hold when the hold callback returns nothing", async () => {
		const stdin = makeStdin()
		const { child, result, holdScreen } = startHeldHandoff(stdin)
		child.emit("exit", 0, null)

		await expect(result).resolves.toBe(0)
		expect(holdScreen).toHaveBeenCalledWith(0)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("passes the signal exit code to the hold callback", async () => {
		const stdin = makeStdin()
		const { child, result, holdScreen } = startHeldHandoff(stdin)
		child.emit("exit", null, "SIGTERM")

		await expect(result).resolves.toBe(128)
		expect(holdScreen).toHaveBeenCalledWith(128)
	})

	it.each([
		["the input is not a terminal", { isTTY: false }],
		["the input has already ended", { readableEnded: true }],
	])("does not wait when %s", async (_name, over) => {
		const stdin = makeStdin(over)
		const { child, result } = startHeldHandoff(stdin)
		child.emit("exit", 255, null)

		await expect(result).resolves.toBe(255)
		expect(log).toEqual(FULL_LIFECYCLE)
	})

	it("still restarts the TUI when raw mode cannot be set", async () => {
		const stdin = makeStdin({ setRawModeThrows: true })
		const { child, result } = startHeldHandoff(stdin)
		child.emit("exit", 255, null)

		await expect(result).resolves.toBe(255)
		expect(log.slice(-3)).toEqual([`write:${CHILD_EXIT}`, "start", "render"])
		expect(stdin.listenerCount("data")).toBe(0)
	})

	it("does not ask about holding when the spawn fails", async () => {
		const stdin = makeStdin()
		const { child, result, holdScreen } = startHeldHandoff(stdin)
		child.emit("error", new Error("spawn failed"))

		await expect(result).rejects.toThrow("spawn failed")
		expect(holdScreen).not.toHaveBeenCalled()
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
	function track<T extends HandoffTui>(tui: T): T {
		liveTuis.push(tui)
		return tui
	}

	it("keeps the scrollback and does not repaint in regular mode", async () => {
		const { terminal, writes } = makeFakeTerminal()
		const tui = track(new TuiMainScreen(terminal, false))
		tui.addChild({ render: () => ["line one", "line two"], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length

		await expect(runRealHandoff(tui)).resolves.toBe(0)
		await settle()

		const after = writes.slice(mark).join("")
		expect(after).not.toContain("\x1b[3J")
		expect(after).not.toContain("\x1b[2J")
		expect(after).not.toContain("line one")
	})

	it("paints output that arrived during the child, without clearing, in regular mode", async () => {
		const { terminal, writes } = makeFakeTerminal()
		const tui = track(new TuiMainScreen(terminal, false))
		const lines = ["line one"]
		tui.addChild({ render: () => [...lines], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length

		await expect(
			runRealHandoff(tui, () => {
				lines.push("notice")
				tui.requestRender()
			}),
		).resolves.toBe(0)
		await settle()

		const after = writes.slice(mark).join("")
		expect(after).toContain("notice")
		expect(after).not.toContain("\x1b[3J")
		expect(after).not.toContain("\x1b[2J")
	})

	it("redraws at the new width after a resize during the child, in regular mode", async () => {
		const { terminal, writes, size } = makeFakeTerminal()
		const tui = track(new TuiMainScreen(terminal, false))
		tui.addChild({ render: () => ["line one", "line two"], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length

		await expect(
			runRealHandoff(tui, () => {
				size.columns = 60
			}),
		).resolves.toBe(0)
		await settle()

		const after = writes.slice(mark).join("")
		expect(after).toContain("line one")
	})

	it("re-enters the alt screen, turns the mouse back on and repaints, in fullscreen mode", async () => {
		const { terminal, writes } = makeFakeTerminal()
		const tui = track(new TuiAltScreen(terminal, false))
		tui.addChild({ render: () => ["line one", "line two"], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length

		await expect(runRealHandoff(tui)).resolves.toBe(0)
		await settle()

		const after = writes.slice(mark).join("")
		expect(after).toContain("\x1b[?1049h")
		expect(after).toContain("\x1b[?1000h")
		expect(after).toContain("\x1b[?1006h")
		expect(after).toContain("line one")
	})

	it("repaints a render requested during the child, in fullscreen mode", async () => {
		const { terminal, writes } = makeFakeTerminal()
		const tui = track(new TuiAltScreen(terminal, false))
		const lines = ["line one"]
		tui.addChild({ render: () => [...lines], invalidate() {} })
		tui.start()
		await settle()
		const mark = writes.length

		await expect(
			runRealHandoff(tui, () => {
				lines.push("notice")
				tui.requestRender()
			}),
		).resolves.toBe(0)
		await settle()

		const after = writes.slice(mark).join("")
		expect(after).toContain("line one")
		expect(after).toContain("notice")
	})
})
