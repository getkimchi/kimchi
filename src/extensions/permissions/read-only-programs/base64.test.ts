import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("base64 read-only arguments", () => {
	it.each(["base64 f", "base64 -d f"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(["base64 -o x f", "base64 -Do x f", "base64 --output=x f", "base64 --outp=x f"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
