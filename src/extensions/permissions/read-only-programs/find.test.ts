import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("find read-only arguments", () => {
	it.each(["find . -name x", "find . -type f -name '*.ts'"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it("rejects -exec", () => {
		expect(isReadOnlyBashCommand("find . -exec rm {} \\;")).toBe(false)
	})

	it.each(["-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprintf", "-fprint0", "-fls"])("rejects %s", (flag) => {
		expect(isReadOnlyBashCommand(`find . ${flag} x`)).toBe(false)
	})
})
