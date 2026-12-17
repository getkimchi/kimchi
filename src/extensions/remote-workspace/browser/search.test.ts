import { describe, expect, it } from "vitest"
import { SSH_HOST_PREFIX } from "../../teleport/ssh-config/render.js"
import { decodeSearchText, matchesAlias, matchesQuery } from "./search.js"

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

describe("matchesAlias", () => {
	const alias = `${SSH_HOST_PREFIX}payments-api`

	it("matches the full alias", () => {
		expect(matchesAlias(alias, alias, SSH_HOST_PREFIX)).toBe(true)
	})

	it("matches a partial alias past the prefix", () => {
		expect(matchesAlias(`${SSH_HOST_PREFIX}pay`, alias, SSH_HOST_PREFIX)).toBe(true)
	})

	it("does not match the prefix without its dash", () => {
		expect(matchesAlias(SSH_HOST_PREFIX.slice(0, -1), alias, SSH_HOST_PREFIX)).toBe(false)
	})

	it("does not match the exact prefix", () => {
		expect(matchesAlias(SSH_HOST_PREFIX, alias, SSH_HOST_PREFIX)).toBe(false)
	})

	it("does not match a different alias", () => {
		expect(matchesAlias(`${SSH_HOST_PREFIX}docs`, alias, SSH_HOST_PREFIX)).toBe(false)
	})

	it("ignores case and surrounding spaces", () => {
		expect(matchesAlias(`  ${SSH_HOST_PREFIX.toUpperCase()}Payments `, alias, SSH_HOST_PREFIX)).toBe(true)
	})

	it("does not match a missing alias", () => {
		expect(matchesAlias(`${SSH_HOST_PREFIX}pay`, undefined, SSH_HOST_PREFIX)).toBe(false)
	})

	it("does not match a query without the prefix", () => {
		expect(matchesAlias("payments", alias, SSH_HOST_PREFIX)).toBe(false)
	})

	it("uses the given prefix", () => {
		expect(matchesAlias("dev-x", "dev-xy", "dev-")).toBe(true)
		expect(matchesAlias("dev-", "dev-xy", "dev-")).toBe(false)
		expect(matchesAlias("kimchi-x", "dev-xy", "dev-")).toBe(false)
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
