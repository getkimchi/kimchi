import { spawn } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { appendPending, MAX_PENDING, type PendingEntry, takePending } from "./pending.js"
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

function writeEntries(path: string, entries: readonly PendingEntry[]): void {
	writeFileSync(
		path,
		JSON.stringify({ v: 1, reports: entries.map((item) => ({ account: item.account, report: item.record })) }),
	)
}

function readEntriesForTest(path: string): PendingEntry[] {
	const stored = JSON.parse(readFileSync(path, "utf8")) as {
		reports: Array<{ account: string; report: ProblemRecord }>
	}
	return stored.reports.map((item) => ({ account: item.account, record: item.report }))
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("pending reports", () => {
	it("round-trips repeat values and session facts", () => {
		const { dir } = fixture()
		const repeated: ProblemRecord = {
			...record(3),
			reason: "bad_request",
			repeatCount: 2,
			values: { attempts: 3, retryable: false, provider: "kimchi-dev", model: "kimi-k3.1-pro" },
			session: { model: "kimi-k3.1-pro", thinkingLevel: "high", turnCount: 4 },
		}
		appendPending(dir, [{ account: "AccountA", record: repeated }], NOW)
		const taken = takePending(dir, "AccountA", NOW)
		expect(taken.entries).toEqual([{ account: "AccountA", record: repeated }])
		taken.done(true)
	})

	it("claims files until delivery is confirmed", () => {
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

		const taken = takePending(dir, "AccountA", NOW)
		expect(taken.entries).toEqual([entry(1), entry(2)])
		expect(readdirSync(dir)).toEqual([`${files[0]}.${NOW}.claim`])
		taken.done(true)
		expect(readdirSync(dir)).toEqual([])
		expect(existsSync(join(root, "pending-reports.json"))).toBe(false)
	})

	it("uses the claim time rather than the waiting file time for its lease", () => {
		const { dir } = fixture()
		const twoHoursAgo = NOW - 2 * 60 * 60 * 1000
		const original = reportFile(dir, `${twoHoursAgo}-1-${FILE_UUID}.json`)
		writeEntries(original, [entry(1)])
		utimesSync(original, new Date(twoHoursAgo), new Date(twoHoursAgo))

		const first = takePending(dir, "AccountA", NOW)
		const second = takePending(dir, "AccountA", NOW)
		expect(first.entries).toEqual([entry(1)])
		expect(second.entries).toEqual([])

		const abandoned = takePending(dir, "AccountA", NOW + 11 * 60 * 1000)
		expect(abandoned.entries).toEqual([entry(1)])
		first.done(false)
		second.done(false)
		abandoned.done(true)
	})

	it("does not delete reports beyond the delivery batch limit", () => {
		const { dir } = fixture()
		for (let batch = 0; batch < 3; batch++) {
			const path = reportFile(dir, `${NOW + batch}-1-${FILE_UUID}.json`)
			writeEntries(
				path,
				Array.from({ length: MAX_PENDING }, (_, index) => entry(batch * MAX_PENDING + index + 1)),
			)
		}

		const first = takePending(dir, "AccountA", NOW + 3)
		expect(first.entries).toHaveLength(MAX_PENDING)
		first.done(true)
		const remaining = readdirSync(dir)
		expect(remaining).toHaveLength(2)
		expect(remaining.flatMap((name) => readEntriesForTest(join(dir, name)))).toHaveLength(40)

		const second = takePending(dir, "AccountA", NOW + 3)
		expect(second.entries).toHaveLength(MAX_PENDING)
		second.done(true)
	})

	it("restores claims after an unconfirmed delivery", () => {
		const { dir } = fixture()
		appendPending(dir, [entry(1)], NOW)
		const first = takePending(dir, "AccountA", NOW)
		first.done(false)
		const restored = readdirSync(dir)
		expect(restored).toHaveLength(1)
		expect(restored[0]).toMatch(/\.json$/)
		const second = takePending(dir, "AccountA", NOW)
		expect(second.entries).toEqual([entry(1)])
		second.done(true)
		expect(readdirSync(dir)).toEqual([])
	})

	it("writes other accounts back at once without duplicating them on rollback", () => {
		const { dir } = fixture()
		appendPending(dir, [entry(1), entry(2, "AccountB"), entry(3)], NOW)
		const own = takePending(dir, "AccountA", NOW)
		expect(own.entries.map((item) => item.record.values.attempts)).toEqual([1, 3])
		const other = takePending(dir, "AccountB", NOW)
		expect(other.entries).toEqual([entry(2, "AccountB")])
		other.done(true)
		own.done(false)

		const ownAgain = takePending(dir, "AccountA", NOW)
		expect(ownAgain.entries.map((item) => item.record.values.attempts)).toEqual([1, 3])
		ownAgain.done(true)
		expect(takePending(dir, "AccountB", NOW).entries).toEqual([])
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
		const taken = takePending(dir, "", NOW)
		expect(taken.entries).toEqual([entry(4, "")])
		taken.done(true)
		expect(existsSync(path)).toBe(false)
	})

	it("delivers signed-out reports to any account only when anonymous reports are included", () => {
		const { dir } = fixture()
		appendPending(dir, [entry(1, ""), entry(2, "AccountC")], NOW)

		const standard = takePending(dir, "AccountA", NOW)
		expect(standard.entries).toEqual([])
		standard.done(true)
		expect(readdirSync(dir)).toHaveLength(1)

		const anonymous = takePending(dir, "AccountA", NOW, { anonymous: true })
		expect(anonymous.entries).toEqual([entry(1, "")])
		anonymous.done(true)
		expect(readdirSync(dir)).toHaveLength(1)

		const other = takePending(dir, "AccountA", NOW, { anonymous: true })
		expect(other.entries).toEqual([])
		other.done(true)
		const thirdAccount = takePending(dir, "AccountC", NOW)
		expect(thirdAccount.entries).toEqual([entry(2, "AccountC")])
		thirdAccount.done(true)
	})

	it("removes expired and far-future records", () => {
		const { dir } = fixture()
		appendPending(
			dir,
			[
				entry(1, "AccountA", new Date(NOW - 7 * 24 * 60 * 60 * 1000 - 1).toISOString()),
				entry(2, "AccountA", new Date(NOW + 24 * 60 * 60 * 1000 + 1).toISOString()),
				entry(3),
			],
			NOW,
		)
		const taken = takePending(dir, "AccountA", NOW)
		expect(taken.entries).toEqual([entry(3)])
		taken.done(true)
	})

	it("expires every old report file, including claims", () => {
		const { dir } = fixture()
		const old = NOW - 7 * 24 * 60 * 60 * 1000 - 1
		const path = reportFile(dir, `${old}-1-${FILE_UUID}.json.claim`)
		writeEntries(path, [entry(1, "AccountA", new Date(old).toISOString())])
		expect(takePending(dir, "AccountA", NOW).entries).toEqual([])
		expect(existsSync(path)).toBe(false)
	})

	it(`keeps the newest ${MAX_PENDING} records per append`, () => {
		const { dir } = fixture()
		appendPending(
			dir,
			Array.from({ length: 25 }, (_, index) => entry(index + 1)),
			NOW,
		)
		const taken = takePending(dir, "AccountA", NOW)
		expect(taken.entries.map((item) => item.record.values.attempts)).toEqual(
			Array.from({ length: MAX_PENDING }, (_, index) => index + 6),
		)
		taken.done(true)
	})

	it(`applies the ${MAX_PENDING}-record limit per account after filtering`, () => {
		const { dir } = fixture()
		appendPending(
			dir,
			Array.from({ length: 20 }, (_, index) => entry(index + 1)),
			NOW,
		)
		appendPending(dir, [...Array.from({ length: 5 }, (_, index) => entry(index + 21)), entry(99, "AccountB")], NOW + 1)
		const taken = takePending(dir, "AccountA", NOW + 1)
		expect(taken.entries.map((item) => item.record.values.attempts)).toEqual(
			Array.from({ length: 20 }, (_, index) => index + 6),
		)
		taken.done(true)
		const other = takePending(dir, "AccountB", NOW + 1)
		expect(other.entries).toEqual([entry(99, "AccountB")])
		other.done(true)
	})

	it(`keeps only the newest ${MAX_PENDING} report files`, () => {
		const { dir } = fixture()
		for (let index = 0; index <= MAX_PENDING; index++) appendPending(dir, [entry(index + 1)], NOW + index)
		expect(readdirSync(dir)).toHaveLength(MAX_PENDING)
		const taken = takePending(dir, "AccountA", NOW + MAX_PENDING)
		expect(taken.entries.map((item) => item.record.values.attempts)).toEqual(
			Array.from({ length: MAX_PENDING }, (_, index) => index + 2),
		)
		taken.done(true)
	})

	it("includes claims in the report-file limit", () => {
		const { dir } = fixture()
		for (let index = 0; index < MAX_PENDING; index++) appendPending(dir, [entry(index + 1)], NOW + index)
		writeEntries(reportFile(dir, `${NOW - 1}-1-${FILE_UUID}.json.${NOW + MAX_PENDING}.claim`), [entry(99, "AccountB")])
		const taken = takePending(dir, "AccountA", NOW + MAX_PENDING)
		expect(readdirSync(dir)).toHaveLength(MAX_PENDING)
		expect(taken.entries).toHaveLength(MAX_PENDING)
		taken.done(true)
	})

	it("deletes malformed and oversized files when their claims are confirmed", () => {
		const { dir } = fixture()
		writeFileSync(reportFile(dir), "x".repeat(256 * 1024 + 1))
		const oversized = takePending(dir, "AccountA", NOW)
		expect(oversized.entries).toEqual([])
		oversized.done(true)
		expect(readdirSync(dir)).toEqual([])

		writeFileSync(reportFile(dir), "not json")
		const malformed = takePending(dir, "AccountA", NOW)
		expect(malformed.entries).toEqual([])
		malformed.done(true)
		expect(readdirSync(dir)).toEqual([])
	})

	it("restores a claim abandoned for over ten minutes instead of deleting it", () => {
		const { dir } = fixture()
		const abandonedAt = NOW - 10 * 60 * 1000 - 1
		const claim = reportFile(dir, `${abandonedAt}-1-${FILE_UUID}.json.${abandonedAt}.claim`)
		writeEntries(claim, [entry(1)])
		const taken = takePending(dir, "AccountA", NOW)
		expect(taken.entries).toEqual([entry(1)])
		taken.done(true)
		expect(existsSync(claim)).toBe(false)
	})

	it("leaves a recent claim owned by another process alone", () => {
		const { dir } = fixture()
		const claim = reportFile(dir, `${NOW}-1-${FILE_UUID}.json.${NOW}.claim`)
		writeEntries(claim, [entry(1)])
		const recent = takePending(dir, "AccountA", NOW)
		expect(recent.entries).toEqual([])
		expect(existsSync(claim)).toBe(true)
		const abandoned = takePending(dir, "AccountA", NOW + 10 * 60 * 1000 + 1)
		expect(abandoned.entries).toEqual([entry(1)])
		abandoned.done(true)
	})

	it("removes only stale temporary files and leaves unknown files alone", () => {
		const { dir } = fixture()
		const stale = reportFile(dir, `${NOW}-1-${FILE_UUID}.json.1.tmp`)
		const recent = reportFile(dir, `${NOW}-2-${FILE_UUID}.json.2.tmp`)
		const unknown = reportFile(dir, "keep.txt")
		writeFileSync(stale, "old")
		writeFileSync(recent, "new")
		writeFileSync(unknown, "unrelated")
		utimesSync(stale, new Date(NOW - 2 * 60 * 60 * 1000), new Date(NOW - 2 * 60 * 60 * 1000))
		expect(takePending(dir, "AccountA", NOW).entries).toEqual([])
		expect(existsSync(stale)).toBe(false)
		expect(existsSync(recent)).toBe(true)
		expect(readFileSync(unknown, "utf8")).toBe("unrelated")
	})

	it("never throws on missing files or storage failures", () => {
		const { root, dir } = fixture()
		expect(() => appendPending(root, [entry()], NOW)).not.toThrow()
		const missing = takePending(dir, "AccountA", NOW)
		expect(() => missing.done(false)).not.toThrow()
		expect(() => takePending(root, "AccountA", NOW)).not.toThrow()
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
		const taken = takePending(dir, "ChildAccount", NOW)
		expect(taken.entries.map((item) => item.account)).toEqual(Array.from({ length: 10 }, () => "ChildAccount"))
		expect(taken.entries.map((item) => item.record.values.attempts).sort((a, b) => Number(a) - Number(b))).toEqual(
			Array.from({ length: 10 }, (_, index) => index + 1),
		)
		taken.done(true)
	}, 20_000)
})
