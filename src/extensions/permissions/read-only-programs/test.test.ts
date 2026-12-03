import { describe, expect, it } from "vitest"
import { isReadOnlyBashCommand } from "../taxonomy.js"
import { evaluateWords } from "./args.js"
import { testSpec } from "./test.js"
import type { ArgWord } from "./types.js"

function words(tokens: readonly string[]): ArgWord[] {
	const plain = { globs: false, brace: false }
	return tokens.map((token) => {
		if (token === "<u:q>") return { ...plain, text: "", unknown: true, quoted: true }
		if (token === "<u>") return { ...plain, text: "", unknown: true, quoted: false }
		if (token === "<u:q:glob>") return { text: "", unknown: true, quoted: true, globs: true, brace: false }
		if (token.startsWith("<glob>"))
			return { text: token.slice(6), unknown: false, quoted: false, globs: true, brace: false }
		if (token.startsWith("<brace>"))
			return { text: token.slice(7), unknown: false, quoted: false, globs: false, brace: true }
		return { ...plain, text: token, unknown: false, quoted: false }
	})
}

describe("test read-only arguments", () => {
	it.each([
		"test -f a",
		"[ -d src ]",
		"test -n x && ls",
		"[ a = b ]",
		"test 1 -eq 1",
		"[ -3 -lt +4 ]",
		"test 1 -ne 2 -a 3 -ge 3",
		"test -R 'a[$(id)]'",
		"[ -z '' ]",
		"test",
		"[ ]",
	])("allows %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each([
		`test -v "a[$""(touch P)]"`,
		"test -v 'a[$(touch P)]'",
		"[ -v 'a[$(touch P)]' ]",
		"test -v a[\\$\\(touch\\ P\\)]",
		"test -v X",
		"test ! -v 'a[$(id)]'",
		"[ x = y -o -v 'a[$(id)]' ]",
		"X=-v; test $X 'a[$(id)]'",
		"ls && test -v 'a[$(touch P)]'",
		// A glob or brace can expand to a file named like x[$(cmd)].
		'test "${X:--v}" x*',
		'X=-v; test "$X" x*',
		'test "$(printf -- -v)" x*',
		'test "$(printf -- -v)" x',
		'[ "$X" = x? ]',
		'test "$X" x{a,b}',
		"test $'\\x2dv' x*",
	])("rejects %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	// Arithmetic evaluation can run $(...) from an array subscript.
	it.each([
		...["-eq", "-ne", "-lt", "-le", "-gt", "-ge"].flatMap((op) => [
			`test 1 ${op} 'x[$(sudo id)]'`,
			`[ 1 ${op} 'x[$(sudo id)]' ]`,
			`test 'x[$(sudo id)]' ${op} 1`,
		]),
		String.raw`test 1 -eq x[\$\(id\)]`,
		String.raw`test 1 -eq "x[\$(id)]"`,
		`y='x[$(id)]'; test 1 -eq "$y"`,
		'test "$n" -gt 0',
		"[ $# -eq 0 ]",
		"test x -eq 1",
		"test 1 -eq",
		"test -eq 1",
		"test 1 -eq ' 1'",
		"test 1 -eq 0x1",
	])("rejects the non-literal arithmetic operand in %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	// The unknown value may contain `[`. Only a known word with `[` can be a subscript.
	it.each(['test "$X[foo]" = y', '[ "$X[1]" = y ]'])("allows %s with a bracket inside the unknown value", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it.each(['test "$X" = a[1]', '[ "$X" = "a[1]" ]'])("rejects %s with a bracket in a known word", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false)
	})

	it.each(['test "$X" = y', "test -f x*"])("still allows %s without a glob next to an unknown value", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true)
	})

	it("test -f $X prompts (expansion guard now applies to test)", () => {
		expect(isReadOnlyBashCommand("test -f $X")).toBe(false)
	})
})

describe("test unknown arguments", () => {
	it("accepts one quoted unknown operand", () => {
		expect(evaluateWords(testSpec, words(["<u:q>", "=", "done"]))).toBe(true)
	})

	it("rejects two quoted unknown operands", () => {
		expect(evaluateWords(testSpec, words(["<u:q>", "<u:q>"]))).toBe(false)
	})

	it("rejects an unquoted unknown operand", () => {
		expect(evaluateWords(testSpec, words(["<u>", "=", "done"]))).toBe(false)
	})

	it("rejects a quoted unknown operand next to an array subscript", () => {
		expect(evaluateWords(testSpec, words(["<u:q>", "a[1]"]))).toBe(false)
	})

	it("rejects a quoted unknown operand next to a glob", () => {
		expect(evaluateWords(testSpec, words(["<u:q>", "<glob>x*"]))).toBe(false)
	})

	it("rejects a quoted unknown operand next to a brace form", () => {
		expect(evaluateWords(testSpec, words(["<u:q>", "<brace>x{a,b}"]))).toBe(false)
	})

	it("rejects a quoted unknown operand that has a glob itself", () => {
		expect(evaluateWords(testSpec, words(["<u:q:glob>", "=", "done"]))).toBe(false)
	})

	it("still rejects a literal -v next to a quoted unknown operand", () => {
		expect(evaluateWords(testSpec, words(["-v", "<u:q>"]))).toBe(false)
	})
})
