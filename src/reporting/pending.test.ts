import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { appendPending, clearPending, MAX_PENDING, takePending } from "./pending.js"
import type { ProblemRecord } from "./record.js"

const NOW = Date.parse("2026-01-08T00:00:00.000Z")
const directories: string[] = []

function fixture(): { directory: string; path: string } {
	const directory = mkdtempSync(join(tmpdir(), "reporting-pending-"))
	directories.push(directory)
	return { directory, path: join(directory, "pending-reports.json") }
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

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("pending reports", () => {
	it("appends valid records and takes them through an exclusive claim", () => {
		const { directory, path } = fixture()
		appendPending(path, [record(1), record(2)], NOW)
		expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ v: 1, reports: [record(1), record(2)] })
		expect(statSync(path).mode & 0o777).toBe(0o600)
		expect(takePending(path, NOW)).toEqual([record(1), record(2)])
		expect(existsSync(path)).toBe(false)
		expect(takePending(path, NOW)).toEqual([])
		expect(readdirSync(directory)).toEqual([])
	})

	it("does not write when there are no records", () => {
		const { path } = fixture()
		appendPending(path, [], NOW)
		expect(existsSync(path)).toBe(false)
	})

	it("removes expired and far-future records", () => {
		const { path } = fixture()
		appendPending(
			path,
			[
				record(1, new Date(NOW - 7 * 24 * 60 * 60 * 1000 - 1).toISOString()),
				record(2, new Date(NOW + 24 * 60 * 60 * 1000 + 1).toISOString()),
				record(3),
			],
			NOW,
		)
		expect(takePending(path, NOW)).toEqual([record(3)])
	})

	it(`keeps the newest ${MAX_PENDING} records`, () => {
		const { path } = fixture()
		appendPending(
			path,
			Array.from({ length: 25 }, (_, index) => record(index + 1)),
			NOW,
		)
		expect(takePending(path, NOW).map((item) => item.values.attempts)).toEqual(
			Array.from({ length: MAX_PENDING }, (_, index) => index + 6),
		)
	})

	it("deletes an oversized file without parsing it", () => {
		const { path } = fixture()
		writeFileSync(path, "x".repeat(256 * 1024 + 1))
		expect(takePending(path, NOW)).toEqual([])
		expect(existsSync(path)).toBe(false)
	})

	it("always removes a claimed malformed file", () => {
		const { directory, path } = fixture()
		writeFileSync(path, "not json")
		expect(takePending(path, NOW)).toEqual([])
		expect(readdirSync(directory)).toEqual([])
	})

	it("never throws on missing files or storage failures", () => {
		const { directory, path } = fixture()
		expect(() => clearPending(path)).not.toThrow()
		expect(() => appendPending(directory, [record()], NOW)).not.toThrow()
		expect(() => takePending(directory, NOW)).not.toThrow()
	})
})
