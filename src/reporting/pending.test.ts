import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { appendPending, clearPending, MAX_PENDING, type PendingEntry, takePending } from "./pending.js"
import type { ProblemRecord } from "./record.js"

const NOW = Date.parse("2026-01-08T00:00:00.000Z")
const FILE_UUID = "00000000-0000-4000-8000-000000000001"
const directories: string[] = []

function fixture(): { root: string; dir: string } {
	const root = mkdtempSync(join(tmpdir(), "reporting-pending-"))
	directories.push(root)
	return { root, dir: join(root, "pending-reports") }
}

function record(attempts = 1, at = new Date(NOW).toISOString()): ProblemRecord {
	return {
		v: 1,
		at,
		site: "model_request",
		reason: "provider_5xx",
		class: "handled",
		values: { attempts },
	}
}

function entry(attempts = 1, account = "AccountA", at?: string): PendingEntry {
	return { account, record: record(attempts, at) }
}

function reportFile(dir: string, name = `${NOW}-1-${FILE_UUID}.json`): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	return join(dir, name)
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("pending reports", () => {
	it("appends valid entries and takes them through an exclusive claim", () => {
		const { root, dir } = fixture()
		appendPending(dir, [entry(1), entry(2)], NOW)
		const files = readdirSync(dir)
		expect(files).toHaveLength(1)
		expect(JSON.parse(readFileSync(join(dir, files[0]), "utf-8"))).toEqual({
			v: 1,
			reports: [
				{ account: "AccountA", report: record(1) },
				{ account: "AccountA", report: record(2) },
			],
		})
		expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600)
		expect(statSync(dir).mode & 0o777).toBe(0o700)
		expect(takePending(dir, NOW)).toEqual([entry(1), entry(2)])
		expect(readdirSync(dir)).toEqual([])
		expect(takePending(dir, NOW)).toEqual([])
		expect(existsSync(join(root, "pending-reports.json"))).toBe(false)
	})

	it("does not write when there are no records", () => {
		const { dir } = fixture()
		appendPending(dir, [], NOW)
		expect(existsSync(dir)).toBe(false)
	})

	it("drops entries with missing or invalid accounts", () => {
		const { dir } = fixture()
		const path = reportFile(dir)
		writeFileSync(
			path,
			JSON.stringify({
				v: 1,
				reports: [
					{ report: record(1) },
					{ account: "not-an-account-hash", report: record(2) },
					{ account: "A".repeat(129), report: record(3) },
					{ account: "", report: record(4) },
				],
			}),
		)
		expect(takePending(dir, NOW)).toEqual([entry(4, "")])
		expect(existsSync(path)).toBe(false)
	})

	it("removes expired and far-future records", () => {
		const { dir } = fixture()
		appendPending(
			dir,
			[
				entry(1, "A", new Date(NOW - 7 * 24 * 60 * 60 * 1000 - 1).toISOString()),
				entry(2, "A", new Date(NOW + 24 * 60 * 60 * 1000 + 1).toISOString()),
				entry(3),
			],
			NOW,
		)
		expect(takePending(dir, NOW)).toEqual([entry(3)])
	})

	it(`keeps the newest ${MAX_PENDING} records per append`, () => {
		const { dir } = fixture()
		appendPending(
			dir,
			Array.from({ length: 25 }, (_, index) => entry(index + 1)),
			NOW,
		)
		expect(takePending(dir, NOW).map((item) => item.record.values.attempts)).toEqual(
			Array.from({ length: MAX_PENDING }, (_, index) => index + 6),
		)
	})

	it(`keeps only the newest ${MAX_PENDING} report files`, () => {
		const { dir } = fixture()
		for (let index = 0; index <= MAX_PENDING; index++) {
			appendPending(dir, [entry(index + 1)], NOW + index)
		}
		expect(readdirSync(dir)).toHaveLength(MAX_PENDING)
		expect(takePending(dir, NOW + MAX_PENDING).map((item) => item.record.values.attempts)).toEqual(
			Array.from({ length: MAX_PENDING }, (_, index) => index + 2),
		)
	})

	it("deletes an oversized report file without parsing it", () => {
		const { dir } = fixture()
		const path = reportFile(dir)
		writeFileSync(path, "x".repeat(256 * 1024 + 1))
		expect(takePending(dir, NOW)).toEqual([])
		expect(existsSync(path)).toBe(false)
	})

	it("always removes a claimed malformed file", () => {
		const { dir } = fixture()
		writeFileSync(reportFile(dir), "not json")
		expect(takePending(dir, NOW)).toEqual([])
		expect(readdirSync(dir)).toEqual([])
	})

	it("removes abandoned claims older than one hour", () => {
		const { dir } = fixture()
		const claim = reportFile(dir, `${NOW - 60 * 60 * 1000 - 1}-1-${FILE_UUID}.json.claim`)
		writeFileSync(claim, "not json")
		expect(takePending(dir, NOW)).toEqual([])
		expect(existsSync(claim)).toBe(false)
	})

	it("clearPending leaves unknown files and their folder alone", () => {
		const { dir } = fixture()
		appendPending(dir, [entry()], NOW)
		const unknown = join(dir, "keep.txt")
		writeFileSync(unknown, "unrelated")
		clearPending(dir)
		expect(readdirSync(dir)).toEqual(["keep.txt"])
		expect(readFileSync(unknown, "utf8")).toBe("unrelated")
	})

	it("never throws on missing files or storage failures", () => {
		const { root, dir } = fixture()
		expect(() => clearPending(dir)).not.toThrow()
		expect(() => appendPending(root, [entry()], NOW)).not.toThrow()
		expect(() => takePending(root, NOW)).not.toThrow()
	})

	it("keeps reports appended concurrently by ten processes", async () => {
		const { dir } = fixture()
		const tsxCli = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url))
		const moduleUrl = new URL("./pending.ts", import.meta.url).href
		const source = `import { appendPending } from ${JSON.stringify(moduleUrl)};
const dir = process.argv[1];
const attempts = Number(process.argv[2]);
appendPending(dir, [{ account: "ChildAccount", record: { v: 1, at: ${JSON.stringify(new Date(NOW).toISOString())}, site: "model_request", reason: "provider_5xx", class: "handled", values: { attempts } } }], ${NOW});`
		const writers = Array.from({ length: 10 }, (_, index) => {
			const child = spawn(process.execPath, [tsxCli, "-e", source, dir, String(index + 1)], {
				stdio: ["ignore", "pipe", "pipe"],
			})
			let stderr = ""
			child.stderr.setEncoding("utf8")
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk
			})
			return new Promise<void>((resolve, reject) => {
				child.once("error", reject)
				child.once("close", (code) => {
					if (code === 0) resolve()
					else reject(new Error(`pending writer ${index + 1} exited ${code}: ${stderr}`))
				})
			})
		})
		await Promise.all(writers)

		expect(readdirSync(dir)).toHaveLength(10)
		const taken = takePending(dir, NOW)
		expect(taken.map((item) => item.account)).toEqual(Array.from({ length: 10 }, () => "ChildAccount"))
		expect(taken.map((item) => item.record.values.attempts).sort((a, b) => Number(a) - Number(b))).toEqual(
			Array.from({ length: 10 }, (_, index) => index + 1),
		)
	}, 20_000)
})
