import type { ToolSpec } from "./types.js"

const FIND_EXECUTION_FLAGS = new Set([
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-delete",
	"-fprint",
	"-fprintf",
	"-fprint0",
	"-fls",
])

export const findSpec: ToolSpec = {
	names: ["find"],
	check: (parsed) => !parsed.raw.some((a) => FIND_EXECUTION_FLAGS.has(a)),
	audit:
		"Filtering and printing paths are read-only; -exec variants execute commands and print-file flags write files.",
}
