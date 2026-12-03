import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"

const runner = resolve(import.meta.dirname, "repeat-suite.js")

interface RunOptions {
	repeats: string
	noRetries?: string
	failPass?: number
}

function run({ repeats, noRetries, failPass }: RunOptions) {
	const directory = mkdtempSync(join(tmpdir(), "repeat-suite-"))
	const results = join(directory, "allure-results")
	const calls = join(directory, "calls.jsonl")
	const fixture = join(directory, "fixture.mjs")
	writeFileSync(
		fixture,
		`import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
appendFileSync(process.env.CALL_LOG, JSON.stringify({ pass: process.env.SUITE_PASS, retries: [process.env.VITEST_RETRY, process.env.TUI_RETRIES] }) + "\\n")
mkdirSync(process.env.ALLURE_RESULTS, { recursive: true })
const uuid = randomUUID()
writeFileSync(process.env.ALLURE_RESULTS + "/" + uuid + "-result.json", JSON.stringify({ uuid, labels: [] }))
process.exit(Number(process.env.FAIL_PASS) === Number(process.env.SUITE_PASS) ? 1 : 0)
`,
	)
	const result = spawnSync(process.execPath, [runner], {
		encoding: "utf8",
		env: {
			...process.env,
			SUITE_COMMAND: `${process.execPath} ${fixture}`,
			REPEATS: repeats,
			NO_RETRIES: noRetries ?? "",
			FAIL_PASS: String(failPass ?? 0),
			ALLURE_RESULTS: results,
			CALL_LOG: calls,
		},
	})
	const invocations = readFileSync(calls, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
	return { result, invocations, results }
}

describe("repeat-suite", () => {
	it("runs all passes, labels independent results, and fails after a failed pass", () => {
		const { result, invocations, results } = run({ repeats: "3", noRetries: "true", failPass: 2 })

		expect(result.status).toBe(1)
		expect(invocations).toEqual([
			{ pass: "1", retries: ["0", "0"] },
			{ pass: "2", retries: ["0", "0"] },
			{ pass: "3", retries: ["0", "0"] },
		])
		const files = readdirSync(results).filter((name) => name.endsWith("-result.json"))
		expect(files).toHaveLength(3)
		const passResults = files.map((name) => JSON.parse(readFileSync(join(results, name), "utf8")))
		expect(passResults.map((entry) => entry.labels).toSorted((a, b) => a[0].value.localeCompare(b[0].value))).toEqual([
			[{ name: "pass", value: "1" }],
			[{ name: "pass", value: "2" }],
			[{ name: "pass", value: "3" }],
		])
		expect(new Set(passResults.map((entry) => entry.uuid)).size).toBe(3)
	})

	it("preserves existing retry settings when no-retries is off", () => {
		const previousVitestRetry = process.env.VITEST_RETRY
		const previousTuiRetry = process.env.TUI_RETRIES
		process.env.VITEST_RETRY = "2"
		process.env.TUI_RETRIES = "2"
		try {
			const { result, invocations } = run({ repeats: "1" })
			expect(result.status).toBe(0)
			expect(invocations).toEqual([{ pass: "1", retries: ["2", "2"] }])
		} finally {
			if (previousVitestRetry === undefined) delete process.env.VITEST_RETRY
			else process.env.VITEST_RETRY = previousVitestRetry
			if (previousTuiRetry === undefined) delete process.env.TUI_RETRIES
			else process.env.TUI_RETRIES = previousTuiRetry
		}
	})

	it("leaves a single pass's root result byte-identical and unlabelled", () => {
		const { result, results } = run({ repeats: "1" })

		expect(result.status).toBe(0)
		const files = readdirSync(results)
		expect(files).toHaveLength(1)
		const contents = readFileSync(join(results, files[0]), "utf8")
		const entry = JSON.parse(contents)
		expect(entry.labels).toEqual([])
		expect(contents).toBe(JSON.stringify({ uuid: entry.uuid, labels: [] }))
	})

	it("does not fail a successful suite that writes no Allure results", () => {
		const directory = mkdtempSync(join(tmpdir(), "repeat-suite-no-results-"))
		const result = spawnSync(process.execPath, [runner], {
			encoding: "utf8",
			env: {
				...process.env,
				SUITE_COMMAND: "exit 0",
				REPEATS: "1",
				ALLURE_RESULTS: join(directory, "results"),
			},
		})

		expect(result.status).toBe(0)
	})

	it.each(["0", "51", "1.5", "nope"])("rejects invalid repeat count %s without running", (repeats) => {
		const directory = mkdtempSync(join(tmpdir(), "repeat-suite-invalid-"))
		const result = spawnSync(process.execPath, [runner], {
			encoding: "utf8",
			env: { ...process.env, SUITE_COMMAND: "exit 0", REPEATS: repeats, ALLURE_RESULTS: join(directory, "results") },
		})

		expect(result.status).toBe(1)
		expect(result.stderr).toContain("REPEATS must be an integer from 1 through 50")
	})
})
