import type { ToolSpec } from "./types.js"

export const treeSpec: ToolSpec = {
	names: ["tree"],
	denyShort: "oR",
	denyLong: ["output"],
	audit:
		"Directory listings write only to stdout except -o/--output, which writes a file. Old tree versions continue scanning a short-option bundle after a value-taking letter, so no short value entries are declared and attached patterns such as -Iout are conservatively rejected. -R is denied because recursion combined with -H writes 00Tree.html.",
}
