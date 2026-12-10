import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))
const tsxLoader = pathToFileURL(require.resolve("tsx")).href
const configModule = pathToFileURL(join(repoRoot, "src/extensions/permissions/config.ts")).href

function runWorker(scriptPath: string, configPath: string, operation: string, startAt: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--import", tsxLoader, scriptPath, configPath, operation, String(startAt)], {
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
		})
		let stdout = ""
		let stderr = ""
		child.stdout.on("data", (chunk) => (stdout += chunk))
		child.stderr.on("data", (chunk) => (stderr += chunk))
		child.on("error", reject)
		child.on("exit", (code, signal) => {
			if (code === 0) return resolve()
			reject(new Error(`worker ${operation} exited with code ${code ?? signal}:\n${stdout}${stderr}`))
		})
	})
}

describe("permission config concurrent updates", () => {
	it("preserves concurrent rule additions and mode saves from separate processes", async () => {
		const directory = mkdtempSync(join(tmpdir(), "permission-config-concurrency-"))
		try {
			const configPath = join(directory, "permissions.json")
			const scriptPath = join(directory, "worker.mjs")
			writeFileSync(configPath, "{}\n")
			writeFileSync(
				scriptPath,
				`import { appendToConfig, saveDefaultMode } from ${JSON.stringify(configModule)}
					const [path, operation, startAt] = process.argv.slice(2)
					while (Date.now() < Number(startAt)) {}
					if (operation === "mode") {
						for (let index = 0; index < 25; index += 1) saveDefaultMode(path, index % 2 === 0 ? "auto" : "plan")
					} else {
						for (let index = 0; index < 50; index += 1) {
							appendToConfig(path, { allow: [\`read(\${operation}-\${index})\`] })
						}
					}
					`,
			)
			const startAt = Date.now() + 5000

			await Promise.all([
				runWorker(scriptPath, configPath, "mode", startAt),
				runWorker(scriptPath, configPath, "rules-a", startAt),
				runWorker(scriptPath, configPath, "rules-b", startAt),
			])

			const saved = JSON.parse(readFileSync(configPath, "utf-8"))
			expect(saved.allow).toHaveLength(100)
			expect(new Set(saved.allow).size).toBe(100)
			for (const worker of ["rules-a", "rules-b"]) {
				for (let index = 0; index < 50; index += 1) {
					expect(saved.allow).toContain(`read(${worker}-${index})`)
				}
			}
			expect(["auto", "plan"]).toContain(saved.defaultMode)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}, 30_000)
})
