import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	_invalidateChristmasConfigCache,
	isChristmasActive,
	isChristmasSeason,
	readChristmasMode,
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
	it("should be active on December days 1 through 26", () => {
		expect(isChristmasSeason(new Date(2025, 11, 1))).toBe(true)
		expect(isChristmasSeason(new Date(2025, 11, 13))).toBe(true)
		expect(isChristmasSeason(new Date(2025, 11, 26))).toBe(true)
	})

	it("should be inactive outside the season window", () => {
		expect(isChristmasSeason(new Date(2025, 10, 30))).toBe(false) // Nov 30
		expect(isChristmasSeason(new Date(2025, 11, 27))).toBe(false) // Dec 27
		expect(isChristmasSeason(new Date(2025, 0, 5))).toBe(false) // Jan 5
		expect(isChristmasSeason(new Date(2025, 5, 15))).toBe(false) // Jun 15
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
		expect(isChristmasActive(new Date(2025, 11, 24))).toBe(true)
		expect(isChristmasActive(new Date(2025, 11, 28))).toBe(false)
	})

	it("should ignore the date when forced on", () => {
		process.env.KIMCHI_XMAS = "on"
		expect(isChristmasActive(new Date(2025, 5, 15))).toBe(true)
	})

	it("should ignore the date when forced off", () => {
		seed(JSON.stringify({ christmas: "off" }))
		_invalidateChristmasConfigCache()
		expect(isChristmasActive(new Date(2025, 11, 25))).toBe(false)
	})

	it("should not throw when settings are unreadable", () => {
		seed("not json {")
		_invalidateChristmasConfigCache()
		expect(() => isChristmasActive(new Date(2025, 11, 25))).not.toThrow()
	})
})
