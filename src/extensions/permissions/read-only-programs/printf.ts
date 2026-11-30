import type { ToolSpec } from "./types.js"

export const printfSpec: ToolSpec = {
	names: ["printf"],
	denyShort: "v",
	audit:
		"Formats arguments only to stdout; printf -v PATH reassigns PATH, which can change command resolution in later shell segments.",
}
