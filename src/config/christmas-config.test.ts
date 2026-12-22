import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	_invalidateChristmasConfigCache,
	isChristmasActive,
	isChristmasSeason,
	readChristmasEnvMode,
	readChristmasMode,
	writeChristmasMode,
} from "./christmas-config.js"

// Real-cache mock of ./json.js (mirrors status-line-config.test.ts): all
// reads/writes remapped onto a per-process temp settings file so the tests
// exercise the real stat-gated cache.
const testDir = join(tmpdir(), `kimchi-christmas-test-${process.pid}`)
const testPath = join(testDir, "settings.json")

vi.mock("./json.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("./json.js")>()
	return {
		...original,
		readJson: (_path: string) => original.readJson(testPath),
		readJsonCached: (_path: string) => original.readJsonCached(testPath),
		writeJson: (_path: string, data: unknown) => original.writeJson(testPath, data),
		invalidateJsonCache: (_path: string) => original.invalidateJsonCache(testPath),
	}
})

function seed(raw: string): void {
	writeFileSync(testPath, raw, "utf-8")
}

beforeEach(() => {
	rmSync(testDir, { recursive: true, force: true })
	mkdirSync(testDir, { recursive: true })
	seed("{}")
	delete process.env.KIMCHI_XMAS
	_invalidateChristmasConfigCache()
})

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true })
	delete process.env.KIMCHI_XMAS
	_invalidateChristmasConfigCache()
})

describe("isChristmasSeason", () => {
	it("should be active on December days 1 through 31", () => {
		expect(isChristmasSeason(new Date("2025-12-01T12:00:00"))).toBe(true)
		expect(isChristmasSeason(new Date("2025-12-13T12:00:00"))).toBe(true)
		expect(isChristmasSeason(new Date("2025-12-26T12:00:00"))).toBe(true)
		expect(isChristmasSeason(new Date("2025-12-31T12:00:00"))).toBe(true)
	})

	it("should be inactive outside the season window", () => {
		expect(isChristmasSeason(new Date("2025-11-30T12:00:00"))).toBe(false)
		expect(isChristmasSeason(new Date("2026-01-01T12:00:00"))).toBe(false)
		expect(isChristmasSeason(new Date("2025-01-05T12:00:00"))).toBe(false)
		expect(isChristmasSeason(new Date("2025-06-15T12:00:00"))).toBe(false)
	})
})

describe("readChristmasMode", () => {
	it("should default to auto when nothing is configured", () => {
		expect(readChristmasMode()).toBe("auto")
	})

	it("should read the mode from settings", () => {
		seed(JSON.stringify({ christmas: "off" }))
		_invalidateChristmasConfigCache()
		expect(readChristmasMode()).toBe("off")
	})

	it("should fall back to auto on an invalid settings value", () => {
		seed(JSON.stringify({ christmas: "maybe" }))
		_invalidateChristmasConfigCache()
		expect(readChristmasMode()).toBe("auto")
	})

	it("should let KIMCHI_XMAS override the settings value", () => {
		seed(JSON.stringify({ christmas: "on" }))
		_invalidateChristmasConfigCache()
		process.env.KIMCHI_XMAS = "off"
		expect(readChristmasMode()).toBe("off")
	})

	it("should accept common truthy/falsy env spellings", () => {
		process.env.KIMCHI_XMAS = "1"
		expect(readChristmasMode()).toBe("on")
		process.env.KIMCHI_XMAS = "false"
		expect(readChristmasMode()).toBe("off")
		process.env.KIMCHI_XMAS = "bogus"
		expect(readChristmasMode()).toBe("auto")
	})
})

describe("isChristmasActive", () => {
	it("should follow the season in auto mode", () => {
		expect(isChristmasActive(new Date("2025-12-24T12:00:00"))).toBe(true)
		expect(isChristmasActive(new Date("2026-01-01T12:00:00"))).toBe(false)
	})

	it("should ignore the date when forced on", () => {
		process.env.KIMCHI_XMAS = "on"
		expect(isChristmasActive(new Date("2025-06-15T12:00:00"))).toBe(true)
	})

	it("should ignore the date when forced off", () => {
		seed(JSON.stringify({ christmas: "off" }))
		_invalidateChristmasConfigCache()
		expect(isChristmasActive(new Date("2025-12-25T12:00:00"))).toBe(false)
	})

	it("should not throw when settings are unreadable", () => {
		seed("not json {")
		_invalidateChristmasConfigCache()
		expect(() => isChristmasActive(new Date("2025-12-25T12:00:00"))).not.toThrow()
	})
})

describe("writeChristmasMode", () => {
	beforeEach(() => {
		seed("{}")
		delete process.env.KIMCHI_XMAS
		_invalidateChristmasConfigCache()
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
		_invalidateChristmasConfigCache()
	})

	it("persists the mode and is immediately visible to the cached read", () => {
		writeChristmasMode("on")
		expect(readChristmasMode()).toBe("on")
		writeChristmasMode("off")
		expect(readChristmasMode()).toBe("off")
	})

	it("preserves sibling settings keys", () => {
		seed(JSON.stringify({ statusLine: { pinned: ["context"] }, christmas: "auto" }))
		_invalidateChristmasConfigCache()
		writeChristmasMode("on")
		const settings = JSON.parse(readFileSync(testPath, "utf-8")) as Record<string, unknown>
		expect(settings.christmas).toBe("on")
		expect(settings.statusLine).toEqual({ pinned: ["context"] })
	})

	it("creates the settings file when missing", () => {
		rmSync(testPath, { force: true })
		_invalidateChristmasConfigCache()
		writeChristmasMode("auto")
		const settings = JSON.parse(readFileSync(testPath, "utf-8")) as Record<string, unknown>
		expect(settings.christmas).toBe("auto")
	})

	it("throws on a corrupt settings file rather than silently succeeding", () => {
		seed("not json {")
		_invalidateChristmasConfigCache()
		expect(() => writeChristmasMode("on")).toThrow()
	})
})

describe("readChristmasEnvMode", () => {
	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("parses valid spellings and ignores invalid ones", () => {
		process.env.KIMCHI_XMAS = "on"
		expect(readChristmasEnvMode()).toBe("on")
		process.env.KIMCHI_XMAS = "0"
		expect(readChristmasEnvMode()).toBe("off")
		process.env.KIMCHI_XMAS = "AUTO"
		expect(readChristmasEnvMode()).toBe("auto")
		process.env.KIMCHI_XMAS = "bogus"
		expect(readChristmasEnvMode()).toBeUndefined()
		delete process.env.KIMCHI_XMAS
		expect(readChristmasEnvMode()).toBeUndefined()
	})
})
