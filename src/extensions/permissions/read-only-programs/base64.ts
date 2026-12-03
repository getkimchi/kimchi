import type { ToolSpec } from "./types.js"

export const base64Spec: ToolSpec = {
	names: ["base64"],
	// BSD -i in_file and -b num, GNU -w cols. Declared so their values are not
	// parsed as flags.
	valueShort: "ibw",
	valueLong: ["input", "break", "wrap"],
	denyShort: "o",
	denyLong: ["output"],
	// BSD/macOS `base64 -o FILE` writes a file (`-D -o ~/.zshrc` overwrites
	// arbitrary content); GNU flags are stdout-only but the check is shared.
	audit:
		"Encoding and decoding normally use stdout, but BSD -o and long output options write a file. -i, -b and -w consume a value, so it is not read as a flag.",
}
