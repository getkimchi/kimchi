import { type ChildProcess, spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url))
const CHILD_TIMEOUT_MS = 15_000
const OPEN_SCRIPT = `process.env.MEM0_TELEMETRY ??= "false";
const { MemoryVectorStore } = await import("mem0ai/oss");
new MemoryVectorStore({ dimension: 1024, dbPath: process.env.MEMORY_RACE_DB });
process.stdout.write("ok");`

const directories: string[] = []
const children = new Set<ChildProcess>()

afterEach(async () => {
	const pending = [...children]
	for (const child of pending) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
	await Promise.all(
		pending.map((child) =>
			child.exitCode !== null || child.signalCode !== null
				? Promise.resolve()
				: new Promise<void>((resolve) => child.once("close", () => resolve())),
		),
	)
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(dbPath: string): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("bun", ["-e", OPEN_SCRIPT], {
			cwd: REPO_ROOT,
			env: { ...process.env, MEMORY_RACE_DB: dbPath },
		})
		children.add(child)
		let stderr = ""
		let settled = false
		let watchdog: ReturnType<typeof setTimeout> | undefined
		const finish = (complete: () => void) => {
			if (settled) return
			settled = true
			if (watchdog !== undefined) clearTimeout(watchdog)
			complete()
		}
		watchdog = setTimeout(() => {
			child.kill("SIGKILL")
			finish(() => reject(new Error(`store open timed out after ${CHILD_TIMEOUT_MS}ms: ${stderr}`)))
		}, CHILD_TIMEOUT_MS)
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk)
		})
		child.once("error", (error) => {
			children.delete(child)
			finish(() => reject(new Error(`${stderr}${String(error)}`)))
		})
		child.once("close", (code) => {
			children.delete(child)
			finish(() => resolve({ code, stderr }))
		})
	})
}

describe("memory vector store concurrent open", () => {
	it("opens one fresh store from concurrent bun processes without SQLITE_BUSY", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kimchi-memory-store-race-"))
		directories.push(directory)
		for (let round = 0; round < 3; round++) {
			const dbPath = join(directory, `memory-${round}.db`)
			const results = await Promise.all(Array.from({ length: 3 }, () => openStore(dbPath)))
			for (const result of results) {
				expect(result.code, result.stderr).toBe(0)
				expect(result.stderr).not.toMatch(/SQLITE_BUSY|database is locked/)
			}
		}
	}, 60_000)
})
