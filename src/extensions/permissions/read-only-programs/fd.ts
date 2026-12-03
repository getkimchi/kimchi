import type { ToolSpec } from "./types.js"

export const fdSpec: ToolSpec = {
	names: ["fd", "fdfind"],
	denyShort: "xX",
	denyLong: ["exec", "exec-batch"],
	audit:
		"Path searches write only to stdout unless -x/-X or --exec/--exec-batch runs a command. No value-taking options are declared, so bundled execution flags are caught and attached extension patterns such as -ex conservatively prompt. -l runs a fixed ls and stays allowed; -o is the owner filter, not an output-file option.",
}
