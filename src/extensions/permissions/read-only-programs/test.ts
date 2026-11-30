import type { ToolSpec } from "./types.js"

export const testSpec: ToolSpec = {
	names: ["test", "["],
	// test does not parse options with getopt, so -v can be any primary. Raw is used on purpose.
	check: (parsed) => !parsed.raw.includes("-v"),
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
		"Evaluates conditions without writing files. In bash 4.2+, -v NAME expands an array subscript in NAME, including $(...) even inside single quotes, so any -v argument is refused. At most one quoted unknown value is accepted, and only when no other word contains [ or can expand by glob or brace, so an unknown -v cannot be paired with an array subscript. Verified on bash 4.4 and 5.2.",
}
