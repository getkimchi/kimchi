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

describe("base64 flags after --", () => {
	it.each([
		"base64 -i -- -o out",
		"base64 -w -- -o out",
		"base64 -b -- -o out",
		"base64 -i -- -w -- -o out",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})

describe("base64 value options", () => {
	// GNU base64 rejects -o as a wrap size, so -w -o cannot write.
	it.each(["base64 -w 0 f", "base64 -i f", "base64 -D -i f", "base64 -w -o f"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(["base64 -w 0 -o out", "base64 -i f -o out", "base64 --input=f --output=out"])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
