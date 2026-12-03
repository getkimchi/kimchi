import type { ToolSpec } from "./types.js"

export const yqSpec: ToolSpec = {
	names: ["yq"],
	denyShort: "is",
	denyLong: ["inplace", "in-place", "split-exp", "split-exp-file", "security-enable-system-operator"],
	// Checked against mikefarah yq v4.54 `--help`. -p is input-format, -I is indent.
	// Undeclared values would be parsed as flags. -f/--front-matter and --from-file
	// take a value in mikefarah yq, but the Python yq passes -f to jq and still
	// reads -i after it, so their values are checked as flags.
	valueShort: "opI",
	valueLong: [
		"expression",
		"indent",
		"input-format",
		"output-format",
		"csv-separator",
		"lua-prefix",
		"lua-suffix",
		"properties-separator",
		"xml-attribute-prefix",
		"xml-content-name",
		"xml-directive-name",
		"xml-proc-inst-prefix",
		"ini-key-value-delimiters",
		"shell-key-separator",
	],
	audit:
		"Evaluating expressions writes only to stdout; -i/--inplace/--in-place modifies inputs, while -s/--split-exp/--split-exp-file writes split documents. --security-allow-write-any-path only matters with the denied split option. --security-enable-system-operator permits expressions to call system() and execute commands. -o, -p and -I consume values (output format, input format, indent), so a value is not read as a flag. -f/--front-matter and --from-file values are checked as flags, because the Python yq passes -f to jq and still reads -i after it.",
}
