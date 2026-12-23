import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runCompletion } from "./completion.js"

/**
 * Drive the generated completion scripts in real shells.
 *
 * The unit tests in completion.test.ts assert on the generated text; these
 * tests assert that the text actually works — that bash's `compgen` fills
 * COMPREPLY, that zsh's `_arguments` accepts the generated specs, and that
 * fish parses the `complete` lines. A script that is syntactically broken or
 * uses the wrong shell API fails here even though its text looks plausible.
 *
 * Each shell is skipped when its binary is absent — the test host decides
 * which shells exist, and a missing shell is not a defect in the script.
 */

/** Absolute path of a shell binary, or undefined when it is not installed. */
function shellBinary(name: string): string | undefined {
	try {
		const path = execFileSync("which", [name], { encoding: "utf-8", stdio: "pipe" }).trim()
		return path || undefined
	} catch {
		return undefined
	}
}

describe("generated completion scripts", () => {
	let dir: string

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "kimchi-completion-"))
	})

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	/** Render a shell's script to a file and return its path. */
	async function writeScript(shell: string): Promise<string> {
		const logs: string[] = []
		vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
			logs.push(String(msg))
		})
		const code = await runCompletion([shell])
		expect(code).toBe(0)
		const path = join(dir, shell === "fish" ? "kimchi.fish" : `_kimchi.${shell}`)
		writeFileSync(path, `${logs.join("\n")}\n`)
		return path
	}

	/** Run a shell snippet, returning stdout. Throws on non-zero exit. */
	function run(shell: string, snippet: string): string {
		return execFileSync(shell, ["-c", snippet], { encoding: "utf-8", stdio: "pipe" })
	}

	describe("bash", () => {
		it("fills COMPREPLY with the subcommand list", async () => {
			const path = await writeScript("bash")
			const out = run(
				"bash",
				`source ${JSON.stringify(path)}
COMP_WORDS=(kimchi "")
COMP_CWORD=1
COMPREPLY=()
_kimchi
printf '%s\\n' "\${COMPREPLY[@]}"`,
			)
			expect(out).toContain("setup")
			expect(out).toContain("version")
			expect(out).toContain("completion")
		})

		it("narrows to entries matching the typed prefix", async () => {
			const path = await writeScript("bash")
			const out = run(
				"bash",
				`source ${JSON.stringify(path)}
COMP_WORDS=(kimchi up)
COMP_CWORD=1
COMPREPLY=()
_kimchi
printf '%s\\n' "\${COMPREPLY[@]}"`,
			)
			expect(out).toContain("update")
			// "up" must not match unrelated commands.
			expect(out).not.toContain("version")
		})

		it("completes the shell names after `kimchi completion`", async () => {
			const path = await writeScript("bash")
			const out = run(
				"bash",
				`source ${JSON.stringify(path)}
COMP_WORDS=(kimchi completion "")
COMP_CWORD=2
COMPREPLY=()
_kimchi
printf '%s\\n' "\${COMPREPLY[@]}"`,
			)
			expect(out).toContain("bash")
			expect(out).toContain("zsh")
			expect(out).toContain("fish")
		})

		it("completes the harness flags after a subcommand", async () => {
			const path = await writeScript("bash")
			const out = run(
				"bash",
				`source ${JSON.stringify(path)}
COMP_WORDS=(kimchi setup --mo)
COMP_CWORD=2
COMPREPLY=()
_kimchi
printf '%s\\n' "\${COMPREPLY[@]}"`,
			)
			expect(out).toContain("--model")
		})

		it("registers itself for the kimchi command", async () => {
			const path = await writeScript("bash")
			const out = run("bash", `source ${JSON.stringify(path)}\ncomplete -p kimchi`)
			expect(out).toContain("kimchi")
		})
	})

	describe("zsh", () => {
		it("parses as a valid zsh completion script", async () => {
			const zsh = shellBinary("zsh")
			if (!zsh) return // zsh is not installed on this host — nothing to assert
			const path = await writeScript("zsh")
			// -n parses the file without running it; a syntax error exits non-zero.
			expect(() => run(zsh, `zsh -n ${JSON.stringify(path)}`)).not.toThrow()
		})

		it("defines the _kimchi completion function", async () => {
			const zsh = shellBinary("zsh")
			if (!zsh) return // zsh is not installed on this host — nothing to assert
			const path = await writeScript("zsh")
			const out = run(zsh, `source ${JSON.stringify(path)}\nwhence -w _kimchi`)
			expect(out).toContain("_kimchi")
		})

		// A zsh script can parse cleanly and still be broken at runtime: the
		// array declaration `local -a commands="a" "b"` is a type error that
		// only surfaces when the function is called. Drive the function and
		// assert the candidates it offers.
		it("offers the subcommand list when invoked", async () => {
			const zsh = shellBinary("zsh")
			if (!zsh) return // zsh is not installed on this host — nothing to assert
			const path = await writeScript("zsh")
			const out = run(
				zsh,
				`source ${JSON.stringify(path)}
words=(kimchi "")
CURRENT=2
_arguments() { print -l -- "\${@}" }
compadd() { print -l -- "$@" }
_kimchi`,
			)
			expect(out).toContain("setup")
			expect(out).toContain("version")
		})
	})

	describe("fish", () => {
		// The fish script's shape is asserted here without a fish binary, so it
		// is covered on every host. The tests below then prove it actually
		// works wherever fish is installed.
		it("emits complete lines for the command, its subcommands, and the shells", async () => {
			const path = await writeScript("fish")
			const script = readFileSync(path, "utf-8")

			expect(script).toContain("complete -c kimchi -f")
			expect(script).toContain("__fish_use_subcommand")
			expect(script).toContain("setup")
			expect(script).toContain("version")
			expect(script).toContain("__fish_seen_subcommand_from completion")
			expect(script).toContain("bash zsh fish")
			// Every line must be a complete fish command — no stray quoting.
			for (const line of script.split("\n")) {
				if (!line.trim() || line.startsWith("#")) continue
				expect(line, `not a fish command: ${line}`).toMatch(/^complete -c kimchi /)
			}
		})

		it("parses as a valid fish completion script", async () => {
			const fish = shellBinary("fish")
			if (!fish) return // fish is not installed on this host — nothing to assert
			const path = await writeScript("fish")
			expect(() => run(fish, `fish -n ${JSON.stringify(path)}`)).not.toThrow()
		})

		it("registers the kimchi command and its subcommands", async () => {
			const fish = shellBinary("fish")
			if (!fish) return // fish is not installed on this host — nothing to assert
			const path = await writeScript("fish")
			const out = run(fish, `source ${JSON.stringify(path)}\ncomplete -C "kimchi "`)
			expect(out).toContain("setup")
			expect(out).toContain("version")
		})
	})
})
