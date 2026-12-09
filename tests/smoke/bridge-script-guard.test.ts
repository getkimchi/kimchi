import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type FakeOpenAiServer, startFakeOpenAiServer } from "../e2e/tui/support/fake-openai-server.js"
import { writeKimchiConfig } from "./print-config.js"

const BINARY_PATH = resolve("dist/bin/kimchi")
const PACKAGE_DIR = resolve("dist/share/kimchi")
const STAND_IN_MARKER = "bridge stand-in ran"

describe("bridge script guard", () => {
	let tempRoot: string
	let homeDir: string
	let scriptPath: string
	let fake: FakeOpenAiServer

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "kimchi-bridge-script-guard-"))
		homeDir = join(tempRoot, "home")
		scriptPath = join(homeDir, ".local", "share", "kimchi-bridge", "releases", "v0", "lib", "kimchi-bridge.mjs")
		mkdirSync(join(scriptPath, ".."), { recursive: true })
		writeFileSync(scriptPath, `process.stdout.write(${JSON.stringify(`${STAND_IN_MARKER}\n`)})\n`)
		fake = await startFakeOpenAiServer({ responses: [] })
		writeKimchiConfig(homeDir, fake.baseUrl)
	})

	afterEach(async () => {
		await fake.stop()
		rmSync(tempRoot, { recursive: true, force: true })
	})

	it("refuses a bridge script before starting an agent session", async () => {
		const result = await runBridgeScript({ homeDir, tempRoot, scriptPath, timeoutMs: 5_000 })
		const failure = failureDetails(result)

		expect(result.error, failure).toBeUndefined()
		expect(result.timedOut, failure).toBe(false)
		expect(result.status, failure).toBe(2)
		expect(result.stdout, failure).toBe("")
		expect(result.stderr, failure).toBe("")
		expect(listSessionFiles(homeDir), failure).toEqual([])
		expect(fake.requests, failure).toEqual([])
	})

	it("runs the same stand-in script through the embedded runtime", async () => {
		const result = await runBridgeScript({
			homeDir,
			tempRoot,
			scriptPath,
			timeoutMs: 5_000,
			bunBeBun: true,
		})
		const failure = failureDetails(result)

		expect(result.error, failure).toBeUndefined()
		expect(result.timedOut, failure).toBe(false)
		expect(result.status, failure).toBe(0)
		expect(result.stdout, failure).toBe(`${STAND_IN_MARKER}\n`)
		expect(listSessionFiles(homeDir), failure).toEqual([])
		expect(fake.requests, failure).toEqual([])
	})

	it("refuses a release script under a custom prefix", async () => {
		scriptPath = join(tempRoot, "opt", "kb", "releases", "v0", "lib", "kimchi-bridge.mjs")
		mkdirSync(join(scriptPath, ".."), { recursive: true })
		writeFileSync(scriptPath, `process.stdout.write(${JSON.stringify(`${STAND_IN_MARKER}\n`)})\n`)
		const result = await runBridgeScript({ homeDir, tempRoot, scriptPath, timeoutMs: 5_000 })
		const failure = failureDetails(result)

		expect(result.error, failure).toBeUndefined()
		expect(result.timedOut, failure).toBe(false)
		expect(result.status, failure).toBe(2)
		expect(result.stdout, failure).toBe("")
		expect(result.stderr, failure).toBe("")
		expect(listSessionFiles(homeDir), failure).toEqual([])
		expect(fake.requests, failure).toEqual([])
	})
})

type BridgeScriptResult = {
	error?: Error
	status: number | null
	signal: NodeJS.Signals | null
	stdout: string
	stderr: string
	timedOut: boolean
}

function runBridgeScript(opts: {
	homeDir: string
	tempRoot: string
	scriptPath: string
	timeoutMs: number
	bunBeBun?: boolean
}): Promise<BridgeScriptResult> {
	return new Promise((resolvePromise) => {
		const child = spawn(BINARY_PATH, [opts.scriptPath, "gateway", "run"], {
			cwd: opts.tempRoot,
			env: {
				...binaryEnv(opts.homeDir),
				...(opts.bunBeBun ? { BUN_BE_BUN: "1" } : {}),
			},
		})
		let stdout = ""
		let stderr = ""
		let timedOut = false
		child.stdout.setEncoding("utf-8").on("data", (chunk) => (stdout += chunk))
		child.stderr.setEncoding("utf-8").on("data", (chunk) => (stderr += chunk))
		child.stdin.end()
		const timeout = setTimeout(() => {
			timedOut = true
			child.kill("SIGKILL")
		}, opts.timeoutMs)
		child.once("error", (error) => {
			clearTimeout(timeout)
			resolvePromise({ error, status: null, signal: null, stdout, stderr, timedOut })
		})
		// "close" fires after the output streams have ended, so nothing printed is missed.
		child.once("close", (status, signal) => {
			clearTimeout(timeout)
			resolvePromise({ status, signal, stdout, stderr, timedOut })
		})
	})
}

function binaryEnv(homeDir: string): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: homeDir,
		USERPROFILE: homeDir,
		PI_PACKAGE_DIR: PACKAGE_DIR,
		KIMCHI_API_KEY: "fake",
		KIMCHI_TELEMETRY_ENABLED: "0",
	}
}

function failureDetails(result: BridgeScriptResult): string {
	return `error=${result.error?.message ?? "none"} timedOut=${result.timedOut} signal=${result.signal ?? "none"} code=${result.status}\nstdout=${result.stdout}\nstderr=${result.stderr}`
}

function listSessionFiles(dir: string): string[] {
	if (!existsSync(dir)) return []

	const files: string[] = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) files.push(...listSessionFiles(path))
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path)
	}
	return files
}
