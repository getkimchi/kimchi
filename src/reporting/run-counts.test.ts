import {
	chmodSync,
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
import { afterEach, describe, expect, it } from "vitest"
import { noteRunEnded, peekRunCounts, takeRunCounts } from "./run-counts.js"

const NOW = Date.parse("2026-01-08T02:30:00.000Z")
const HOUR_MS = 60 * 60 * 1000
const UUID = "00000000-0000-4000-8000-000000000001"
const directories: string[] = []

function fixture(): { root: string; dir: string } {
	const root = mkdtempSync(join(tmpdir(), "reporting-run-counts-"))
	directories.push(root)
	return { root, dir: join(root, "report-runs") }
}

function storedRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		v: 1,
		account: "AccountA",
		hour: "2026-01-08T01:00:00.000Z",
		release: "1.2.3",
		channel: "release",
		outcome: "exited",
		...overrides,
	}
}

function writeRaw(dir: string, name: string, value: unknown): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	const path = join(dir, name)
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 })
	return path
}

function fileName(at: number, suffix = ".json"): string {
	return `${at}-1-${UUID}.json${suffix === ".json" ? "" : suffix}`
}

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("run counts", () => {
	it("aggregates runs by complete hour, release, and channel", () => {
		const { dir } = fixture()
		const firstHour = Date.parse("2026-01-08T00:15:00.000Z")
		for (const outcome of ["exited", "exited", "crashed"] as const) {
			noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome }, firstHour)
		}
		noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome: "errored" }, firstHour + HOUR_MS)

		expect(peekRunCounts(dir, "AccountA", NOW)).toEqual({
			complete: true,
			oldestAgeMs: NOW - Date.parse("2026-01-08T00:00:00.000Z"),
		})
		const taken = takeRunCounts(dir, "AccountA", NOW)
		expect(taken.buckets).toEqual([
			{
				hour: "2026-01-08T00:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 2,
				errored: 0,
				crashed: 1,
			},
			{
				hour: "2026-01-08T01:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 0,
				errored: 1,
				crashed: 0,
			},
		])
		expect(taken.oldestAgeMs).toBe(NOW - Date.parse("2026-01-08T00:00:00.000Z"))
		taken.done(true)
	})

	it("leaves the current hour until it is complete", () => {
		const { dir } = fixture()
		noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW)
		expect(takeRunCounts(dir, "AccountA", NOW).buckets).toEqual([])
		expect(peekRunCounts(dir, "AccountA", NOW)).toEqual({ complete: false, oldestAgeMs: 0 })
		expect(readdirSync(dir)).toHaveLength(1)

		const later = takeRunCounts(dir, "AccountA", NOW + HOUR_MS)
		expect(later.buckets).toEqual([
			{
				hour: "2026-01-08T02:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 1,
				errored: 0,
				crashed: 0,
			},
		])
		later.done(true)
	})

	it("neither takes nor deletes another account's runs", () => {
		const { dir } = fixture()
		noteRunEnded(dir, "AccountB", { release: "1.2.3", channel: "release", outcome: "crashed" }, NOW - HOUR_MS)
		expect(peekRunCounts(dir, "AccountA", NOW)).toEqual({ complete: false, oldestAgeMs: 0 })
		expect(takeRunCounts(dir, "AccountA", NOW).buckets).toEqual([])
		expect(readdirSync(dir)).toHaveLength(1)
		expect(takeRunCounts(dir, "AccountB", NOW).buckets[0]?.crashed).toBe(1)
	})

	it("restores files after a failed take and deletes them after delivery", () => {
		const { dir } = fixture()
		noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW - HOUR_MS)
		const first = takeRunCounts(dir, "AccountA", NOW)
		expect(first.buckets).toHaveLength(1)
		const expected = first.buckets
		first.done(false)
		expect(readdirSync(dir)[0]).toMatch(/\.json$/)

		const second = takeRunCounts(dir, "AccountA", NOW)
		expect(second.buckets).toEqual(expected)
		second.done(true)
		expect(takeRunCounts(dir, "AccountA", NOW).buckets).toEqual([])
		expect(readdirSync(dir)).toEqual([])
	})

	it("gives a file to only one simultaneous take", () => {
		const { dir } = fixture()
		noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW - 2 * HOUR_MS)
		const original = join(dir, readdirSync(dir)[0])
		const twoHoursAgo = new Date(NOW - 2 * HOUR_MS)
		utimesSync(original, twoHoursAgo, twoHoursAgo)

		const first = takeRunCounts(dir, "AccountA", NOW)
		const second = takeRunCounts(dir, "AccountA", NOW)
		expect(first.buckets).toHaveLength(1)
		expect(second.buckets).toEqual([])

		const abandoned = takeRunCounts(dir, "AccountA", NOW + 11 * 60 * 1000)
		expect(abandoned.buckets).toEqual(first.buckets)
		first.done(false)
		second.done(false)
		abandoned.done(true)
	})

	it("ignores invalid files and never returns their extra fields", () => {
		const { dir } = fixture()
		let timestamp = NOW - 10_000
		for (const invalid of [
			storedRun({ account: "not an account" }),
			storedRun({ release: "/private/path" }),
			storedRun({ channel: "other" }),
			storedRun({ outcome: "stopped" }),
			storedRun({ hour: "2026-01-08T01:30:00.000Z" }),
			"not json",
			storedRun({ private: "must not escape" }),
		]) {
			writeRaw(dir, fileName(timestamp++), invalid)
		}
		writeRaw(dir, fileName(timestamp), storedRun())

		const taken = takeRunCounts(dir, "AccountA", NOW)
		expect(taken.buckets).toEqual([
			{
				hour: "2026-01-08T01:00:00.000Z",
				release: "1.2.3",
				channel: "release",
				exited: 1,
				errored: 0,
				crashed: 0,
			},
		])
		expect(JSON.stringify(taken.buckets)).not.toContain("private")
		taken.done(true)
		expect(readdirSync(dir)).toHaveLength(2)
	})

	it("deletes files older than thirty days and retains only the newest two thousand", () => {
		const { dir } = fixture()
		const old = NOW - 31 * 24 * HOUR_MS
		const oldPath = writeRaw(dir, fileName(old), storedRun({ hour: new Date(old).toISOString() }))
		expect(peekRunCounts(dir, "AccountA", NOW).complete).toBe(false)
		expect(existsSync(oldPath)).toBe(false)

		mkdirSync(dir, { recursive: true, mode: 0o700 })
		for (let index = 0; index <= 2_000; index++) {
			writeRaw(dir, fileName(NOW - 10_000 + index), storedRun())
		}
		peekRunCounts(dir, "AccountA", NOW)
		const files = readdirSync(dir)
		expect(files).toHaveLength(2_000)
		expect(files.includes(fileName(NOW - 10_000))).toBe(false)
		expect(files.includes(fileName(NOW - 10_000 + 2_000))).toBe(true)
	})

	const modeTest = process.platform === "win32" ? it.skip : it
	modeTest("writes private files inside a private folder", () => {
		const { dir } = fixture()
		noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "dev", outcome: "exited" }, NOW)
		const files = readdirSync(dir)
		expect(files).toHaveLength(1)
		expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600)
		expect(statSync(dir).mode & 0o777).toBe(0o700)
		expect(JSON.parse(readFileSync(join(dir, files[0]), "utf8"))).toEqual(
			storedRun({ hour: "2026-01-08T02:00:00.000Z", channel: "dev" }),
		)
	})

	it("never throws for a missing folder, a file instead of a folder, or an unwritable folder", () => {
		const { root, dir } = fixture()
		expect(() =>
			noteRunEnded(dir, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW),
		).not.toThrow()
		expect(() => peekRunCounts(join(root, "missing"), "AccountA", NOW)).not.toThrow()
		expect(() => takeRunCounts(join(root, "missing"), "AccountA", NOW).done(false)).not.toThrow()

		const file = join(root, "not-a-folder")
		writeFileSync(file, "x")
		expect(() =>
			noteRunEnded(file, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW),
		).not.toThrow()
		expect(() => peekRunCounts(file, "AccountA", NOW)).not.toThrow()
		expect(() => takeRunCounts(file, "AccountA", NOW)).not.toThrow()

		const unwritable = join(root, "unwritable")
		mkdirSync(unwritable, { mode: 0o500 })
		try {
			expect(() =>
				noteRunEnded(unwritable, "AccountA", { release: "1.2.3", channel: "release", outcome: "exited" }, NOW),
			).not.toThrow()
			expect(() => takeRunCounts(unwritable, "AccountA", NOW)).not.toThrow()
		} finally {
			chmodSync(unwritable, 0o700)
		}
	})
})
