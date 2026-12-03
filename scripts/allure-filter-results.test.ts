import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { writeTuiAllureResult } from "./tui-allure-results.js"

const { filterResults } = await import(new URL("./allure-filter-results.js", import.meta.url).href)
const scriptPath = fileURLToPath(new URL("./allure-filter-results.js", import.meta.url))
const roots: string[] = []

interface AllureResult {
	fullName: string
	status: string
	statusDetails: { flaky: boolean }
	attachments: { source: string }[]
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("Allure signal-only filtering", () => {
	it("filters native Vitest results through the CLI and reports kept and removed counts", () => {
		const root = fixtureRoot()
		writeResult(root, "pass", { status: "passed", labels: [{ name: "framework", value: "vitest" }] })
		writeResult(root, "retry", {
			status: "passed",
			statusDetails: { flaky: true, message: "passed after 1 failed attempt" },
		})
		writeResult(root, "skip", { status: "skipped" })
		writeResult(root, "flaky-skip", { status: "skipped", statusDetails: { flaky: true } })
		writeResult(root, "fail", { status: "failed" })
		writeResult(root, "broken", { status: "broken" })

		const filtered = spawnSync(process.execPath, [scriptPath, root], { encoding: "utf8" })

		expect(filtered.status).toBe(0)
		expect(filtered.stdout).toContain("kept 4")
		expect(filtered.stdout).toContain("removed 2")
		expect(resultNames(root)).toEqual([
			"broken-result.json",
			"fail-result.json",
			"flaky-skip-result.json",
			"retry-result.json",
		])
	})

	it("keeps a retry-recovered TUI result and its log while removing a plain TUI pass", () => {
		const root = fixtureRoot()
		const resultsDir = join(root, "allure-results")
		const failLog = join(root, "retry.tui-e2e.log")
		writeFileSync(failLog, "first attempt failed\n")
		writeTuiAllureResult({ resultsDir, stem: "plain-pass", exitCode: 0, start: 1, stop: 2 })
		writeTuiAllureResult({
			resultsDir,
			stem: "retry-recovered",
			exitCode: 0,
			start: 3,
			stop: 4,
			failLogPaths: [failLog],
			flakyCount: 1,
		})

		expect(filterResults(resultsDir)).toEqual({ kept: 1, removed: 1 })
		const [result] = readResults(resultsDir)
		expect(result.fullName).toBe("tests/e2e/tui/retry-recovered.test.ts")
		expect(result.statusDetails.flaky).toBe(true)
		expect(readFileSync(join(resultsDir, result.attachments[0].source), "utf8")).toBe("first attempt failed\n")
	})

	it("keeps a failed TUI result and its failure attachment", () => {
		const root = fixtureRoot()
		const resultsDir = join(root, "allure-results")
		const failLog = join(root, "failed.tui-e2e.log")
		writeFileSync(failLog, "## Error\n\nexpected terminal output\n")
		writeTuiAllureResult({
			resultsDir,
			stem: "still-failing",
			exitCode: 1,
			start: 1,
			stop: 2,
			failLogPaths: [failLog],
		})

		expect(filterResults(resultsDir)).toEqual({ kept: 1, removed: 0 })
		const [result] = readResults(resultsDir)
		expect(result.status).toBe("failed")
		expect(existsSync(join(resultsDir, result.attachments[0].source))).toBe(true)
	})

	it("deletes only unreferenced attachments and containers", () => {
		const root = fixtureRoot()
		writeResult(root, "removed", {
			status: "passed",
			attachments: [{ source: "pass-only-attachment.log" }, { source: "shared-attachment.log" }],
		})
		writeResult(root, "kept", {
			status: "failed",
			attachments: [{ source: "shared-attachment.log" }, { source: "failure-attachment.log" }],
		})
		for (const source of [
			"pass-only-attachment.log",
			"shared-attachment.log",
			"failure-attachment.log",
			"removed-container-attachment.log",
			"shared-container-attachment.log",
		]) {
			writeFileSync(join(root, source), source)
		}
		writeJson(root, "removed-container.json", {
			uuid: "removed-container",
			children: ["removed"],
			befores: [{ attachments: [{ source: "removed-container-attachment.log" }] }],
		})
		writeJson(root, "shared-container.json", {
			uuid: "shared-container",
			children: ["removed", "kept"],
			afters: [{ steps: [{ attachments: [{ source: "shared-container-attachment.log" }] }] }],
		})

		expect(filterResults(root)).toEqual({ kept: 1, removed: 1 })
		expect(resultNames(root)).toEqual(["kept-result.json"])
		expect(existsSync(join(root, "removed-container.json"))).toBe(false)
		expect(readContainer(root, "shared-container.json").children).toEqual(["kept"])
		expect(existsSync(join(root, "pass-only-attachment.log"))).toBe(false)
		expect(existsSync(join(root, "removed-container-attachment.log"))).toBe(false)
		expect(existsSync(join(root, "shared-attachment.log"))).toBe(true)
		expect(existsSync(join(root, "failure-attachment.log"))).toBe(true)
		expect(existsSync(join(root, "shared-container-attachment.log"))).toBe(true)
	})
})

describe("Allure signal-only filtering errors", () => {
	it("rejects malformed result JSON before deleting any results", () => {
		const root = fixtureRoot()
		writeResult(root, "pass", { status: "passed" })
		writeFileSync(join(root, "invalid-result.json"), "{not json")

		expect(() => filterResults(root)).toThrow(/invalid-result\.json/)
		expect(existsSync(join(root, "pass-result.json"))).toBe(true)
	})

	it("rejects a missing results directory", () => {
		const root = join(fixtureRoot(), "missing")
		expect(() => filterResults(root)).toThrow()
	})
})

function fixtureRoot() {
	const root = mkdtempSync(join(tmpdir(), "kimchi-allure-filter-"))
	roots.push(root)
	return root
}

function writeResult(root: string, uuid: string, overrides: Record<string, unknown>) {
	writeJson(root, `${uuid}-result.json`, { uuid, fullName: `${uuid} test`, ...overrides })
}

function writeJson(root: string, name: string, value: unknown) {
	writeFileSync(join(root, name), `${JSON.stringify(value, null, 2)}\n`)
}

function readResult(root: string, name: string): AllureResult {
	return JSON.parse(readFileSync(join(root, name), "utf8")) as AllureResult
}

function readContainer(root: string, name: string): { children: string[] } {
	return JSON.parse(readFileSync(join(root, name), "utf8")) as { children: string[] }
}

function readResults(root: string): AllureResult[] {
	return resultNames(root).map((name) => readResult(root, name))
}

function resultNames(root: string) {
	return readdirSync(root)
		.filter((name) => name.endsWith("-result.json"))
		.sort()
}
