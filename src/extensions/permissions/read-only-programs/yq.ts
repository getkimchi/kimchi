import type { ToolSpec } from "./types.js"

export const yqSpec: ToolSpec = {
	names: ["yq"],
	denyShort: "is",
	denyLong: ["inplace", "in-place", "split-exp", "split-exp-file", "security-enable-system-operator"],
	valueShort: "op",
	audit:
		"Evaluating expressions writes only to stdout; -i/--inplace/--in-place modifies inputs, while -s/--split-exp/--split-exp-file writes split documents. --security-allow-write-any-path only matters with the denied split option. --security-enable-system-operator permits expressions to call system() and execute commands. -o and -p consume output-format and print-width values.",
}
