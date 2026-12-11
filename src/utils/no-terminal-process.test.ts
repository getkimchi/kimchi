import type { ExecFileException } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn as spawnPty } from "node-pty"
import { describe, expect, it, vi } from "vitest"
import { execFileNoTerminal, execFileSyncNoTerminal } from "./no-terminal-process.js"

const nodeRequire = createRequire(import.meta.url)

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

describe("no-terminal child processes", () => {
	it("preserves the caller environment and disables only Git terminal prompts", async () => {
		const env = {
			...process.env,
			KIMCHI_NO_TERMINAL_TEST: "kept",
			SSH_AUTH_SOCK: "/tmp/test-agent.sock",
			GIT_SSH_COMMAND: "custom-ssh",
		}
		const script = "process.stdout.write(JSON.stringify(process.env))"
		const asyncResult = await new Promise<string>((resolve, reject) => {
			execFileNoTerminal(process.execPath, ["-e", script], { encoding: "utf8", env }, (error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			})
		})
		const asyncEnv = JSON.parse(asyncResult) as NodeJS.ProcessEnv
		expect(asyncEnv).toMatchObject({
			KIMCHI_NO_TERMINAL_TEST: "kept",
			SSH_AUTH_SOCK: "/tmp/test-agent.sock",
			GIT_SSH_COMMAND: "custom-ssh",
			GIT_TERMINAL_PROMPT: "0",
		})

		const syncResult = execFileSyncNoTerminal(process.execPath, ["-e", script], { encoding: "utf8", env })
		expect(JSON.parse(syncResult)).toMatchObject({ GIT_TERMINAL_PROMPT: "0" })
	})

	// Kimchi freezes when a background child prompts over its controlling terminal. The non-interactive
	// alternative must retain native failure details so users still get the credential error that needs fixing.
	it("preserves buffered output and native execFile failure details", async () => {
		const script = 'process.stdout.write("out"); process.stderr.write("detail"); process.exit(7)'
		const outcome = await new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>(
			(resolve) => {
				execFileNoTerminal(process.execPath, ["-e", script], { encoding: "utf8" }, (error, stdout, stderr) => {
					resolve({ error, stdout, stderr })
				})
			},
		)

		expect(outcome.stdout).toBe("out")
		expect(outcome.stderr).toBe("detail")
		expect(outcome.error?.message).toBe(`Command failed: ${process.execPath} -e ${script}\ndetail`)
		expect(outcome.error).toMatchObject({ code: 7, killed: false, signal: null })
	})

	// An OOM kill or an operator's SIGTERM comes from outside the helper: native execFile reports
	// `killed` only when Node itself terminated the child, and review-targets reads `killed` as a
	// helper-initiated timeout — an external signal must not masquerade as one.
	it("reports an externally signalled child as not killed", async () => {
		const error = await new Promise<ExecFileException | null>((resolve) => {
			execFileNoTerminal(
				process.execPath,
				["-e", 'process.kill(process.pid, "SIGTERM")'],
				{ encoding: "utf8" },
				resolve,
			)
		})

		expect(error).toMatchObject({ code: null, killed: false, signal: "SIGTERM" })
	})

	// Terminal prompts can hang the TUI. Even an immediately successful command must report a pre-aborted
	// call as cancelled instead of letting its zero exit hide the abort that stopped further work.
	it("returns AbortError for a pre-aborted signal even when the command exits zero", async () => {
		const controller = new AbortController()
		const reason = new Error("stop before spawn")
		controller.abort(reason)

		const error = await new Promise<ExecFileException | null>((resolve) => {
			execFileNoTerminal(process.execPath, ["-e", ""], { encoding: "utf8", signal: controller.signal }, resolve)
		})

		expect(error).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: reason })
	})

	// sh does not exist on Windows, and the process-group guarantee itself is POSIX-only (setsid).
	it.skipIf(process.platform === "win32").each(["abort", "timeout"] as const)(
		"%s kills the child process group",
		async (mode) => {
			const controller = new AbortController()
			let childPid = 0
			let grandchildPid = 0
			let markReady: () => void = () => {}
			const ready = new Promise<void>((resolve) => {
				markReady = resolve
			})
			const finished = new Promise<unknown>((resolve) => {
				const child = execFileNoTerminal(
					"sh",
					["-c", "sleep 30 & echo $!; wait"],
					{ encoding: "utf8", signal: controller.signal, timeout: mode === "timeout" ? 1000 : 0 },
					resolve,
				)
				childPid = child.pid ?? 0
				child.stdout?.once("data", (chunk: Buffer) => {
					grandchildPid = Number(chunk.toString().trim())
					markReady()
				})
			})
			await ready
			if (mode === "abort") controller.abort()
			expect(await finished).not.toBeNull()
			expect(grandchildPid).toBeGreaterThan(0)
			await vi.waitFor(() => {
				expect(alive(childPid)).toBe(false)
				expect(alive(grandchildPid)).toBe(false)
			})
		},
	)

	it.skipIf(process.platform === "win32")("removes the controlling terminal", { timeout: 15_000 }, async () => {
		const directory = mkdtempSync(join(tmpdir(), "kimchi-no-terminal-pty-"))
		try {
			// pnpm can drop the executable bit from prebuilt helpers; source builds have no helper to chmod.
			const ptyEntry = nodeRequire.resolve("node-pty")
			const spawnHelper = join(
				dirname(dirname(ptyEntry)),
				"prebuilds",
				`${process.platform}-${process.arch}`,
				"spawn-helper",
			)
			if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755)
			const packageRoot = fileURLToPath(new URL("../../", import.meta.url))
			const helperUrl = JSON.stringify(new URL("./no-terminal-process.ts", import.meta.url).href)
			const fixture = join(directory, "fixture.mjs")
			writeFileSync(
				fixture,
				[
					'import { spawn } from "node:child_process"',
					`import { execFileNoTerminal, execFileSyncNoTerminal } from ${helperUrl}`,
					'const args = ["-c", "exec </dev/tty && echo opened"]',
					"const plain = await new Promise((resolve) => {",
					'	let stdout = ""',
					'const child = spawn("sh", args, { stdio: ["ignore", "pipe", "pipe"] })',
					'child.stdout.on("data", (chunk) => { stdout += chunk })',
					'child.on("close", (code) => resolve({ code, stdout }))',
					"})",
					'console.log("PLAIN_EXIT=" + plain.code)',
					'console.log("PLAIN_OUTPUT=" + plain.stdout.trim())',
					"const asyncFailed = await new Promise((resolve) => {",
					'execFileNoTerminal("sh", args, { encoding: "utf8" }, (error) => resolve(error !== null))',
					"})",
					'console.log("ASYNC_FAILED=" + Number(asyncFailed))',
					"let syncFailed = false",
					'try { execFileSyncNoTerminal("sh", args, {}) } catch { syncFailed = true }',
					'console.log("SYNC_FAILED=" + Number(syncFailed))',
				].join("\n"),
			)
			let output = ""
			const terminal = spawnPty(process.execPath, ["--import", "tsx", fixture], {
				name: "xterm-256color",
				cols: 80,
				rows: 24,
				cwd: packageRoot,
				env: process.env,
			})
			terminal.onData((chunk) => {
				output += chunk
			})
			const exited = new Promise<number>((resolve) => terminal.onExit(({ exitCode }) => resolve(exitCode)))
			expect(await exited).toBe(0)
			expect(output).toContain("PLAIN_EXIT=0")
			expect(output).toContain("PLAIN_OUTPUT=opened")
			expect(output).toContain("ASYNC_FAILED=1")
			expect(output).toContain("SYNC_FAILED=1")
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
})
