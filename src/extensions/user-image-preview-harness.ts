/**
 * Fullscreen terminal seams for user image previews.
 *
 * The prototype wrappers are installed independently of side chat and leave
 * regular-mode rendering and ACP untouched. Installation degrades to upstream
 * behavior when the pinned pi-tui members are missing.
 *
 * Tracking: no upstream issue exists for these renderer extension seams.
 * Removal: bind to upstream lifecycle and non-capturing-overlay hooks when available.
 */

import { getCapabilities, setCapabilities, type TerminalCapabilities, TuiAltScreen } from "@earendil-works/pi-tui"
import type { RawMouseEvent } from "./side-chat/harness.js"
import { clearUserImagePreviewHover } from "./tool-rendering.js"

interface OverlayEntry {
	options?: { nonCapturing?: boolean }
}

interface AltScreenInternals {
	savedCapabilities?: TerminalCapabilities
	overlayStack?: OverlayEntry[]
	beforeTerminalStart(): void
	invalidate(): void
	scrollBy(lines: number): void
	scrollToPrompt(direction: number): void
	scrollToTop(): void
	scrollToBottom(): void
	getScrollbarTargetAt(x: number, y: number, includeHiddenAuto?: boolean): unknown
	handleSelectionMouseEvent(event: RawMouseEvent): void
}

const altProto = TuiAltScreen.prototype as unknown as AltScreenInternals
const PATCHED_ALT_SCREEN_METHODS = [
	"beforeTerminalStart",
	"invalidate",
	"scrollBy",
	"scrollToPrompt",
	"scrollToTop",
	"scrollToBottom",
	"getScrollbarTargetAt",
	"handleSelectionMouseEvent",
] as const

let installState: "pending" | "installed" | "incompatible" = "pending"

/** Private members of the pinned upstream that the preview adapters need. */
export function missingUserImagePreviewHarnessMembers(): string[] {
	return PATCHED_ALT_SCREEN_METHODS.filter((name) => typeof Reflect.get(altProto, name) !== "function").map(
		(name) => `TuiAltScreen.${name}`,
	)
}

function supportsCropSafeIterm2(capabilities: TerminalCapabilities): boolean {
	if (capabilities.images !== "iterm2" || process.env.TERM_PROGRAM?.toLowerCase() !== "iterm.app") return false
	const version = /^(\d+)\.(\d+)\.(\d+)/.exec(process.env.TERM_PROGRAM_VERSION ?? "")
	const [major = 0, minor = 0, patch = 0] = version?.slice(1).map(Number) ?? []
	// iTerm2 3.7.7 fixed the source band used by vertically cropped Kitty images.
	return major > 3 || (major === 3 && (minor > 7 || (minor === 7 && patch >= 7)))
}

/**
 * Run an upstream method while its overlay gate sees only focus-taking
 * overlays. The stack is restored synchronously, before rendering or input
 * dispatch can continue, so every other `hasOverlay()` caller is unchanged.
 */
function withCapturingOverlays<T>(screen: AltScreenInternals, run: () => T): T {
	const overlayStack = screen.overlayStack
	if (!overlayStack?.some((entry) => entry.options?.nonCapturing === true)) return run()
	screen.overlayStack = overlayStack.filter((entry) => entry.options?.nonCapturing !== true)
	try {
		return run()
	} finally {
		screen.overlayStack = overlayStack
	}
}

/** Patch the pinned fullscreen renderer once per process. */
export function installUserImagePreviewHarnessPatch(): boolean {
	if (installState !== "pending") return installState === "installed"
	if (missingUserImagePreviewHarnessMembers().length > 0) {
		installState = "incompatible"
		return false
	}
	installState = "installed"

	const originalBeforeTerminalStart = altProto.beforeTerminalStart
	altProto.beforeTerminalStart = function patchedBeforeTerminalStart(this: AltScreenInternals) {
		const capabilities = getCapabilities()
		if (!supportsCropSafeIterm2(capabilities) || !("savedCapabilities" in this)) {
			return originalBeforeTerminalStart.call(this)
		}
		// Select the active protocol before upstream invalidates mounted tool
		// components, preserving their images and converted data on restart.
		setCapabilities({ ...capabilities, images: "kitty" })
		originalBeforeTerminalStart.call(this)
		this.savedCapabilities = capabilities
		this.invalidate()
	}

	const originalGetScrollbarTargetAt = altProto.getScrollbarTargetAt
	altProto.getScrollbarTargetAt = function patchedGetScrollbarTargetAt(
		this: AltScreenInternals,
		x: number,
		y: number,
		includeHiddenAuto = false,
	) {
		return withCapturingOverlays(this, () => originalGetScrollbarTargetAt.call(this, x, y, includeHiddenAuto))
	}

	const originalHandleSelectionMouseEvent = altProto.handleSelectionMouseEvent
	altProto.handleSelectionMouseEvent = function patchedHandleSelectionMouseEvent(
		this: AltScreenInternals,
		event: RawMouseEvent,
	) {
		const isPress = !event.release && (event.button & 32) === 0 && (event.button & 3) === 0
		if (!isPress) return originalHandleSelectionMouseEvent.call(this, event)
		return withCapturingOverlays(this, () => originalHandleSelectionMouseEvent.call(this, event))
	}

	const originalScrollBy = altProto.scrollBy
	altProto.scrollBy = function patchedScrollBy(this: AltScreenInternals, lines: number) {
		originalScrollBy.call(this, lines)
		clearUserImagePreviewHover()
	}
	const originalScrollToPrompt = altProto.scrollToPrompt
	altProto.scrollToPrompt = function patchedScrollToPrompt(this: AltScreenInternals, direction: number) {
		originalScrollToPrompt.call(this, direction)
		clearUserImagePreviewHover()
	}
	const originalScrollToTop = altProto.scrollToTop
	altProto.scrollToTop = function patchedScrollToTop(this: AltScreenInternals) {
		originalScrollToTop.call(this)
		clearUserImagePreviewHover()
	}
	const originalScrollToBottom = altProto.scrollToBottom
	altProto.scrollToBottom = function patchedScrollToBottom(this: AltScreenInternals) {
		originalScrollToBottom.call(this)
		clearUserImagePreviewHover()
	}
	return true
}
