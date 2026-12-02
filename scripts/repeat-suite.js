import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const repeats = Number(process.env.REPEATS ?? "1")
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 50) {
	process.stderr.write(`REPEATS must be an integer from 1 through 50, got: ${process.env.REPEATS}\n`)
	process.exit(1)
}

const command = process.env.SUITE_COMMAND
if (!command) {
	process.stderr.write("SUITE_COMMAND is required\n")
	process.exit(1)
}

const resultsRoot = process.env.ALLURE_RESULTS
let failed = false
for (let pass = 1; pass <= repeats; pass++) {
	process.stdout.write(`\n[repeat-suite] pass ${pass}/${repeats}\n`)
	const resultsDir = resultsRoot ? resolve(resultsRoot) : undefined
	const result = spawnSync(command, {
		shell: "/bin/bash",
		stdio: "inherit",
		env: {
			...process.env,
			...(resultsDir ? { ALLURE_RESULTS: resultsDir } : {}),
			...(process.env.NO_RETRIES === "true" ? { VITEST_RETRY: "0", TUI_RETRIES: "0" } : {}),
			SUITE_PASS: String(pass),
		},
	})
	if (result.error) process.stderr.write(`[repeat-suite] ${result.error.message}\n`)
	if (result.status !== 0) failed = true

	if (resultsDir && repeats > 1) {
		try {
			labelPassResults(resultsDir, pass)
		} catch (error) {
			failed = true
			const message = error instanceof Error ? error.message : String(error)
			process.stderr.write(`[repeat-suite] could not label pass ${pass} results: ${message}\n`)
		}
	}
}

process.exit(failed ? 1 : 0)

function labelPassResults(resultsDir, pass) {
	if (!existsSync(resultsDir)) return
	for (const entry of readdirSync(resultsDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith("-result.json")) continue
		const path = join(resultsDir, entry.name)
		const result = JSON.parse(readFileSync(path, "utf8"))
		if (result.labels?.some((label) => label.name === "pass")) continue
		result.labels = [...(result.labels ?? []), { name: "pass", value: String(pass) }]
		writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`)
	}
}
