import { parseArgs } from "./args.js"
import type { ToolSpec } from "./types.js"

const allowedShort = "uRnjIrvdf"
const allowedLong = new Set(["utc", "universal", "rfc-email", "iso-8601", "rfc-3339", "reference", "date", "debug"])

export const dateSpec: ToolSpec = {
	names: ["date"],
	valueShort: "rdvf",
	attachedValueShort: "I",
	valueLong: ["date", "reference", "rfc-3339"],
	check: (parsed) => {
		if (parsed.shortFlags.some((flag) => !allowedShort.includes(flag.letter))) return false
		if (parsed.longFlags.some((flag) => !allowedLong.has(flag.typed))) return false

		const bsdFlags = parseArgs(parsed.raw.slice(0, parsed.raw.length - parsed.operandsBsd.length), dateSpec).shortFlags
		let seenJ = false
		for (const flag of bsdFlags) {
			if (flag.letter === "j") seenJ = true
			if (flag.letter === "f" && !seenJ) return false
		}

		return parsed.operandsBsd.every((operand) => operand.startsWith("+")) || seenJ
	},
	audit:
		"Display forms only: allowed flags format or read clock and file timestamps; clock-setting flags, unknown flags, and BSD bare-operand clock-setting forms are rejected. The -f input format requires an earlier BSD -j so it cannot set the clock.",
}
