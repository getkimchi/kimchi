import type { ParsedArgs, ToolSpec } from "./types.js"

const ARITHMETIC_OPERATORS = new Set(["-eq", "-ne", "-lt", "-le", "-gt", "-ge"])
const DECIMAL_LITERAL = /^[-+]?[0-9]+$/

// Bash's test builtin rejects a non-number operand today, but `[[` and other
// shells evaluate it as arithmetic, where an array subscript runs $(...).
// Only plain numbers are accepted, so no shell or version can run code here.
function hasLiteralArithmeticOperands(raw: readonly string[]): boolean {
	return raw.every(
		(arg, index) =>
			!ARITHMETIC_OPERATORS.has(arg) ||
			(DECIMAL_LITERAL.test(raw[index - 1] ?? "") && DECIMAL_LITERAL.test(raw[index + 1] ?? "")),
	)
}

export const testSpec: ToolSpec = {
	names: ["test", "["],
	// test does not parse options with getopt, so -v can be any primary. Raw is used on purpose.
	check: (parsed: ParsedArgs) => !parsed.raw.includes("-v") && hasLiteralArithmeticOperands(parsed.raw),
	acceptUnknown: (words) => {
		const unknown = words.filter((word) => word.unknown)
		return (
			unknown.every((word) => word.quoted) &&
			unknown.length <= 1 &&
			// A glob or brace can expand to a file name like a[$(cmd)], which
			// would pair the unknown value with an array subscript.
			words.every((word) => !word.globs && !word.brace) &&
			words.every((word) => word.unknown || !word.text.includes("["))
		)
	},
	audit:
		"Evaluates conditions without writing files. In bash 4.2+, -v NAME expands an array subscript in NAME, including $(...) even inside single quotes, so any -v argument is refused. The integer operators -eq, -ne, -lt, -le, -gt and -ge are accepted only between plain decimal numbers. Bash's test builtin refuses other operands, but arithmetic evaluation in other shells can expand a subscript, so variables and quoted text are refused there too. At most one quoted unknown value is accepted, and only when no other word contains [ or can expand by glob or brace, so an unknown -v cannot be paired with an array subscript. Verified on bash 4.4 and 5.2.",
}
