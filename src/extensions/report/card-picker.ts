import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { Container, isKeyRelease, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { withRawInputCapture } from "../shared-input.js"
import { withTodoCrowding } from "../todos/widget.js"
import { withWorkingHidden } from "../ui.js"
import { barFrame, barInnerWidth } from "./bar-frame.js"

export type ReportCardAction = "review" | "send" | "dismiss"

export async function showReportCardPicker(
	ctx: ExtensionContext,
	draftText: string,
): Promise<ReportCardAction | undefined> {
	try {
		return await withTodoCrowding("report-card", () =>
			withWorkingHidden(ctx, () =>
				withRawInputCapture(() =>
					ctx.ui.custom<ReportCardAction | undefined>(
						(_tui, theme, _keybindings, done) => new ReportCardPickerComponent(theme, draftText, done),
					),
				),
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
			const inner = barInnerWidth(width)
			const body: string[] = []
			for (const row of this.draftText.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(line, inner))) {
				body.push(this.theme.fg("text", row))
			}
			body.push("")
			const explanation = "You see everything before it is sent. The conversation is not included unless you add it."
			for (const row of wrapTextWithAnsi(explanation, inner)) {
				body.push(this.theme.fg("muted", row))
			}
			body.push("")
			const labels = ["Edit first", "Send as written", "Dismiss"]
			for (const [index, label] of labels.entries()) {
				body.push(
					index === this.focusIndex
						? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label))
						: `  ${label}`,
				)
			}
			body.push("")
			for (const row of wrapTextWithAnsi("↑↓ navigate · Enter select · Esc cancel", inner)) {
				body.push(this.theme.fg("dim", row))
			}
			return barFrame(this.theme, width, "Report a problem", body)
		} catch {
			return truncateLinesToWidth(["─".repeat(Math.max(1, width))], Math.max(1, width))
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
				return
			}
			if (!matchesKey(data, Key.enter)) return
			this.finish((["review", "send", "dismiss"] as const)[this.focusIndex])
		} catch {
			// A reporting-only picker never propagates input failures into the run.
		}
	}
}
