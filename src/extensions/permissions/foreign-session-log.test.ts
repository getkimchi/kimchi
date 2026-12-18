import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	neutralizeLoadedUserYoloEntries,
	neutralizeUserYoloPermissionEntries,
	readSessionLogId,
	recordForeignForkSanitization,
	takeForeignForkSanitizationCount,
} from "./foreign-session-log.js"

const unsafeEntry = (id: string, parentId?: string) => ({
	type: "custom",
	id,
	...(parentId === undefined ? {} : { parentId }),
	timestamp: "2026-12-15T12:00:00.000Z",
	customType: "permission_mode",
	data: { mode: "yolo", initiatedBy: "user", source: "cli" },
})

describe("neutralizeUserYoloPermissionEntries", () => {
	let directory: string
	let sessionFile: string

	beforeEach(() => {
		directory = join(tmpdir(), `kimchi-foreign-log-${process.pid}-${crypto.randomUUID()}`)
		mkdirSync(directory, { recursive: true })
		sessionFile = join(directory, "session.jsonl")
	})

	afterEach(() => {
		chmodSync(directory, 0o700)
		rmSync(directory, { recursive: true, force: true })
	})

	it("neutralizes only user-owned yolo entries and returns their count", () => {
		const first = unsafeEntry("unsafe-1", "root")
		const safeMode = {
			type: "custom",
			id: "safe-mode",
			parentId: "unsafe-1",
			customType: "permission_mode",
			data: { mode: "plan", initiatedBy: "user" },
		}
		const systemYolo = {
			type: "custom",
			id: "system-yolo",
			parentId: "safe-mode",
			customType: "permission_mode",
			data: { mode: "yolo", initiatedBy: "system" },
		}
		const fermentYolo = {
			type: "custom",
			id: "ferment-yolo",
			parentId: "system-yolo",
			customType: "permission_mode",
			data: { mode: "yolo", initiatedBy: "ferment" },
		}
		const unrelated = {
			type: "custom",
			id: "unrelated",
			parentId: "ferment-yolo",
			customType: "other",
			data: { mode: "yolo", initiatedBy: "user", untouched: true },
		}
		const second = unsafeEntry("unsafe-2", "unrelated")
		const entries = [first, safeMode, systemYolo, fermentYolo, unrelated, second]
		writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)

		expect(neutralizeUserYoloPermissionEntries(sessionFile)).toBe(2)

		const rewritten = readFileSync(sessionFile, "utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line))
		expect(rewritten).toHaveLength(entries.length)
		for (const [index, entry] of rewritten.entries()) {
			expect(entry.id).toBe(entries[index].id)
			expect(entry.parentId).toBe(entries[index].parentId)
		}
		expect(rewritten[0]).toEqual({
			...first,
			customType: "kimchi:foreign-permission-mode",
		})
		expect(rewritten[5]).toEqual({
			...second,
			customType: "kimchi:foreign-permission-mode",
		})
		expect(rewritten.slice(1, 5)).toEqual(entries.slice(1, 5))
	})

	it("returns zero and preserves bytes when no entries need neutralization", () => {
		const contents = `${[
			JSON.stringify({ type: "session", version: 3, id: "session-id", cwd: "/tmp" }),
			JSON.stringify({ ...unsafeEntry("already-safe"), customType: "kimchi:foreign-permission-mode" }),
			JSON.stringify({ type: "message", id: "message", parentId: null, data: { text: "unchanged" } }),
		].join("\n")}\n`
		writeFileSync(sessionFile, contents)

		expect(neutralizeUserYoloPermissionEntries(sessionFile)).toBe(0)
		expect(readFileSync(sessionFile, "utf8")).toBe(contents)
	})

	it("throws on malformed content without modifying the file", () => {
		const contents = `${JSON.stringify(unsafeEntry("unsafe"))}\nnot-json\n`
		writeFileSync(sessionFile, contents)

		expect(() => neutralizeUserYoloPermissionEntries(sessionFile)).toThrow()
		expect(readFileSync(sessionFile, "utf8")).toBe(contents)
	})

	it("keeps malformed lines and still neutralizes the rest when asked to", () => {
		const unsafe = unsafeEntry("unsafe")
		writeFileSync(sessionFile, `not-json\n\n42\n${JSON.stringify(unsafe)}`)

		expect(neutralizeUserYoloPermissionEntries(sessionFile, { keepMalformedLines: true })).toBe(1)

		const lines = readFileSync(sessionFile, "utf8").split("\n")
		expect(lines.slice(0, 3)).toEqual(["not-json", "", "42"])
		expect(JSON.parse(lines[3])).toEqual({ ...unsafe, customType: "kimchi:foreign-permission-mode" })
	})

	it("does not damage the original when the atomic write fails", () => {
		const contents = `${JSON.stringify(unsafeEntry("unsafe"))}\n`
		writeFileSync(sessionFile, contents)
		chmodSync(directory, 0o500)

		try {
			expect(() => neutralizeUserYoloPermissionEntries(sessionFile)).toThrow()
			expect(readFileSync(sessionFile, "utf8")).toBe(contents)
		} finally {
			chmodSync(directory, 0o700)
		}
	})
})

describe("neutralizeLoadedUserYoloEntries", () => {
	it("changes only user-owned yolo entries and returns their count", () => {
		const unsafe = unsafeEntry("unsafe")
		const plan = { ...unsafeEntry("plan"), data: { mode: "plan", initiatedBy: "user", source: "cli" } }
		const system = { ...unsafeEntry("system"), data: { mode: "yolo", initiatedBy: "system", source: "cli" } }

		expect(neutralizeLoadedUserYoloEntries([unsafe, plan, system])).toBe(1)

		expect(unsafe.customType).toBe("kimchi:foreign-permission-mode")
		expect(plan.customType).toBe("permission_mode")
		expect(system.customType).toBe("permission_mode")
	})

	it("returns zero for an empty branch", () => {
		expect(neutralizeLoadedUserYoloEntries([])).toBe(0)
	})
})

describe("readSessionLogId", () => {
	let directory: string
	beforeEach(() => {
		directory = join(tmpdir(), `kimchi-foreign-log-id-${process.pid}-${crypto.randomUUID()}`)
		mkdirSync(directory, { recursive: true })
	})
	afterEach(() => rmSync(directory, { recursive: true, force: true }))

	it.each([
		["the header ID after a malformed line", 'oops\n{"type":"session","id":"abc"}\n', "abc"],
		["nothing for a header without an ID", '{"type":"session"}\n', undefined],
		["nothing for an empty file", "", undefined],
	])("returns %s", (_name, contents, expected) => {
		const file = join(directory, "session.jsonl")
		writeFileSync(file, contents)
		expect(readSessionLogId(file)).toBe(expected)
	})
})

describe("foreign fork sanitization counts", () => {
	it("stores positive counts and consumes them once", () => {
		recordForeignForkSanitization("copy", 2)
		expect(takeForeignForkSanitizationCount("copy")).toBe(2)
		expect(takeForeignForkSanitizationCount("copy")).toBe(0)
	})

	it("ignores non-positive counts and unknown sessions", () => {
		recordForeignForkSanitization("zero", 0)
		recordForeignForkSanitization("negative", -1)
		expect(takeForeignForkSanitizationCount("zero")).toBe(0)
		expect(takeForeignForkSanitizationCount("negative")).toBe(0)
		expect(takeForeignForkSanitizationCount("unknown")).toBe(0)
	})
})
