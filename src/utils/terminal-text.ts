type State = "text" | "csi" | "osc" | "string"

const INTRODUCERS = new Map<string, State>([
	["\x1b[", "csi"],
	["\x9b", "csi"],
	["\x1b]", "osc"],
	["\x9d", "osc"],
	// DCS, SOS, PM, APC
	...["\x1bP", "\x90", "\x1bX", "\x98", "\x1b^", "\x9e", "\x1b_", "\x9f"].map((s): [string, State] => [s, "string"]),
])

/**
 * Makes untrusted text safe to show on one terminal line. Call it before Kimchi
 * adds styling, because it also removes SGR codes.
 *
 * Removes escape sequences with their payload (7-bit and C1 forms) and all other
 * control characters. CR, LF and tab become spaces. An unterminated sequence
 * drops the rest of the text.
 *
 * This is a loop and not a regex, because a regex can fail to match very long
 * payloads and would then leave them in the output.
 */
export function sanitizeTerminalDisplayText(text: string): string {
	let state: State = "text"
	let escaped = false
	let result = ""
	for (const char of text) {
		if (state === "csi") {
			if (char >= "@" && char <= "~") state = "text"
			continue
		}
		if (char === "\x1b" && !escaped) {
			escaped = true
			continue
		}
		const token = escaped ? `\x1b${char}` : char
		escaped = false
		if (state === "text") {
			state = INTRODUCERS.get(token) ?? "text"
			// Control characters that get in here are removed at the end.
			if (token === char) result += char
		} else if (token === "\x1b\\" || token === "\x9c" || (state === "osc" && token === "\x07")) {
			// Only OSC accepts BEL as a terminator (ECMA-48).
			state = "text"
		}
	}
	return result.replace(/[\t\n\r]/g, " ").replace(/\p{Cc}/gu, "")
}
