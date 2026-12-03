import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("file read-only arguments", () => {
	it.each(["file f", "file -b f", "file -m magic f"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(["file -C -m x", "file -bC -m x", "file --compile -m x", "file --comp -m x"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
