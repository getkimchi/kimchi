import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("diff read-only arguments", () => {
	it.each(["diff a b", "diff -u a b"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"diff -o x a b",
		"diff -ox a b",
		"diff -ro x a b",
		"diff --output=x a b",
		"diff --output x a b",
		"diff --outp=x a b",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
