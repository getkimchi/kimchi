import type { ToolSpec } from "./types.js"

export const batSpec: ToolSpec = {
	names: ["bat", "batcat"],
	denyLong: ["pager", "generate-config-file", "lessopen"],
	unsafeEnvPrefixes: ["BAT_"],
	check: (parsed) => !parsed.operandsGnu.includes("cache") && !parsed.operandsBsd.includes("cache"),
	audit:
		"File display writes only to stdout unless --pager executes a command, --generate-config-file writes config, --lessopen runs the $LESSOPEN preprocessor command (bat 0.24 and later), or a cache operand builds or clears the cache. Both GNU and BSD operand readings reject cache; ./cache remains available for that filename. Every BAT_ assignment is refused because it can inject pager or config behavior, and PAGER is globally refused, so --paging=always stays allowed.",
}
