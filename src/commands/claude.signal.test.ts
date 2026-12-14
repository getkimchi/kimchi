import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function checkSignalCleanup(signal: NodeJS.Signals): Promise<void> {
	const scratch = mkdtempSync(join(tmpdir(), "kimchi-claude-signal-test-"))
	const homeDir = join(scratch, "home")
	const recordPath = join(scratch, "launch.json")
	const fixturePath = join(scratch, "fixture.mjs")
	let wrapper: ChildProcess | undefined
	let childPid: number | undefined
	let settingsDir: string | undefined
	let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined
	let stderr = ""

	try {
		mkdirSync(join(homeDir, ".claude"), { recursive: true })
		writeFileSync(
			join(homeDir, ".claude", "settings.json"),
			JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: "X-API-Key: test-key" } }),
		)
		writeFileSync(
			join(scratch, "claude"),
			`#!/usr/bin/env node
const fs = require("node:fs")
const index = process.argv.indexOf("--settings")
if (index < 0 || !process.argv[index + 1]) throw new Error("missing generated settings")
fs.writeFileSync(process.env.CLAUDE_RECORD, JSON.stringify({ settingsPath: process.argv[index + 1], pid: process.pid }))
setInterval(() => {}, 1000)
`,
		)
		chmodSync(join(scratch, "claude"), 0o755)
		writeFileSync(
			fixturePath,
			`import { setAvailableModels } from ${JSON.stringify(
				pathToFileURL(join(repoRoot, "src", "startup-context.ts")).href,
			)}
import { runClaude } from ${JSON.stringify(pathToFileURL(join(repoRoot, "src", "commands", "claude.ts")).href)}
setAvailableModels([{ id: "test-model" }])
process.exitCode = await runClaude([])
`,
		)

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${scratch}:${process.env.PATH ?? ""}`,
			HOME: homeDir,
			KIMCHI_API_KEY: "test-key",
			CLAUDE_RECORD: recordPath,
		}
		env.CLAUDE_CONFIG_DIR = undefined
		env.KIMCHI_CODING_AGENT_DIR = undefined
		const tsxLoader = pathToFileURL(join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href
		wrapper = spawn(process.execPath, ["--import", tsxLoader, fixturePath], {
			cwd: scratch,
			env,
			stdio: ["ignore", "ignore", "pipe"],
		})
		wrapper.stderr?.on("data", (chunk) => {
			stderr += String(chunk)
		})
		const exitPromise = new Promise<void>((resolve) => {
			wrapper?.once("exit", (code, childSignal) => {
				exited = { code, signal: childSignal }
				resolve()
			})
		})

		const deadline = Date.now() + 15_000
		while (!existsSync(recordPath) && Date.now() < deadline) {
			if (exited) throw new Error(`launcher exited before starting Claude: ${JSON.stringify(exited)}\n${stderr}`)
			await delay(25)
		}
		if (!existsSync(recordPath)) throw new Error(`timed out waiting for Claude launch\n${stderr}`)
		const record = JSON.parse(readFileSync(recordPath, "utf8")) as { settingsPath: string; pid: number }
		childPid = record.pid
		settingsDir = dirname(record.settingsPath)
		expect(existsSync(record.settingsPath)).toBe(true)

		expect(wrapper.kill(signal)).toBe(true)
		const exitDeadline = Date.now() + 15_000
		while (!exited && Date.now() < exitDeadline) await delay(25)
		if (!exited) throw new Error(`launcher did not exit after ${signal}\n${stderr}`)
		await exitPromise
		expect(existsSync(record.settingsPath)).toBe(false)
		expect(existsSync(settingsDir)).toBe(false)
	} finally {
		if (wrapper && !exited) wrapper.kill("SIGKILL")
		if (childPid) {
			try {
				process.kill(childPid, "SIGKILL")
			} catch {
				// The fake Claude process already exited.
			}
		}
		if (settingsDir) rmSync(settingsDir, { recursive: true, force: true })
		rmSync(scratch, { recursive: true, force: true })
	}
}

describe.skipIf(process.platform === "win32")("runClaude signal cleanup", () => {
	it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("removes temporary credentials after %s", async (signal) => {
		await checkSignalCleanup(signal)
	}, 20_000)
})
