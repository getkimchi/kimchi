import type { ToolSpec } from "./types.js"

export const base64Spec: ToolSpec = {
	names: ["base64"],
	denyShort: "o",
	denyLong: ["output"],
	// BSD/macOS `base64 -o FILE` writes a file (`-D -o ~/.zshrc` overwrites
	// arbitrary content); GNU flags are stdout-only but the check is shared.
	audit: "Encoding and decoding normally use stdout, but BSD -o and long output options write a file.",
}
