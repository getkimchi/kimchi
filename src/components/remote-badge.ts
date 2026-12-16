import type { Theme } from "@earendil-works/pi-coding-agent"
import { backgroundAnsi, foregroundAnsi, parseColor } from "@earendil-works/pi-tui"

export const REMOTE_LABEL = "REMOTE WORKSPACE"
export const REMOTE_LABEL_SHORT = "REMOTE"

// Near-black keeps at least 4.5:1 contrast on the built-in accents. White text does not.
const REMOTE_TEXT = parseColor("#111111")

/** Opening sequences for the one "remote" style: accent background, near-black text. */
export function remoteColors(theme: Theme): { bg: string; fg: string } {
	const mode = theme.getColorMode()
	return { bg: backgroundAnsi(theme.colors.accent, mode), fg: foregroundAnsi(REMOTE_TEXT, mode) }
}

export const REMOTE_COLORS_CLOSE = "\x1b[39;49m"

/** ` label ` in bold on the remote colors. */
export function remoteBadge(theme: Theme, label: string): string {
	const { bg, fg } = remoteColors(theme)
	return `${bg}${fg}\x1b[1m ${label} \x1b[22m${REMOTE_COLORS_CLOSE}`
}
