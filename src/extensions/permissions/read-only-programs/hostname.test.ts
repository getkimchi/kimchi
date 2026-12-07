import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("hostname read-only arguments", () => {
	it.each(["hostname", "hostname -f", "hostname -s", "hostname --fqdn"])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"hostname --",
		"hostname -",
		"hostname -- -s",
		"hostname -s --",
	])("rejects lone dash tokens: %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it.each([
		"hostname newname",
		"hostname -F f",
		"hostname -bF f",
		"hostname --file=f",
		"hostname --file f",
		"hostname --fil=/tmp/name",
		"hostname --fi=x",
		"hostname --fil x",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
