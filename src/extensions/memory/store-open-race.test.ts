import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url))
const OPEN_SCRIPT = `import { MemoryVectorStore } from "mem0ai/oss";
new MemoryVectorStore({ dimension: 1024, dbPath: process.env.MEMORY_RACE_DB });
process.stdout.write("ok");`

const directories: string[] = []

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function openStore(dbPath: string): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn("bun", ["-e", OPEN_SCRIPT], {
			cwd: REPO_ROOT,
			env: { ...process.env, MEMORY_RACE_DB: dbPath },
		})
		let stderr = ""
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk)
		})
		child.once("error", (error) => resolve({ code: null, stderr: `${stderr}${String(error)}` }))
		child.once("close", (code) => resolve({ code, stderr }))
	})
}

describe("memory vector store concurrent open", () => {
	it("opens one fresh store from concurrent bun processes without SQLITE_BUSY", async () => {
		const directory = mkdtempSync(join(tmpdir(), "kimchi-memory-store-race-"))
		directories.push(directory)
		for (let round = 0; round < 3; round++) {
			const dbPath = join(directory, `memory-${round}.db`)
			const results = await Promise.all(Array.from({ length: 3 }, () => openStore(dbPath)))
			for (const result of results) expect(result.code, result.stderr).toBe(0)
		}
	}, 30_000)
})
