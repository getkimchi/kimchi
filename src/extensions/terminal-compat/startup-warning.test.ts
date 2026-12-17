import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const testDir = resolve(__dirname, "../../.test-startup-warning-fixture")

function rmrf(path: string): void {
	try {
		if (!existsSync(path)) return
		const stat = require("node:fs").statSync(path)
		if (stat.isDirectory()) {
			for (const entry of require("node:fs").readdirSync(path)) {
				rmrf(resolve(path, entry))
			}
			rmSync(path, { recursive: true })
		} else {
			rmSync(path)
		}
	} catch {
		// ignore errors during cleanup
	}
}

beforeEach(() => {
	rmrf(testDir)
	mkdirSync(testDir, { recursive: true })
	vi.resetModules()
})

afterEach(() => {
	rmrf(testDir)
})

describe("emitTerminalCompatWarning", () => {
	it("shows tmux warning when TMUX env is set", async () => {
		const originalTmux = process.env.TMUX
		const originalTermProgram = process.env.TERM_PROGRAM

		try {
			process.env.TMUX = "/tmp/tmux-1000/default,1234,0"
			delete process.env.TERM_PROGRAM
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			const warnings: string[] = []
			vi.spyOn(console, "warn").mockImplementation((msg: string) => {
				warnings.push(msg)
			})

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			expect(warnings.length).toBeGreaterThan(0)
			expect(warnings[0]).toContain("tmux")
			expect(warnings[0]).toContain("extended-keys")
		} finally {
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			if (originalTermProgram !== undefined) {
				process.env.TERM_PROGRAM = originalTermProgram
			} else {
				delete process.env.TERM_PROGRAM
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})

	it("shows keyboard-protocol warning when getKittyKeyboardSupport returns false", async () => {
		const originalTmux = process.env.TMUX

		try {
			delete process.env.TMUX
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			const warnings: string[] = []
			vi.spyOn(console, "warn").mockImplementation((msg: string) => {
				warnings.push(msg)
			})

			// Mock the keyboard capability getter so we appear unsupported.
			vi.spyOn(await import("./keyboard-capability.js"), "getKittyKeyboardSupport").mockReturnValue(false)

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			expect(warnings.length).toBeGreaterThan(0)
			expect(warnings[0]).toContain("does not send modifier keys")
		} finally {
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
			vi.restoreAllMocks()
		}
	})

	it("respects nag control - does not show warning twice same day", async () => {
		const originalTmux = process.env.TMUX
		const originalTermProgram = process.env.TERM_PROGRAM

		try {
			process.env.TMUX = "/tmp/tmux-1000/default,1234,0"
			delete process.env.TERM_PROGRAM
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			const warnings: string[] = []
			vi.spyOn(console, "warn").mockImplementation((msg: string) => {
				warnings.push(msg)
			})

			// First call - should show warning
			const { emitTerminalCompatWarning: emit1 } = await import("./startup-warning.js")
			emit1(testDir)
			expect(warnings.length).toBe(1)

			// Second call - should NOT show warning (same day)
			vi.resetModules()
			const { emitTerminalCompatWarning: emit2 } = await import("./startup-warning.js")
			emit2(testDir)
			expect(warnings.length).toBe(1) // Still 1, no new warning
		} finally {
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			if (originalTermProgram !== undefined) {
				process.env.TERM_PROGRAM = originalTermProgram
			} else {
				delete process.env.TERM_PROGRAM
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})

	it("persists lastTerminalWarnings to settings.json", async () => {
		const originalTmux = process.env.TMUX
		const originalTermProgram = process.env.TERM_PROGRAM
		const settingsPath = resolve(testDir, "settings.json")

		try {
			process.env.TMUX = "/tmp/tmux-1000/default,1234,0"
			delete process.env.TERM_PROGRAM
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			expect(existsSync(settingsPath)).toBe(true)
			const settings = JSON.parse(readFileSync(settingsPath, "utf-8"))
			expect(settings.lastTerminalWarnings).toBeDefined()
			expect(settings.lastTerminalWarnings?.tmux).toBeDefined()
			expect(settings.lastTerminalWarnings?.tmux).toMatch(/^\d{4}-\d{2}-\d{2}$/)
		} finally {
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			if (originalTermProgram !== undefined) {
				process.env.TERM_PROGRAM = originalTermProgram
			} else {
				delete process.env.TERM_PROGRAM
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})

	it("does not show warning when not a TTY", async () => {
		try {
			Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true })

			const warnings: string[] = []
			vi.spyOn(console, "warn").mockImplementation((msg: string) => {
				warnings.push(msg)
			})

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			expect(warnings.length).toBe(0)
		} finally {
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})

	it("does not show warning in JetBrains terminals", async () => {
		const originalTermEmulator = process.env.TERMINAL_EMULATOR
		const originalTmux = process.env.TMUX
		try {
			process.env.TERMINAL_EMULATOR = "JetBrains-JediTerm"
			delete process.env.TMUX
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			const warnings: string[] = []
			vi.spyOn(console, "warn").mockImplementation((msg: string) => {
				warnings.push(msg)
			})

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			expect(warnings.length).toBe(0)
		} finally {
			if (originalTermEmulator !== undefined) {
				process.env.TERMINAL_EMULATOR = originalTermEmulator
			} else {
				delete process.env.TERMINAL_EMULATOR
			}
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})

	it("preserves existing settings.json fields", async () => {
		const originalTmux = process.env.TMUX
		const originalTermProgram = process.env.TERM_PROGRAM
		const settingsPath = resolve(testDir, "settings.json")

		try {
			process.env.TMUX = "/tmp/tmux-1000/default,1234,0"
			delete process.env.TERM_PROGRAM
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })

			// Create existing settings.json with custom fields
			writeFileSync(
				settingsPath,
				JSON.stringify({ quietStartup: true, theme: "my-custom-theme", someOtherField: "value" }),
			)

			const { emitTerminalCompatWarning } = await import("./startup-warning.js")
			emitTerminalCompatWarning(testDir)

			const settings = JSON.parse(readFileSync(settingsPath, "utf-8"))
			expect(settings.quietStartup).toBe(true)
			expect(settings.theme).toBe("my-custom-theme")
			expect(settings.someOtherField).toBe("value")
			expect(settings.lastTerminalWarnings).toBeDefined()
		} finally {
			if (originalTmux !== undefined) {
				process.env.TMUX = originalTmux
			} else {
				delete process.env.TMUX
			}
			if (originalTermProgram !== undefined) {
				process.env.TERM_PROGRAM = originalTermProgram
			} else {
				delete process.env.TERM_PROGRAM
			}
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		}
	})
})

describe("emitTerminalCompatWarning inside kimchi's own tmux", () => {
	const TMUX_VALUE = "/tmp/tmux-1000/kimchi,1234,0"

	async function runWithKittySupport(kitty: boolean | undefined): Promise<string[]> {
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
		const warnings: string[] = []
		vi.spyOn(console, "warn").mockImplementation((msg: string) => {
			warnings.push(msg)
		})
		vi.spyOn(await import("./keyboard-capability.js"), "getKittyKeyboardSupport").mockReturnValue(kitty)
		const { emitTerminalCompatWarning } = await import("./startup-warning.js")
		emitTerminalCompatWarning(testDir)
		return warnings
	}

	afterEach(() => {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
	})

	it("prints neither warning when KIMCHI_TMUX=1", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", "1")

		const warnings = await runWithKittySupport(false)

		expect(warnings).toEqual([])
	})

	it("does not record a shown date when KIMCHI_TMUX=1", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", "1")

		await runWithKittySupport(false)

		expect(existsSync(resolve(testDir, "settings.json"))).toBe(false)
	})

	it("prints the tmux warning as today when KIMCHI_TMUX is unset", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", undefined)

		const warnings = await runWithKittySupport(undefined)

		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain("Shift+Enter may not work in tmux")
		expect(warnings[0]).toContain("~/.tmux.conf")
	})

	it("treats KIMCHI_TMUX=0 like unset and prints both warnings", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", "0")

		const warnings = await runWithKittySupport(false)

		expect(warnings).toHaveLength(2)
		expect(warnings[0]).toContain("Shift+Enter may not work in tmux")
		expect(warnings[1]).toContain("does not send modifier keys")
	})

	it("treats an empty KIMCHI_TMUX like unset", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", "")

		const warnings = await runWithKittySupport(undefined)

		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain("Shift+Enter may not work in tmux")
	})

	it("stays silent without a TTY whatever KIMCHI_TMUX says", async () => {
		vi.stubEnv("TMUX", TMUX_VALUE)
		vi.stubEnv("KIMCHI_TMUX", "0")
		const warnings: string[] = []
		vi.spyOn(console, "warn").mockImplementation((msg: string) => {
			warnings.push(msg)
		})
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true })

		const { emitTerminalCompatWarning } = await import("./startup-warning.js")
		emitTerminalCompatWarning(testDir)

		expect(warnings).toEqual([])
	})
})
