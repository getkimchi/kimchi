import type { ToolSpec } from "./types.js"

export const diffSpec: ToolSpec = {
	names: ["diff"],
	denyShort: "o",
	denyLong: ["output"],
	audit: "Comparisons write only to stdout; every -o/--output spelling can instead write a file.",
}
