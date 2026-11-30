import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"

describe("sort read-only arguments", () => {
	it.each([
		"sort f",
		"sort -k2 f",
		"sort -t, -k2 f",
		"sort -rn f",
		"sort --random-source=/dev/urandom f",
		"sort -to f",
		"sort -- -o",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		"sort -o x f",
		"sort -ox f",
		"sort -ro x f",
		"sort --output x f",
		"sort --output=x f",
		"sort --outp=x f",
		"sort --o=x f",
		"sort --compress-program=sh f",
		"sort --compress-prog=sh f",
		"sort f -o x",
		"sort -t -- -o x f",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})
})
