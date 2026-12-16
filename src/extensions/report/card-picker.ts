import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { Container, isKeyRelease, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { createModalChrome } from "../../components/modal-chrome.js"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { withRawInputCapture } from "../shared-input.js"

export type ReportCardAction = "review" | "send" | "dismiss"

export async function showReportCardPicker(
	ctx: ExtensionContext,
	draftText: string,
): Promise<ReportCardAction | undefined> {
	try {
		return await withRawInputCapture(() =>
			ctx.ui.custom<ReportCardAction | undefined>(
				(_tui, theme, _keybindings, done) => new ReportCardPickerComponent(theme, draftText, done),
				{ overlay: true, overlayOptions: { anchor: "center", width: "60%", maxHeight: "80%" } },
			),
		)
	} catch {
		return undefined
	}
}

export class ReportCardPickerComponent extends Container {
	private readonly theme: Theme
	private readonly draftText: string
	private readonly done: (action: ReportCardAction | undefined) => void
	private focusIndex = 0
	private confirmingSend = false
	private completed = false

	constructor(theme: Theme, draftText: string, done: (action: ReportCardAction | undefined) => void) {
		super()
		this.theme = theme
		this.draftText = draftText
		this.done = done
	}

	private finish(action: ReportCardAction | undefined): void {
		if (this.completed) return
		this.completed = true
		this.done(action)
	}

	override render(width: number): string[] {
		try {
			const { emptyRow, measuredRow, topBorder, bottomBorder, contentWidth } = createModalChrome(
				this.theme,
				Math.max(1, width),
			)
			const lines = [topBorder("Report a problem"), emptyRow]
			for (const row of this.draftText.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(line, contentWidth))) {
				lines.push(measuredRow(this.theme.fg("text", row)))
			}
			lines.push(emptyRow)
			const explanation = "Sends this text and the diagnostics, never the conversation. Review shows everything."
			for (const row of wrapTextWithAnsi(explanation, contentWidth)) {
				lines.push(measuredRow(this.theme.fg("muted", row)))
			}
			lines.push(emptyRow)
			const labels = ["Review", this.confirmingSend ? "Press Enter again to send" : "Send as written", "Dismiss"]
			for (const [index, label] of labels.entries()) {
				const styled =
					index === this.focusIndex
						? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label))
						: `  ${label}`
				lines.push(measuredRow(styled))
			}
			lines.push(
				emptyRow,
				measuredRow(this.theme.fg("dim", "[Enter] Select  [↑↓] Navigate  [Esc] Cancel")),
				emptyRow,
				bottomBorder,
			)
			return truncateLinesToWidth(lines, Math.max(1, width))
		} catch {
			return truncateLinesToWidth(["╭─╮", "│ │", "╰─╯"], Math.max(1, width))
		}
	}

	handleInput(data: string): void {
		try {
			if (isKeyRelease(data) || this.completed) return
			if (matchesKey(data, Key.escape)) {
				this.finish(undefined)
				return
			}
			if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
				const direction = matchesKey(data, Key.up) ? -1 : 1
				this.focusIndex = Math.max(0, Math.min(2, this.focusIndex + direction))
				this.confirmingSend = false
				return
			}
			if (!matchesKey(data, Key.enter)) return
			if (this.focusIndex === 1 && !this.confirmingSend) {
				this.confirmingSend = true
				return
			}
			this.finish((["review", "send", "dismiss"] as const)[this.focusIndex])
		} catch {
			// A reporting-only picker never propagates input failures into the run.
		}
	}
}
