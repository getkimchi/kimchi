import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import type { EditorTheme, TUI } from "@earendil-works/pi-tui"
import { Container, isKeyRelease, isKeyRepeat, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { InlineEditor } from "../../components/inline-editor.js"
import { createModalChrome } from "../../components/modal-chrome.js"
import type { GateState } from "../../reporting/gate.js"
import {
	buildUserReport,
	type DiagnosticLine,
	formatUserReport,
	type NotePreparation,
	type OfferKind,
	preparedNoteText,
	type ReportSource,
	type SendResult,
	type UserReport,
} from "../../reporting/user-report.js"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { withRawInputCapture } from "../shared-input.js"

const MAX_HEIGHT_PCT = 0.85
// Frame, choices, hints, and separate scroll-marker rows. Keeping marker space
// outside the viewport means a page boundary never hides a report line.
const REVIEW_CHROME_LINES = 12
const SEND_TIMEOUT_MS = 8_000
export const UNCHECKED_SAVE_WARNING = "Not checked for secrets. Read it before sharing."

export interface ReportScreenDeps {
	prepareNote: (text: string) => Promise<NotePreparation>
	collect: (ctx: ExtensionContext) => DiagnosticLine[]
	send: (report: UserReport) => Promise<SendResult>
	save: (report: UserReport, unchecked: boolean) => string
	gateState: () => GateState
	now: () => number
}

export interface ReportScreenOptions {
	initialNote: string
	source: ReportSource
	trigger?: OfferKind
	previousSessionId?: string
	startAt?: "write" | "check"
	deps: ReportScreenDeps
}

export type ReportScreenResult = "sent" | "saved" | "cancelled"
type Phase = "write" | "check" | "sending"
type Choice = "send" | "save" | "back" | "conversation"

export async function showReportScreen(
	ctx: ExtensionContext,
	options: ReportScreenOptions,
): Promise<ReportScreenResult> {
	try {
		return await withRawInputCapture(() =>
			ctx.ui.custom<ReportScreenResult>(
				(tui, theme, keybindings, done) => new ReportScreenComponent(ctx, tui, theme, keybindings, options, done),
				{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "85%" } },
			),
		)
	} catch {
		try {
			ctx.ui.notify("The report screen could not be opened.", "error")
		} catch {
			// Reporting must never break the run that opened it.
		}
		return "cancelled"
	}
}

export class ReportScreenComponent extends Container {
	private readonly ctx: ExtensionContext
	private readonly tui: TUI
	private readonly theme: Theme
	private readonly options: ReportScreenOptions
	private readonly done: (result: ReportScreenResult) => void
	private readonly editor: InlineEditor
	private phase: Phase = "write"
	private busy = false
	private completed = false
	private report: UserReport | undefined
	private gate: GateState = "allowed"
	private choiceIndex = 0
	private scrollOffset = 0
	private error: string | undefined
	private redactionFailed = false
	private noteTruncated = false
	private reviewShownAt = 0

	constructor(
		ctx: ExtensionContext,
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		options: ReportScreenOptions,
		done: (result: ReportScreenResult) => void,
	) {
		super()
		this.ctx = ctx
		this.tui = tui
		this.theme = theme
		this.options = options
		this.done = done
		const editorTheme: EditorTheme = {
			borderColor: (text: string) => theme.fg("muted", text),
			selectList: {
				selectedPrefix: (text: string) => theme.fg("accent", text),
				selectedText: (text: string) => theme.bold(text),
				description: (text: string) => theme.fg("muted", text),
				scrollInfo: (text: string) => theme.fg("dim", text),
				noMatch: (text: string) => theme.fg("muted", text),
			},
		}
		this.editor = new InlineEditor(tui, editorTheme, keybindings, theme, "Describe what went wrong")
		this.editor.setText(options.initialNote)
		this.editor.focused = true
		if (options.startAt === "check") this.continueToReview()
	}

	private requestRender(): void {
		try {
			this.tui.requestRender()
		} catch {
			// A stale terminal can outlive an in-flight preparation or send.
		}
	}

	private notify(message: string, severity: "info" | "warning" | "error"): void {
		try {
			this.ctx.ui.notify(message, severity)
		} catch {
			// The result is still resolved even if its session has gone away.
		}
	}

	private finish(result: ReportScreenResult): void {
		if (this.completed) return
		this.completed = true
		try {
			this.done(result)
		} catch {
			// Closing an overlay is best-effort during session teardown.
		}
	}

	private sessionId(): string | undefined {
		try {
			return this.ctx.sessionManager.getSessionId()
		} catch {
			return undefined
		}
	}

	private makeReport(message: string): UserReport {
		let diagnostics: DiagnosticLine[] = []
		try {
			diagnostics = this.options.deps.collect(this.ctx)
		} catch {
			// A report with fewer facts is still reviewable and saveable.
		}
		return buildUserReport({
			sessionId: this.sessionId(),
			previousSessionId: this.options.previousSessionId,
			source: this.options.source,
			trigger: this.options.trigger,
			message,
			diagnostics,
		})
	}

	private readGate(): GateState {
		try {
			return this.options.deps.gateState()
		} catch {
			return "denied"
		}
	}

	private choices(): Choice[] {
		const send = this.gate === "allowed" && this.viewportHeight() > 0 ? (["send"] as const) : []
		return [...send, "save", "back", "conversation"]
	}

	private saveReport(report: UserReport, unchecked: boolean): void {
		try {
			const path = this.options.deps.save(report, unchecked)
			this.finish("saved")
			this.notify(`Report saved to ${path}`, "info")
		} catch {
			this.error = "The report could not be saved to a file."
			this.requestRender()
		}
	}

	private showReview(): void {
		this.phase = "check"
		this.reviewShownAt = this.options.deps.now()
	}

	private continueToReview(): void {
		if (this.busy) return
		const typed = this.editor.getExpandedText()
		if (typed.trim().length === 0) {
			this.error = "Write a few words first."
			this.requestRender()
			return
		}
		this.busy = true
		this.error = undefined
		this.redactionFailed = false
		this.noteTruncated = false
		void this.options.deps
			.prepareNote(typed)
			.then((prepared) => {
				if (this.completed) return
				this.noteTruncated = typeof prepared === "string" ? false : prepared.truncated
				this.report = this.makeReport(preparedNoteText(prepared))
				this.gate = this.readGate()
				this.choiceIndex = 0
				this.scrollOffset = 0
				this.showReview()
			})
			.catch(() => {
				if (this.completed) return
				this.redactionFailed = true
				this.error = "Kimchi could not check the note for secrets, so it can't be sent."
			})
			.finally(() => {
				this.busy = false
				this.requestRender()
			})
	}

	private saveUnchecked(): void {
		if (!this.redactionFailed || this.busy) return
		this.saveReport(this.makeReport(this.editor.getExpandedText()), true)
	}

	private updateGate(gate: GateState): void {
		this.gate = gate
		if (this.choiceIndex >= this.selectableChoiceCount())
			this.choiceIndex = Math.max(0, this.selectableChoiceCount() - 1)
	}

	private selectableChoiceCount(): number {
		return this.choices().filter((choice) => choice !== "conversation").length
	}

	private sendWithTimeout(report: UserReport): Promise<SendResult> {
		let timer: NodeJS.Timeout | undefined
		const timeout = new Promise<SendResult>((resolve) => {
			timer = setTimeout(() => resolve("failed"), SEND_TIMEOUT_MS)
			timer.unref()
		})
		return Promise.race([Promise.resolve().then(() => this.options.deps.send(report)), timeout]).finally(() => {
			if (timer !== undefined) clearTimeout(timer)
		})
	}

	private activateChoice(): void {
		if (!this.report) return
		const choice = this.choices()[this.choiceIndex]
		if (choice === "save") {
			this.saveReport(this.report, false)
			return
		}
		if (choice === "back") {
			this.phase = "write"
			this.error = undefined
			this.requestRender()
			return
		}
		if (choice !== "send") return

		const currentGate = this.readGate()
		if (currentGate !== "allowed") {
			this.updateGate(currentGate)
			this.choiceIndex = 0
			this.requestRender()
			return
		}
		this.phase = "sending"
		this.error = undefined
		this.requestRender()
		const report = this.report
		void this.sendWithTimeout(report)
			.then((result) => {
				if (result === "sent") {
					this.finish("sent")
					this.notify(`Report sent. Reference: ${report.sessionId ?? "not available"}`, "info")
					return
				}
				if (result === "denied" || result === "policy_unknown") {
					this.updateGate(result === "denied" ? "denied" : "unknown")
				}
				if (this.completed) {
					this.notify("The report could not be sent. You can save it to a file.", "warning")
					return
				}
				this.showReview()
				this.error = "The report could not be sent. You can save it to a file."
				this.choiceIndex = this.gate === "allowed" ? 1 : 0
				this.requestRender()
			})
			.catch(() => {
				if (this.completed) {
					this.notify("The report could not be sent. You can save it to a file.", "warning")
					return
				}
				this.showReview()
				this.error = "The report could not be sent. You can save it to a file."
				this.choiceIndex = this.gate === "allowed" ? 1 : 0
				this.requestRender()
			})
	}

	private viewportHeight(): number {
		return Math.max(0, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT) - REVIEW_CHROME_LINES)
	}

	private reportRows(contentWidth: number): string[] {
		if (!this.report) return []
		return formatUserReport(this.report).flatMap((line) => wrapTextWithAnsi(line, Math.max(1, contentWidth)))
	}

	private gateSentence(): string | undefined {
		if (this.gate === "denied") return "Your organization has turned reports off."
		if (this.gate === "unknown") return "Kimchi could not check your organization's policy, so it can't send."
		return undefined
	}

	private renderWrite(): string[] {
		const { emptyRow, contentRow, measuredRow, topBorder, bottomBorder, contentWidth } = createModalChrome(
			this.theme,
			Math.max(1, this.lastWidth),
		)
		const prompt = "What went wrong?"
		const explanation = "Next you see exactly what will be sent."
		const hint = "[Enter] Continue  [Shift+Enter] New line  [Esc] Cancel"
		const lines = [
			topBorder("Report a problem"),
			emptyRow,
			contentRow(this.theme.fg("text", prompt), prompt),
			...this.editor.render(contentWidth).map(measuredRow),
			emptyRow,
			measuredRow(this.theme.fg("muted", explanation)),
			...(this.error ? [measuredRow(this.theme.fg("error", this.error))] : []),
			...(this.busy ? [measuredRow(this.theme.fg("muted", "Checking the note for secrets…"))] : []),
			emptyRow,
			measuredRow(this.theme.fg("dim", hint)),
			...(this.redactionFailed ? [measuredRow(this.theme.fg("dim", "[Ctrl+S] Save only the note, as typed"))] : []),
			emptyRow,
			bottomBorder,
		]
		return truncateLinesToWidth(lines, this.lastWidth)
	}

	private lastWidth = 80

	private renderCheck(): string[] {
		const { emptyRow, measuredRow, topBorder, bottomBorder, contentWidth } = createModalChrome(
			this.theme,
			this.lastWidth,
		)
		const reportRows = this.reportRows(contentWidth)
		const viewport = this.viewportHeight()
		const maxScroll = Math.max(0, reportRows.length - viewport)
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll))
		const visible = reportRows.slice(this.scrollOffset, this.scrollOffset + viewport)
		const lines = [topBorder("This is everything that will be sent")]
		if (this.scrollOffset > 0) lines.push(measuredRow(this.theme.fg("dim", `↑ ${this.scrollOffset} more`)))
		for (const text of visible) lines.push(text.length === 0 ? emptyRow : measuredRow(this.theme.fg("text", text)))
		if (this.scrollOffset < maxScroll) {
			const remaining = reportRows.length - this.scrollOffset - viewport
			lines.push(measuredRow(this.theme.fg("dim", `↓ ${remaining} more`)))
		}
		lines.push(emptyRow)
		if (viewport === 0)
			lines.push(measuredRow(this.theme.fg("warning", "Make the terminal larger to check the report.")))
		const gateSentence = this.gateSentence()
		if (gateSentence) lines.push(measuredRow(this.theme.fg("warning", gateSentence)))
		if (this.error) lines.push(measuredRow(this.theme.fg("error", this.error)))
		if (this.noteTruncated) lines.push(measuredRow(this.theme.fg("warning", "Note shortened to 4,000 characters.")))
		for (const [index, choice] of this.choices().entries()) {
			if (choice === "conversation") {
				lines.push(measuredRow(this.theme.fg("dim", "  Include the conversation (not available yet)")))
				continue
			}
			const label = choice === "send" ? "Send" : choice === "save" ? "Save to a file" : "Back"
			const styled =
				index === this.choiceIndex
					? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label))
					: `  ${label}`
			lines.push(measuredRow(styled))
		}
		lines.push(
			emptyRow,
			measuredRow(this.theme.fg("dim", "[Enter] Select  [↑↓] Navigate  [PgUp/PgDn] Scroll  [Esc] Back")),
			emptyRow,
			bottomBorder,
		)
		return truncateLinesToWidth(lines, this.lastWidth)
	}

	override render(width: number): string[] {
		try {
			this.lastWidth = Math.max(1, width)
			this.editor.focused = this.phase === "write"
			if (this.phase === "write") return this.renderWrite()
			if (this.phase === "sending") {
				const { emptyRow, measuredRow, topBorder, bottomBorder } = createModalChrome(this.theme, this.lastWidth)
				return truncateLinesToWidth(
					[
						topBorder("Report a problem"),
						emptyRow,
						measuredRow(this.theme.fg("text", "Sending… this can take a few seconds.")),
						emptyRow,
						bottomBorder,
					],
					this.lastWidth,
				)
			}
			return this.renderCheck()
		} catch {
			// Degenerate terminal geometry must not affect the underlying run.
			return truncateLinesToWidth(["╭─╮", "│ │", "╰─╯"], Math.max(1, width))
		}
	}

	handleInput(data: string): void {
		try {
			if (isKeyRelease(data) || isKeyRepeat(data)) return
			if (this.phase === "sending") return
			if (this.phase === "write") {
				if (matchesKey(data, Key.escape)) {
					this.finish("cancelled")
					return
				}
				if (matchesKey(data, Key.ctrl("s"))) {
					this.saveUnchecked()
					return
				}
				if (matchesKey(data, Key.enter)) {
					this.continueToReview()
					return
				}
				if (!this.busy) this.editor.handleInput(data)
				return
			}

			this.updateGate(this.readGate())
			if (matchesKey(data, Key.escape)) {
				this.phase = "write"
				this.error = undefined
				this.requestRender()
				return
			}
			const viewport = this.viewportHeight()
			const contentWidth = createModalChrome(this.theme, this.lastWidth).contentWidth
			const maxScroll = Math.max(0, this.reportRows(contentWidth).length - viewport)
			const pageStep = Math.max(1, viewport - 1)
			if (matchesKey(data, Key.pageUp)) {
				this.scrollOffset = Math.max(0, this.scrollOffset - pageStep)
				return
			}
			if (matchesKey(data, Key.pageDown)) {
				this.scrollOffset = Math.min(maxScroll, this.scrollOffset + pageStep)
				return
			}
			if (matchesKey(data, Key.up)) {
				this.choiceIndex = Math.max(0, this.choiceIndex - 1)
				return
			}
			if (matchesKey(data, Key.down)) {
				this.choiceIndex = Math.min(this.selectableChoiceCount() - 1, this.choiceIndex + 1)
				return
			}
			if (matchesKey(data, Key.enter)) {
				const choice = this.choices()[this.choiceIndex]
				const now = this.options.deps.now()
				if ((choice === "send" || choice === "save") && now - this.reviewShownAt < 1_000) {
					// Terminals without repeat events need a quiet interval before a consequential choice.
					this.reviewShownAt = now
					return
				}
				this.activateChoice()
			}
		} catch {
			// Input handling is reporting-only and never escapes into the agent.
		}
	}
}
