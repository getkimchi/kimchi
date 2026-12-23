import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest"
import { CLI_OPTIONS } from "../cli-args.js"
import { runCompletion } from "./completion.js"
import { COMMANDS } from "./registry.js"

describe("runCompletion", () => {
	let logSpy: MockInstance<(...args: unknown[]) => unknown>
	let errSpy: MockInstance<(...args: unknown[]) => unknown>

	beforeEach(() => {
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
		errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		logSpy.mockRestore()
		errSpy.mockRestore()
	})

	function stdout(): string {
		return logSpy.mock.calls.map((c) => String(c[0] ?? "")).join("\n")
	}

	function stderr(): string {
		return errSpy.mock.calls.map((c) => String(c[0] ?? "")).join("\n")
	}

	it.each(["bash", "zsh", "fish"])("prints a %s completion script and exits 0", async (shell) => {
		expect(await runCompletion([shell])).toBe(0)

		const script = stdout()
		expect(script).toContain("kimchi")
		expect(script.length).toBeGreaterThan(0)
		expect(stderr()).toBe("")
	})

	it("offers every visible subcommand in the generated scripts", async () => {
		for (const shell of ["bash", "zsh", "fish"]) {
			logSpy.mockClear()
			await runCompletion([shell])
			const script = stdout()

			for (const cmd of COMMANDS.filter((c) => !c.hidden)) {
				expect(script, `${shell} is missing the ${cmd.name} command`).toContain(cmd.name)
			}
		}
	})

	it("offers the harness flags in the generated scripts", async () => {
		for (const shell of ["bash", "zsh", "fish"]) {
			logSpy.mockClear()
			await runCompletion([shell])
			const script = stdout()

			for (const name of ["--provider", "--model", "--thinking", "--mode", "--plan", "--auto", "--yolo"]) {
				expect(script, `${shell} is missing ${name}`).toContain(name)
			}
		}
	})

	it("keeps the generated scripts in sync with the option registry", async () => {
		await runCompletion(["bash"])
		const script = stdout()

		// Every non-hidden option must be completable — the script is derived
		// from CLI_OPTIONS, so a new option shows up without touching this file.
		for (const [name, def] of Object.entries(CLI_OPTIONS)) {
			if (def.hidden === true) continue
			expect(script, `bash completion is missing --${name}`).toContain(`--${name}`)
		}
	})

	it("does not offer hidden commands or hidden flags", async () => {
		await runCompletion(["bash"])
		const script = stdout()

		// `auth` is a hidden interceptor, and the review/debug options are
		// internal plumbing — neither belongs in a completion prompt.
		expect(script).not.toContain("auth")
		for (const [name, def] of Object.entries(CLI_OPTIONS)) {
			if (def.hidden !== true) continue
			expect(script, `bash completion leaks hidden --${name}`).not.toContain(`--${name}`)
		}
	})

	it("completes the shell names after `kimchi completion`", async () => {
		for (const shell of ["bash", "zsh", "fish"]) {
			logSpy.mockClear()
			await runCompletion([shell])
			const script = stdout()
			for (const name of ["bash", "zsh", "fish"]) {
				expect(script, `${shell} is missing the ${name} shell name`).toContain(name)
			}
		}
	})

	it("rejects an unsupported shell with exit code 2", async () => {
		expect(await runCompletion(["powershell"])).toBe(2)
		expect(stderr()).toContain("unsupported shell 'powershell'")
		expect(stderr()).toContain("bash, zsh, fish")
	})

	it("rejects a missing shell with exit code 2 instead of starting the harness", async () => {
		expect(await runCompletion([])).toBe(2)
		expect(stderr()).toContain("missing shell")
		expect(stderr()).toContain("Usage: kimchi completion")
		expect(stdout()).toBe("")
	})

	it("prints usage for --help and exits 0", async () => {
		expect(await runCompletion(["--help"])).toBe(0)
		expect(stderr()).toContain("Usage: kimchi completion")
	})
})
