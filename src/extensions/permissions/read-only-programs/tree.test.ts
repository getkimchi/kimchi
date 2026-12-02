import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("tree read-only arguments", () => {
	it.each(["tree", "tree -L 2 src", "tree -a -I node_modules", "tree -d"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"tree -o x .",
		"tree -ox .",
		"tree -ao x .",
		"tree -Lo 1 out .",
		"tree -HR base .",
		"tree -R -H . .",
		"tree --output=x",
		"tree --outp=x",
		"tree . -o x",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it("rejects tree -Iout (documented false positive)", () => {
		expect(isReadOnlyBashCommand("tree -Iout")).toBe(false)
	})
})

describe("tree flags after --", () => {
	it.each(["tree -P -- -o out"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
