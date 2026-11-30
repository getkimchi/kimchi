import { hasLongOption } from "./args.js"
import type { ToolSpec } from "./types.js"

export const hostnameSpec: ToolSpec = {
	names: ["hostname"],
	check: (parsed) =>
		parsed.raw.every((a) => a.startsWith("-")) &&
		!parsed.raw.some((a) => /^-[^-]*F/.test(a)) &&
		!parsed.longFlags.some((f) => hasLongOption(f.typed, "file")),
	audit: "Bare read flags only: an operand sets the hostname and -F/--file loads a new name from a file.",
}
