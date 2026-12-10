import { describe, expect, it } from "vitest"
import { decodeSearchText, matchesQuery } from "./search.js"

describe("matchesQuery", () => {
	it("matches everything for an empty or blank query", () => {
		expect(matchesQuery("", "alpha")).toBe(true)
		expect(matchesQuery("   ", undefined)).toBe(true)
	})

	it("matches a case-insensitive substring of any name", () => {
		expect(matchesQuery("PHA", "alpha")).toBe(true)
		expect(matchesQuery("ws2", undefined, "dup-ws2")).toBe(true)
		expect(matchesQuery("beta", "alpha", "gamma")).toBe(false)
	})

	it("ignores surrounding spaces in the query", () => {
		expect(matchesQuery("  alp ", "alpha")).toBe(true)
	})

	it("skips missing names", () => {
		expect(matchesQuery("a", undefined)).toBe(false)
	})
})

describe("decodeSearchText", () => {
	it("returns printable keys as text", () => {
		expect(decodeSearchText("a")).toBe("a")
		expect(decodeSearchText("/")).toBe("/")
		expect(decodeSearchText(" ")).toBe(" ")
	})

	it("decodes kitty-encoded printable keys", () => {
		expect(decodeSearchText("\x1b[97u")).toBe("a")
	})

	it("returns pasted text without the paste markers and with line breaks as spaces", () => {
		expect(decodeSearchText("\x1b[200~ab\ncd\x1b[201~")).toBe("ab cd")
	})

	it("returns undefined for keys that are not text", () => {
		for (const key of ["\t", "\r", "\x7f", "\x1b", "\x1b[A", "\x01", ""]) {
			expect(decodeSearchText(key)).toBeUndefined()
		}
	})
})
