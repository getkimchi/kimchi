import { stripTerminalSequences } from "@earendil-works/pi-tui"

/** One safe line from text a workspace sent: it must not control the local terminal. */
export function cleanRemoteText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\p{Cc}/gu, " ")
		.replace(/\p{Cf}/gu, "")
		.replace(/\s+/g, " ")
		.trim()
}
