import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("fd read-only arguments", () => {
	it.each([
		"fd foo",
		"fd -e ts -H src",
		"fd -t f foo",
		"fd -l foo",
		"fdfind foo",
		"fdfind -e ts -H src",
		"fdfind -t f foo",
		"fdfind -l foo",
		"fdfind --version",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"fd -x sh",
		"fd -X sh",
		"fd -Hx sh",
		"fd --exec sh",
		"fd --exec-batch sh",
		"fd --ex sh",
		"fdfind -x sh",
		"fd foo -x sh",
		"echo ok && fd -x sh .",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it("rejects fd -ex (documented false positive)", () => {
		expect(isReadOnlyBashCommand("fd -ex")).toBe(false)
	})
})

describe("fd flags after --", () => {
	it.each(["fd -e -- -x rm"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
