import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth } from "@earendil-works/pi-tui"

export interface ProgressRowState {
	spinnerFrame: string
	phase: string
	suffix: string
}

/**
 * Single-line widget above the editor. Reads its state through a getter, so
 * the setWidget factory creates it once and later renders pick up new text.
 */
export class ProgressRow {
	constructor(
		private readonly getState: () => ProgressRowState,
		private readonly theme: Theme,
	) {}

	render(width: number): string[] {
		const { spinnerFrame, phase, suffix } = this.getState()
		if (!phase) return []
		const line = `${this.theme.fg("accent", spinnerFrame)} ${this.theme.fg("muted", `${phase}${suffix}`)}`
		return [truncateToWidth(line, Math.max(1, width), this.theme.fg("dim", "..."))]
	}

	invalidate(): void {}
}

export const SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const SPIN_MS = 100

export interface InlineProgress {
	setPhase(text: string): void
	/** Stored only: the next spinner tick paints it, so a burst of updates costs no extra renders. */
	setSuffix(text: string): void
	stop(): void
}

/**
 * Mount a progress row above the editor until stop(). The spinner keeps
 * ticking through steps that report nothing, such as network calls.
 */
export function mountInlineProgress(ui: Pick<ExtensionUIContext, "setWidget">, key: string): InlineProgress {
	let phase = ""
	let suffix = ""
	let frame = 0
	let stopped = false
	let tui: { requestRender(force?: boolean): void } | undefined

	const getState = () => ({ spinnerFrame: SPIN_FRAMES[frame], phase, suffix })

	ui.setWidget(
		key,
		(t, theme) => {
			tui = t
			return new ProgressRow(getState, theme)
		},
		{ placement: "aboveEditor" },
	)

	const id = setInterval(() => {
		frame = (frame + 1) % SPIN_FRAMES.length
		tui?.requestRender()
	}, SPIN_MS)

	return {
		setPhase(text) {
			if (stopped) return
			phase = text
			suffix = ""
			tui?.requestRender()
		},
		setSuffix(text) {
			if (stopped) return
			suffix = text
		},
		stop() {
			if (stopped) return
			stopped = true
			clearInterval(id)
			ui.setWidget(key, undefined, { placement: "aboveEditor" })
		},
	}
}
