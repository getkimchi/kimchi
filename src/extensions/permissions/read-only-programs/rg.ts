import type { ToolSpec } from "./types.js"

export const rgSpec: ToolSpec = {
	names: ["rg"],
	denyLong: ["pre", "pre-glob", "hostname-bin"],
	// Checked against `rg --help` (15.x). Undeclared value options would make a
	// pattern like `-e --pre=x` look like a flag, or hide flags after `--`.
	valueShort: "ABCdEefgjmMrtT",
	valueLong: [
		"after-context",
		"before-context",
		"context",
		"max-depth",
		// Hidden alias, not shown in --help.
		"maxdepth",
		"encoding",
		"regexp",
		"file",
		"glob",
		"iglob",
		"threads",
		"max-count",
		"max-columns",
		"replace",
		"type",
		"type-not",
		"type-add",
		"type-clear",
		"max-filesize",
		"path-separator",
		"sort",
		"sortr",
		"color",
		"colors",
		"context-separator",
		"field-context-separator",
		"field-match-separator",
		"engine",
		"dfa-size-limit",
		"regex-size-limit",
		"ignore-file",
		"hyperlink-format",
		"generate",
	],
	unsafeEnv: ["RIPGREP_CONFIG_PATH"],
	audit:
		"Value options are declared so their values (patterns, globs) are not parsed as flags. --pre, --pre-glob and --hostname-bin take values but stay denied. Searches write only to stdout unless --pre or --hostname-bin executes a command; --pre-glob is denied with --pre because it controls preprocessor matching. RIPGREP_CONFIG_PATH is refused because config can inject execution flags. -z runs fixed decompressors found on PATH and stays allowed because PATH= assignments are globally refused.",
}
