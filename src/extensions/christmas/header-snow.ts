import type { TUI } from "@earendil-works/pi-tui"
import { LOGO_SNOW_INTERVAL_MS } from "../../components/logo.js"
import { isChristmasActive } from "../../config/christmas-config.js"

// Focus reporting (DECSET 1004): CSI I on focus-in, CSI O on focus-out. The
// fullscreen viewport enables the mode and consumes the events; we just watch
// stdin. Regular mode never gets them and is gated on-screen instead.
const FOCUS_IN = "\x1b[I"
const FOCUS_OUT = "\x1b[O"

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
	readonly viewportTop?: number
	/** TuiMainScreen (regular): captureRenderState().previousViewportTop. */
	captureRenderState?(): { previousViewportTop?: number }
}

function firstOnScreenRow(tui: SnowTui): number {
	if (tui.mode === "fullscreen") return tui.viewportTop ?? 0
	return tui.captureRenderState?.().previousViewportTop ?? 0
}

/** Whether the header (top of pi's transcript document) is on screen.
 *  Fullscreen tolerates partial visibility; regular mode repaints only while
 *  the whole header is below the viewport top — rewriting a row above it
 *  clears the scrollback. Missing geometry counts as visible. */
function headerIsOnScreen(tui: SnowTui, headerHeight: number): boolean {
	if (headerHeight <= 0) return true
	const visibleTop = firstOnScreenRow(tui)
	return tui.mode === "fullscreen" ? visibleTop <= headerHeight - 1 : visibleTop === 0
}

/** Trailing partial focus sequence (stdin chunks can split it). */
function trailingPartialSequence(text: string): string {
	return text.endsWith("\x1b[") || text.endsWith("\x1b") ? text.slice(-2) : ""
}

/** Last complete focus event in a chunk: chunks can carry several events, and
 *  the latest one is the state that holds. */
function lastFocusEvent(text: string): boolean | undefined {
	const focusIn = text.lastIndexOf(FOCUS_IN)
	const focusOut = text.lastIndexOf(FOCUS_OUT)
	if (focusIn === -1 && focusOut === -1) return undefined
	return focusIn > focusOut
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
		const onScreen = headerIsOnScreen(tui, logo.renderedHeight())
		if (!isChristmasActive()) {
			// Season over: drop the cached decorations even when off screen, and
			// repaint only if the header is visible to show the change.
			logo.invalidate()
			if (onScreen) tui.requestRender()
			stopTimer()
			return
		}
		if (!onScreen) return
		logo.invalidate()
		tui.requestRender()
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
		const next = lastFocusEvent(text)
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
