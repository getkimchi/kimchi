import * as fs from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { hasMessages, parseProcStat, readProcSelfStat, sessionBytes } from "./marks.js"

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return { ...actual, readFileSync: vi.fn(actual.readFileSync) }
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("parseProcStat", () => {
	it("reads cutime and cstime after the last paren", () => {
		expect(parseProcStat("1234 (kimchi) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15")).toEqual({ cutime: 13, cstime: 14 })
	})

	it("handles a process name with spaces and parens", () => {
		expect(parseProcStat("1 (a) b) c) S 1 2 3 4 5 6 7 8 9 10 11 12 130 140")).toEqual({ cutime: 130, cstime: 140 })
	})

	it.each([
		["empty", ""],
		["no paren", "1234 kimchi S 1 2 3"],
		["too few fields", "1 (a) S 1 2 3"],
		["non-numeric cutime", "1 (a) S 1 2 3 4 5 6 7 8 9 10 11 12 x 14"],
		["non-numeric cstime", "1 (a) S 1 2 3 4 5 6 7 8 9 10 11 12 13 y"],
	])("returns undefined for %s", (_name, text) => {
		expect(parseProcStat(text)).toBeUndefined()
	})
})

describe("readProcSelfStat", () => {
	it("returns undefined on non-Linux without reading a file", () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
		const read = vi.mocked(fs.readFileSync)
		read.mockClear()
		expect(readProcSelfStat()).toBeUndefined()
		expect(read).not.toHaveBeenCalled()
	})

	it("parses /proc/self/stat on Linux", () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux")
		vi.mocked(fs.readFileSync).mockReturnValue("1 (k) S 1 2 3 4 5 6 7 8 9 10 11 12 7 8")
		expect(readProcSelfStat()).toEqual({ cutime: 7, cstime: 8 })
	})

	it("returns undefined when the read throws", () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux")
		vi.mocked(fs.readFileSync).mockImplementation(() => {
			throw new Error("nope")
		})
		expect(readProcSelfStat()).toBeUndefined()
	})
})

describe("sessionBytes", () => {
	const errno = (code: string) => Object.assign(new Error(code), { code })

	it("is 0 for an undefined file without a stat call", () => {
		const stat = vi.fn(() => 5)
		expect(sessionBytes(undefined, stat)).toBe(0)
		expect(stat).not.toHaveBeenCalled()
	})

	it("is 0 for ENOENT", () => {
		expect(
			sessionBytes("/x", () => {
				throw errno("ENOENT")
			}),
		).toBe(0)
	})

	it("is undefined for another error", () => {
		expect(
			sessionBytes("/x", () => {
				throw errno("EACCES")
			}),
		).toBeUndefined()
		expect(
			sessionBytes("/x", () => {
				throw new Error("plain")
			}),
		).toBeUndefined()
	})

	it("returns the size", () => {
		expect(sessionBytes("/x", () => 31457280)).toBe(31457280)
	})
})

describe("hasMessages", () => {
	it("is false for no entries", () => {
		expect(hasMessages([])).toBe(false)
	})

	it("is false when no entry is a message", () => {
		expect(hasMessages([{ type: "model_change" }])).toBe(false)
	})

	it("is true when an entry is a message", () => {
		expect(hasMessages([{ type: "model_change" }, { type: "message" }])).toBe(true)
	})
})
