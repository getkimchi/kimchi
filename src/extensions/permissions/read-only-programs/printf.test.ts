import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("printf read-only arguments", () => {
	it.each(["printf '%s\\n' x", "printf x"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(["printf -v PATH %s ./bin", "printf -v PATH %s ./bin && ls", "printf -vX y"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
