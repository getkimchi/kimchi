import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"

// Adapted from getkimchi/kimchi#2045: separate Kimchi processes writing the
// same permissions.json must not lose each other's updates.

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))
const tsxLoader = pathToFileURL(require.resolve("tsx")).href
const configModule = pathToFileURL(join(repoRoot, "src/extensions/permissions/config.ts")).href

function runWorker(scriptPath: string, agentDir: string, operation: string, startAt: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--import", tsxLoader, scriptPath, operation, String(startAt)], {
			cwd: repoRoot,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
			stdio: ["ignore", "pipe", "pipe"],
		})
		let output = ""
		child.stdout.on("data", (chunk) => {
			output += chunk
		})
		child.stderr.on("data", (chunk) => {
			output += chunk
		})
		child.on("error", reject)
		child.on("exit", (code, signal) => {
			if (code === 0) return resolve()
			reject(new Error(`worker ${operation} exited with ${code ?? signal}:\n${output}`))
		})
	})
}

describe("permission config writes across processes", () => {
	it("keeps every rule and mode save from concurrent processes", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "permission-config-concurrency-"))
		try {
			const configPath = join(agentDir, "permissions.json")
			const scriptPath = join(agentDir, "worker.mjs")
			writeFileSync(configPath, "{}\n")
			writeFileSync(
				scriptPath,
				`import { appendToConfig, userConfigPath, writeDefaultModeToUserConfig } from ${JSON.stringify(configModule)}
const [operation, startAt] = process.argv.slice(2)
while (Date.now() < Number(startAt)) {}
if (operation === "mode") {
	for (let index = 0; index < 25; index += 1) {
		const result = await writeDefaultModeToUserConfig(index % 2 === 0 ? "auto" : "plan")
		if (!result.written) throw new Error(result.error)
	}
} else {
	for (let index = 0; index < 50; index += 1) {
		await appendToConfig(userConfigPath(), { allow: [\`read(\${operation}-\${index})\`] })
	}
}
`,
			)
			const startAt = Date.now() + 5000

			await Promise.all([
				runWorker(scriptPath, agentDir, "mode", startAt),
				runWorker(scriptPath, agentDir, "rules-a", startAt),
				runWorker(scriptPath, agentDir, "rules-b", startAt),
			])

			const saved = JSON.parse(readFileSync(configPath, "utf-8"))
			expect(saved.allow).toHaveLength(100)
			for (const worker of ["rules-a", "rules-b"]) {
				for (let index = 0; index < 50; index += 1) expect(saved.allow).toContain(`read(${worker}-${index})`)
			}
			// The mode worker's last save (index 24) wins.
			expect(saved.defaultMode).toBe("auto")
		} finally {
			rmSync(agentDir, { recursive: true, force: true })
		}
	}, 30_000)
})
