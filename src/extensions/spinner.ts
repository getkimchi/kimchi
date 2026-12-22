import { isChristmasActive } from "../config/christmas-config.js"

// Braille spinner — used by per-tool block icons (subagent, etc.)
export const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const BRAILLE_INTERVAL_MS = 80

export interface SpinnerState {
	spinnerIdx: number
	spinnerInterval: ReturnType<typeof setInterval> | undefined
}

export function tickSpinner(state: SpinnerState, invalidate: () => void): void {
	if (!state.spinnerInterval) {
		state.spinnerIdx = 0
		state.spinnerInterval = setInterval(() => {
			state.spinnerIdx = (state.spinnerIdx + 1) % BRAILLE_FRAMES.length
			invalidate()
		}, BRAILLE_INTERVAL_MS)
	}
}

export function clearSpinner(state: SpinnerState): void {
	if (state.spinnerInterval) {
		clearInterval(state.spinnerInterval)
		state.spinnerInterval = undefined
	}
}

export function spinnerFrame(state: SpinnerState): string {
	return BRAILLE_FRAMES[state.spinnerIdx ?? 0]
}

// Cooking animator — drives the global working indicator in the status bar
const COOKING_FRAMES: readonly {
	readonly frames: readonly string[]
	readonly message: string
	readonly intervalMs: number
}[] = [
	{ frames: ["|", "/", "-", "\\"], message: "Stirring", intervalMs: 140 },
	{ frames: ["○", "◔", "◑", "◕", "●", "◕", "◑", "◔"], message: "Marinating", intervalMs: 80 },
	{ frames: ["|", "/", "-", "\\"], message: "Chopping", intervalMs: 140 },
	{ frames: ["◐", "◓", "◑", "◒"], message: "Mixing the gochugaru", intervalMs: 140 },
	{ frames: ["·", "+", "·", "×", "·", "+"], message: "Salting the cabbage", intervalMs: 93 },
	{ frames: ["|", "/", "-", "\\"], message: "Grinding spices", intervalMs: 140 },
	{ frames: ["_", "-", "_", "-"], message: "Packing the jar", intervalMs: 140 },
	{ frames: ["|", "/", "-", "\\"], message: "Massaging the leaves", intervalMs: 140 },
	{
		frames: ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█", "▇", "▆", "▅", "▄", "▃", "▂"],
		message: "Reducing",
		intervalMs: 40,
	},
	{ frames: ["✦", "✧", "✦", "✧"], message: "Prepping aromatics", intervalMs: 140 },
	{ frames: ["·", "+", "·", "×", "·", "+"], message: "Simmering", intervalMs: 93 },
	{ frames: ["❄", "·", "❄", "·"], message: "Chilling", intervalMs: 200 },
	{ frames: ["·", "+", "·", "×", "·", "+"], message: "Seasoning", intervalMs: 93 },
	{ frames: ["ˊ", "`", "ˊ", "`"], message: "Tasting", intervalMs: 100 },
	{ frames: ["z", "Z", "z", "Z"], message: "Letting it rest", intervalMs: 140 },
	{ frames: ["~", "-", "~", "-"], message: "Rinsing", intervalMs: 140 },
	{ frames: ["•", "·", "•", "·"], message: "Building the brine", intervalMs: 140 },
	{ frames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], message: "Cooking", intervalMs: 56 },
	{ frames: ["~", "-", "~", "-"], message: "Braising", intervalMs: 140 },
	{ frames: ["⊙", "⊚", "⊙", "⊚"], message: "Tossing everything together", intervalMs: 140 },
]

// Christmas animator set — selected automatically during the season. Frames
// within one entry keep a uniform terminal width so the message doesn't jitter
// horizontally while the spinner cycles (emoji are width 2, glyphs like ✦ are 1).
const CHRISTMAS_COOKING_FRAMES: readonly {
	readonly frames: readonly string[]
	readonly message: string
	readonly intervalMs: number
}[] = [
	{ frames: ["🎁", "🎀", "🎁", "🎀"], message: "Wrapping gifts", intervalMs: 220 },
	{ frames: ["❄", "❅", "❆", "❅"], message: "Consulting the elves", intervalMs: 200 },
	{ frames: ["☆", "✧", "☆", "✧"], message: "Untangling the fairy lights", intervalMs: 150 },
	{ frames: ["🛷", "🦌", "🛷", "🦌"], message: "Hitching the reindeer", intervalMs: 260 },
	{ frames: ["🕯", "✧", "🕯", "✧"], message: "Lighting the candles", intervalMs: 200 },
	{ frames: ["🧦", "🎄", "🧦", "🎄"], message: "Hanging the stockings", intervalMs: 300 },
	{ frames: ["🍪", "🥛", "🍪", "🥛"], message: "Leaving out the cookies", intervalMs: 300 },
	{ frames: ["🔔", "🎶", "🔔", "🎶"], message: "Jingling the bells", intervalMs: 220 },
	{ frames: ["✦", "✧", "✶", "✧"], message: "Polishing the star", intervalMs: 140 },
	{ frames: ["❄", "·", "❄", "·"], message: "Letting it snow", intervalMs: 200 },
]

/** Every phrase the working status line can show (cooking + christmas sets). */
export const COOKING_PHRASES: readonly string[] = [...COOKING_FRAMES, ...CHRISTMAS_COOKING_FRAMES].map(
	(frame) => frame.message,
)

/** The animator frame set for right now: Christmas set during the season,
 *  the cooking set otherwise. Exported for tests. */
export function activeCookingFrames(): readonly {
	readonly frames: readonly string[]
	readonly message: string
	readonly intervalMs: number
}[] {
	return isChristmasActive() ? CHRISTMAS_COOKING_FRAMES : COOKING_FRAMES
}

const DOT_STATES = ["", ".", "..", "..."] as const

const DOT_CYCLE_MS = 500
const MESSAGE_CYCLE_MS = 6000

let _resumeFrameIdx = 0

/**
 * Reset the module-level frame index so tests start from the first animation
 * frame deterministically. Production code should not call this.
 */
export function resetWorkingAnimatorForTest(): void {
	_resumeFrameIdx = 0
}

export interface WorkingAnimator {
	stop(): void
	pause(): void
	resume(): void
}

const BRAILLE_FRAME_MS = 120

/** The braille frame for a moment in time, for text that repaints without its own timer. */
export function brailleFrameAt(nowMs: number): string {
	return BRAILLE_FRAMES[Math.floor(nowMs / BRAILLE_FRAME_MS) % BRAILLE_FRAMES.length] ?? ""
}

export function createWorkingAnimator(onUpdate: (char: string, message: string) => void): WorkingAnimator {
	const FRAMES = activeCookingFrames()
	let frameIdx = _resumeFrameIdx % FRAMES.length
	let spinIdx = 0
	let dotIdx = 0
	let running = false
	let spinId: ReturnType<typeof setInterval> | undefined
	let initId: ReturnType<typeof setTimeout> | undefined
	let dotId: ReturnType<typeof setInterval> | undefined
	let msgId: ReturnType<typeof setInterval> | undefined

	function render() {
		const f = FRAMES[frameIdx]
		onUpdate(f.frames[spinIdx], f.message + DOT_STATES[dotIdx])
	}

	function restartSpin() {
		if (spinId) clearInterval(spinId)
		const interval = FRAMES[frameIdx].intervalMs
		spinId = setInterval(() => {
			const f = FRAMES[frameIdx]
			spinIdx = (spinIdx + 1) % f.frames.length
			onUpdate(f.frames[spinIdx], f.message + DOT_STATES[dotIdx])
		}, interval)
	}

	function scheduleTimers() {
		initId = setTimeout(() => {
			render()
			restartSpin()
		}, 0)

		dotId = setInterval(() => {
			dotIdx = (dotIdx + 1) % DOT_STATES.length
			render()
		}, DOT_CYCLE_MS)

		msgId = setInterval(() => {
			frameIdx = (frameIdx + 1) % FRAMES.length
			spinIdx = 0
			dotIdx = 0
			_resumeFrameIdx = frameIdx
			render()
			restartSpin()
		}, MESSAGE_CYCLE_MS)
	}

	function clearAllTimers() {
		if (initId !== undefined) {
			clearTimeout(initId)
			initId = undefined
		}
		if (spinId !== undefined) {
			clearInterval(spinId)
			spinId = undefined
		}
		if (dotId !== undefined) {
			clearInterval(dotId)
			dotId = undefined
		}
		if (msgId !== undefined) {
			clearInterval(msgId)
			msgId = undefined
		}
	}

	scheduleTimers()
	running = true

	return {
		stop() {
			clearAllTimers()
			_resumeFrameIdx = (frameIdx + 1) % FRAMES.length
			running = false
		},
		pause() {
			if (!running) return
			clearAllTimers()
			running = false
		},
		resume() {
			if (running) return
			scheduleTimers()
			running = true
		},
	}
}
