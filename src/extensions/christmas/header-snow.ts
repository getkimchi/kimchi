import type { TUI } from "@earendil-works/pi-tui"
import { LOGO_SNOW_INTERVAL_MS } from "../../components/logo.js"
import { isChristmasActive } from "../../config/christmas-config.js"

// Focus reporting (DECSET 1004): CSI I on focus-in, CSI O on focus-out. The
// fullscreen viewport enables the mode and consumes the events; we just watch
// stdin. Regular mode never gets them and is gated on-screen instead.
const FOCUS_IN = "\x1b[I"
const FOCUS_OUT = "\x1b[O"

/** Header starts after pi's leading one-line Spacer. */
const HEADER_DOC_ROW = 1

export interface HeaderSnowLogo {
	/** Rebuild the cached art for the current wall-clock frame. */
	invalidate(): void
	/** Line count of the header's last render (0 before the first one). */
	renderedHeight(): number
}

export interface HeaderSnowAnimation {
	dispose(): void
}

type SnowTui = Pick<TUI, "mode" | "requestRender"> & {
	/** TuiAltScreen (fullscreen): scroll offset of the primary scroll view. */
	readonly viewportTop?: unknown
	/** TuiMainScreen (regular): private field, exposed by captureRenderState(). */
	readonly previousViewportTop?: unknown
	/** TuiMainScreen (regular): public accessor; copies the document lines. */
	captureRenderState?(): { previousViewportTop?: number }
}

/** Whether the header (top of pi's transcript document) is on screen.
 *  Regular mode requires it inside the last screenful: rewriting a row above
 *  the viewport clears the scrollback. Missing geometry counts as visible. */
function headerIsOnScreen(tui: SnowTui, headerHeight: number): boolean {
	if (headerHeight <= 0) return true
	let visibleTop = 0
	if (tui.mode === "fullscreen") {
		if (typeof tui.viewportTop === "number") visibleTop = tui.viewportTop
	} else if (typeof tui.previousViewportTop === "number") {
		visibleTop = tui.previousViewportTop
	} else {
		visibleTop = tui.captureRenderState?.().previousViewportTop ?? 0
	}
	return visibleTop <= HEADER_DOC_ROW + headerHeight - 1
}

/** Trailing partial focus sequence (stdin chunks can split it). */
function trailingPartialSequence(text: string): string {
	return text.endsWith("\x1b[") || text.endsWith("\x1b") ? text.slice(-2) : ""
}

/** Repaints the christmas header while the user can see it: season active,
 *  header on screen, terminal focused (starts focused for terminals with no
 *  focus reporting). The frame itself comes from the wall clock in logo.ts. */
export function startHeaderSnowAnimation(opts: {
	logo: HeaderSnowLogo
	tui: SnowTui
	stdin?: Pick<NodeJS.ReadStream, "on" | "removeListener">
}): HeaderSnowAnimation {
	const { logo, tui, stdin = process.stdin } = opts
	if (!isChristmasActive()) return { dispose: () => {} }

	let timer: ReturnType<typeof setInterval> | undefined
	let focused = true

	const stopTimer = () => {
		if (timer !== undefined) {
			clearInterval(timer)
			timer = undefined
		}
	}
	const tick = () => {
		if (!headerIsOnScreen(tui, logo.renderedHeight())) return
		logo.invalidate()
		tui.requestRender()
		if (!isChristmasActive()) stopTimer()
	}
	const startTimer = () => {
		if (timer !== undefined) return
		timer = setInterval(tick, LOGO_SNOW_INTERVAL_MS)
		timer.unref?.()
	}

	let carry = ""
	const onData = (chunk: string | Buffer) => {
		const text = carry + chunk.toString()
		carry = trailingPartialSequence(text)
		const next = text.includes(FOCUS_IN) ? true : text.includes(FOCUS_OUT) ? false : undefined
		if (next === undefined || next === focused) return
		focused = next
		if (focused) startTimer()
		else stopTimer()
	}
	stdin.on("data", onData)
	startTimer()

	return {
		dispose: () => {
			stopTimer()
			stdin.removeListener("data", onData)
		},
	}
}
