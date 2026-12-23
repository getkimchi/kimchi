import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import type { EditorTheme, TUI } from "@earendil-works/pi-tui"
import { Container, isKeyRelease, isKeyRepeat, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { InlineEditor } from "../../components/inline-editor.js"
import type { GateState } from "../../reporting/gate.js"
import type { SystemFacts } from "../../reporting/record.js"
import type { SessionFacts, TrailStep } from "../../reporting/session-trail.js"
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
import { withTodoCrowding } from "../todos/widget.js"
import { withWorkingHidden } from "../ui.js"
import { barFrame, barInnerWidth } from "./bar-frame.js"

const MAX_HEIGHT_PCT = 0.85
const SEND_TIMEOUT_MS = 8_000
export const UNCHECKED_SAVE_WARNING = "Not checked for secrets. Read it before sharing."

export interface ReportScreenDeps {
	prepareNote: (text: string) => Promise<NotePreparation>
	collect: (ctx: ExtensionContext) => DiagnosticLine[]
	context: (ctx: ExtensionContext) => {
		organizationId?: string
		system?: SystemFacts
		session?: SessionFacts
		trail?: readonly TrailStep[]
	}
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
type Choice = "send" | "save" | "edit"

export async function showReportScreen(
	ctx: ExtensionContext,
	options: ReportScreenOptions,
): Promise<ReportScreenResult> {
	try {
		return await withTodoCrowding("report", () =>
			withWorkingHidden(ctx, () =>
				withRawInputCapture(() =>
					ctx.ui.custom<ReportScreenResult>(
						(tui, theme, keybindings, done) => new ReportScreenComponent(ctx, tui, theme, keybindings, options, done),
					),
				),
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
	private selectedChoice: Choice = "send"
	private scrollOffset = 0
	private error: string | undefined
	private redactionFailed = false
	private noteTruncated = false
	private reviewShownAt = 0
	private sendFits = true
	private lastWidth = 80

	/**
	 * In full-screen mode the page keys scroll the chat unless the focused component claims them.
	 * The review pages its own content; the other steps leave the keys to the chat.
	 */
	get capturesViewportInput(): boolean {
		return this.phase === "check"
	}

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
			// Closing the screen is best-effort during session teardown.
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
		let context: ReturnType<ReportScreenDeps["context"]> = {}
		try {
			context = this.options.deps.context(this.ctx)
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
			...context,
		})
	}

	private readGate(): GateState {
		try {
			return this.options.deps.gateState()
		} catch {
			return "denied"
		}
	}

	private choices(sendFits = this.sendFits): Choice[] {
		return [...(this.gate === "allowed" && sendFits ? (["send"] as const) : []), "save", "edit"]
	}

	private currentChoice(choices = this.choices()): Choice {
		if (!choices.includes(this.selectedChoice)) this.selectedChoice = "save"
		return this.selectedChoice
	}

	private selectChoice(choice: Choice): void {
		this.selectedChoice = choice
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
				this.scrollOffset = 0
				this.selectChoice(this.gate === "allowed" ? "send" : "save")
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
		this.currentChoice()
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
		const choice = this.currentChoice()
		if (choice === "edit") {
			this.phase = "write"
			this.error = undefined
			this.requestRender()
			return
		}
		if (choice === "save") {
			this.saveReport(this.report, false)
			return
		}
		if (choice !== "send") return

		const currentGate = this.readGate()
		if (currentGate !== "allowed") {
			this.updateGate(currentGate)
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
				this.selectChoice("save")
				this.requestRender()
			})
			.catch(() => {
				if (this.completed) {
					this.notify("The report could not be sent. You can save it to a file.", "warning")
					return
				}
				this.showReview()
				this.error = "The report could not be sent. You can save it to a file."
				this.selectChoice("save")
				this.requestRender()
			})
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

	private choiceRow(selected: boolean, label: string): string {
		return selected ? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label)) : `  ${label}`
	}

	private reviewLines(contentWidth: number, sendFits: boolean): { footer: string[]; viewport: number } {
		const maxRows = Math.max(1, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT))
		const buildFooter = (reportTooSmall: boolean): string[] => {
			const footer: string[] = []
			if (reportTooSmall) {
				for (const row of wrapTextWithAnsi("Make the terminal larger to check the report.", contentWidth)) {
					footer.push(this.theme.fg("warning", row))
				}
			}
			const gateSentence = this.gateSentence()
			if (gateSentence) {
				for (const row of wrapTextWithAnsi(gateSentence, contentWidth)) {
					footer.push(this.theme.fg("warning", row))
				}
			}
			if (this.error) {
				for (const row of wrapTextWithAnsi(this.error, contentWidth)) {
					footer.push(this.theme.fg("error", row))
				}
			}
			if (this.noteTruncated) {
				for (const row of wrapTextWithAnsi("Note shortened to 4,000 characters.", contentWidth)) {
					footer.push(this.theme.fg("warning", row))
				}
			}
			const choices = this.choices(sendFits)
			const selectedChoice = this.currentChoice(choices)
			const labels: Record<Choice, string> = {
				send: "Send",
				save: "Save to a file",
				edit: "Edit the report",
			}
			for (const choice of choices) footer.push(this.choiceRow(choice === selectedChoice, labels[choice]))
			footer.push(this.theme.fg("dim", "  Include the conversation (not available yet)"))
			footer.push("")
			for (const row of wrapTextWithAnsi(
				"↑↓ navigate · Enter select · PgUp/PgDn scroll · ← back · Esc cancel",
				contentWidth,
			)) {
				footer.push(this.theme.fg("dim", row))
			}
			return footer
		}
		// Three frame rows, a heading, two reserved scroll marks, and a separating empty row.
		const fixedOutsideFooter = 7
		let footer = buildFooter(false)
		let viewport = Math.max(0, maxRows - fixedOutsideFooter - footer.length)
		if (viewport === 0) {
			footer = buildFooter(true)
			viewport = Math.max(0, maxRows - fixedOutsideFooter - footer.length)
		}
		return { footer, viewport }
	}

	private reviewLayout(contentWidth: number) {
		let sendFits = this.gate === "allowed"
		let layout = this.reviewLines(contentWidth, sendFits)
		if (layout.viewport === 0 && sendFits) {
			sendFits = false
			layout = this.reviewLines(contentWidth, false)
		}
		this.sendFits = sendFits
		return layout
	}

	private renderWrite(): string[] {
		const inner = barInnerWidth(this.lastWidth)
		const body: string[] = [this.theme.fg("text", "What went wrong?"), ...this.editor.render(inner), ""]
		for (const row of wrapTextWithAnsi("Next you see exactly what will be sent.", inner)) {
			body.push(this.theme.fg("muted", row))
		}
		if (this.error) {
			for (const row of wrapTextWithAnsi(this.error, inner)) body.push(this.theme.fg("error", row))
		}
		if (this.busy) {
			for (const row of wrapTextWithAnsi("Checking the note for secrets…", inner)) {
				body.push(this.theme.fg("muted", row))
			}
		}
		body.push("")
		for (const row of wrapTextWithAnsi("Enter continue · Shift+Enter new line · Esc cancel", inner)) {
			body.push(this.theme.fg("dim", row))
		}
		if (this.redactionFailed) {
			for (const row of wrapTextWithAnsi("Ctrl+S save only the note, as typed", inner)) {
				body.push(this.theme.fg("dim", row))
			}
		}
		return barFrame(this.theme, this.lastWidth, "Report a problem", body)
	}

	private renderCheck(): string[] {
		const inner = barInnerWidth(this.lastWidth)
		const { footer, viewport } = this.reviewLayout(inner)
		const reportRows = this.reportRows(inner)
		const maxScroll = viewport === 0 ? 0 : Math.max(0, reportRows.length - viewport)
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll))
		const visible = reportRows.slice(this.scrollOffset, this.scrollOffset + viewport)
		const body: string[] = [this.theme.fg("text", "This is everything that will be sent")]
		if (this.scrollOffset > 0) body.push(this.theme.fg("dim", `↑ ${this.scrollOffset} more`))
		for (const text of visible) body.push(text === "" ? "" : this.theme.fg("text", text))
		if (this.scrollOffset < maxScroll) {
			const remaining = reportRows.length - this.scrollOffset - viewport
			body.push(this.theme.fg("dim", `↓ ${remaining} more`))
		}
		body.push("", ...footer)
		return barFrame(this.theme, this.lastWidth, "Report a problem", body)
	}

	override render(width: number): string[] {
		try {
			this.lastWidth = Math.max(1, width)
			this.editor.focused = this.phase === "write"
			if (this.phase === "write") return this.renderWrite()
			if (this.phase === "sending") {
				return barFrame(this.theme, this.lastWidth, "Report a problem", [
					this.theme.fg("text", "Sending… this can take a few seconds."),
				])
			}
			return this.renderCheck()
		} catch {
			// Degenerate terminal geometry must not affect the underlying run.
			return truncateLinesToWidth(["─".repeat(Math.max(1, width))], Math.max(1, width))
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

			const choiceBeforeGate = this.selectedChoice
			this.updateGate(this.readGate())
			if (matchesKey(data, Key.enter) && choiceBeforeGate === "send" && this.gate !== "allowed") return
			if (matchesKey(data, Key.escape)) {
				this.finish("cancelled")
				return
			}
			if (matchesKey(data, Key.left)) {
				this.phase = "write"
				this.error = undefined
				this.requestRender()
				return
			}
			if (data === " ") return
			const inner = barInnerWidth(this.lastWidth)
			const viewport = this.reviewLayout(inner).viewport
			const maxScroll = viewport === 0 ? 0 : Math.max(0, this.reportRows(inner).length - viewport)
			const pageStep = Math.max(1, viewport - 1)
			if (matchesKey(data, Key.pageUp)) {
				this.scrollOffset = Math.max(0, this.scrollOffset - pageStep)
				return
			}
			if (matchesKey(data, Key.pageDown)) {
				this.scrollOffset = Math.min(maxScroll, this.scrollOffset + pageStep)
				return
			}
			const choices = this.choices()
			const choiceIndex = choices.indexOf(this.currentChoice(choices))
			if (matchesKey(data, Key.up)) {
				this.selectedChoice = choices[Math.max(0, choiceIndex - 1)] ?? "save"
				return
			}
			if (matchesKey(data, Key.down)) {
				this.selectedChoice = choices[Math.min(choices.length - 1, choiceIndex + 1)] ?? "save"
				return
			}
			if (matchesKey(data, Key.enter)) {
				const choice = this.currentChoice(choices)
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
