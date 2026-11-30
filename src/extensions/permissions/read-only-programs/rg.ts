import type { ToolSpec } from "./types.js"

export const rgSpec: ToolSpec = {
	names: ["rg"],
	denyLong: ["pre", "pre-glob", "hostname-bin"],
	unsafeEnv: ["RIPGREP_CONFIG_PATH"],
	audit:
		"Searches write only to stdout unless --pre or --hostname-bin executes a command; --pre-glob is denied with --pre because it controls preprocessor matching. RIPGREP_CONFIG_PATH is refused because config can inject execution flags. -z runs fixed decompressors found on PATH and stays allowed because PATH= assignments are globally refused.",
}
