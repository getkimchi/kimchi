import type { ToolSpec } from "./types.js"

export const sortSpec: ToolSpec = {
	names: ["sort"],
	denyShort: "o",
	denyLong: ["output", "compress-program"],
	valueShort: "ktTS",
	valueLong: [
		"key",
		"field-separator",
		"temporary-directory",
		"buffer-size",
		"batch-size",
		"parallel",
		"random-source",
		"files0-from",
	],
	audit:
		"Sorting writes only to stdout unless -o/--output names a file or --compress-program executes a command; all short, attached, bundled, and unambiguous long-prefix spellings are checked. --random-source and --files0-from only read files. -T DIR may create and remove temporary files and remains accepted by explicit product decision.",
}
