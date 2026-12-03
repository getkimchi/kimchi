import { hasLongOption } from "./args.js"
import type { ToolSpec } from "./types.js"

export const hostnameSpec: ToolSpec = {
	names: ["hostname"],
	check: (parsed) =>
		!parsed.raw.some((a) => a === "-" || a === "--") &&
		parsed.raw.every((a) => a.startsWith("-")) &&
		!parsed.raw.some((a) => /^-[^-]*F/.test(a)) &&
		!parsed.longFlags.some((f) => hasLongOption(f.typed, "file")),
	audit:
		"Bare read flags only: a lone dash is a name operand, everything after -- is a name operand, and -F/--file loads a new name from a file.",
}
