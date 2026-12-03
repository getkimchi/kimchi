import type { ToolSpec } from "./types.js"

export const uniqSpec: ToolSpec = {
	names: ["uniq"],
	valueShort: "fs",
	valueLong: ["skip-fields", "skip-chars", "check-chars"],
	maxOperands: 1,
	audit:
		"Filters adjacent duplicate lines to stdout; a second operand is an output file, so at most one input operand is allowed. Both GNU and BSD operand positions are checked, rejecting BSD `uniq in -c` as well as GNU reordered options.",
}
