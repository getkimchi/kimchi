import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("uniq read-only arguments", () => {
	it.each([
		"uniq f",
		"uniq -c f",
		"uniq -f 1 f",
		"uniq -f1 f",
		"uniq --skip-fields 1 f",
		"cat f | uniq",
		"uniq",
		"uniq -D f",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"uniq a b",
		"uniq in -c",
		"uniq -- a b",
		"uniq - out",
		"uniq -c a b",
		"uniq -f -- a b",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it("uniq -w 5 f prompts (documented false positive)", () => {
		expect(isReadOnlyBashCommand("uniq -w 5 f")).toBe(false)
	})
})
