import type { ToolSpec } from "./types.js"

export const fileSpec: ToolSpec = {
	names: ["file"],
	denyShort: "C",
	denyLong: ["compile"],
	valueShort: "mfeFP",
	audit:
		"Identifying files writes only to stdout; -C/--compile writes a compiled magic file. Magic, separator, and Apple-file options consume values so their attached or following arguments cannot hide denied flags.",
}
