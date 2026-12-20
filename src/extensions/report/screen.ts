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
	type ReportConversation,
	type ReportSource,
	type SendResult,
	type UserReport,
} from "../../reporting/user-report.js"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { withRawInputCapture } from "../shared-input.js"
import { ConversationError, type ConversationFailureReason } from "./conversation.js"
import { ConversationReader } from "./conversation-reader.js"

const MAX_HEIGHT_PCT = 0.85
const CONVERSATION_EXPLANATION =
	"Your messages, the model's answers and reasoning, commands, their output and file contents. Secrets and personal data are removed, but this can miss some (a password in a sentence, for example), and paths and project names stay. Read it before you send. Images, project instruction files, memories and subagent results are left out, but the model's answers and reasoning can repeat parts of them."
const SEND_TIMEOUT_MS = 8_000
const CONVERSATION_SEND_TIMEOUT_MS = 65_000
export const UNCHECKED_SAVE_WARNING = "Not checked for secrets. Read it before sharing."

const CONVERSATION_FAILURE_EXPLANATIONS: Record<ConversationFailureReason, string> = {
	image: "an image could not be removed",
	home: "a home directory could not be removed",
	user: "a user name could not be removed",
	size: "the conversation is too large",
	time: "checking took too long",
	cancelled: "checking was cancelled",
	redaction: "secret checking failed",
	other: "an unexpected error",
}

export interface ReportScreenDeps {
	prepareNote: (text: string, ctx: ExtensionContext) => Promise<NotePreparation>
	collect: (ctx: ExtensionContext) => DiagnosticLine[]
	buildConversation: (ctx: ExtensionContext, signal: AbortSignal) => Promise<ReportConversation>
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
type Phase = "write" | "check" | "conversation" | "sending"
type Choice = "send" | "include" | "read" | "save" | "back"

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
	private selectedChoice: Choice = "send"
	private scrollOffset = 0
	private error: string | undefined
	private redactionFailed = false
	private noteTruncated = false
	private reviewShownAt = 0
	private includeConversation = false
	private preparingConversation = false
	private preparationController: AbortController | undefined
	private preparationGeneration = 0
	private preparedConversation: ReportConversation | undefined
	private reader: ConversationReader | undefined
	private sendFits = true
	private lastWidth = 80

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

	private cancelPreparation(): void {
		this.preparationGeneration++
		this.preparationController?.abort()
		this.preparationController = undefined
		this.preparingConversation = false
	}

	private finish(result: ReportScreenResult): void {
		if (this.completed) return
		this.completed = true
		this.cancelPreparation()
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
			...(this.includeConversation && this.preparedConversation ? { conversation: this.preparedConversation } : {}),
		})
	}

	private rebuildReport(): void {
		if (this.report) this.report = this.makeReport(this.report.message)
	}

	private readGate(): GateState {
		try {
			return this.options.deps.gateState()
		} catch {
			return "denied"
		}
	}

	private choices(sendFits = this.sendFits): Choice[] {
		return [
			...(this.gate === "allowed" && sendFits ? (["send"] as const) : []),
			"include",
			...(this.includeConversation && this.preparedConversation && !this.preparingConversation
				? (["read"] as const)
				: []),
			"save",
			"back",
		]
	}

	private currentChoice(choices = this.choices()): Choice {
		if (!choices.includes(this.selectedChoice)) this.selectedChoice = "include"
		return this.selectedChoice
	}

	private selectChoice(choice: Choice): void {
		this.selectedChoice = choice
	}

	private saveReport(report: UserReport, unchecked: boolean): void {
		try {
			const path = this.options.deps.save(report, unchecked)
			this.finish("saved")
			this.notify(
				report.conversation ? `Report saved to ${path}, conversation beside it as .jsonl` : `Report saved to ${path}`,
				"info",
			)
		} catch {
			this.error = "The report could not be saved to a file."
			this.requestRender()
		}
	}

	private showReview(): void {
		this.phase = "check"
		this.reviewShownAt = this.options.deps.now()
	}

	private startConversationPreparation(): void {
		if (!this.report || this.completed) return
		this.cancelPreparation()
		this.includeConversation = true
		this.preparedConversation = undefined
		this.rebuildReport()
		this.error = undefined
		this.preparingConversation = true
		const generation = this.preparationGeneration
		const controller = new AbortController()
		this.preparationController = controller
		this.selectChoice("include")
		void this.options.deps
			.buildConversation(this.ctx, controller.signal)
			.then((conversation) => {
				if (
					this.completed ||
					generation !== this.preparationGeneration ||
					!this.includeConversation ||
					this.phase === "write"
				)
					return
				this.preparedConversation = conversation
				this.preparingConversation = false
				this.preparationController = undefined
				this.rebuildReport()
				this.selectChoice("include")
				this.reviewShownAt = this.options.deps.now()
			})
			.catch((error: unknown) => {
				if (this.completed || generation !== this.preparationGeneration || !this.includeConversation) return
				this.preparingConversation = false
				this.preparationController = undefined
				this.includeConversation = false
				this.preparedConversation = undefined
				this.rebuildReport()
				const reason = error instanceof ConversationError ? error.reason : "other"
				this.error = `Kimchi could not check the conversation for secrets, so it can't be included (${CONVERSATION_FAILURE_EXPLANATIONS[reason]}).`
			})
			.finally(() => {
				if (generation === this.preparationGeneration && !this.completed) {
					this.reviewShownAt = this.options.deps.now()
					this.requestRender()
				}
			})
	}

	private toggleConversation(): void {
		if (this.includeConversation) {
			this.cancelPreparation()
			this.includeConversation = false
			this.preparedConversation = undefined
			this.rebuildReport()
			this.error = undefined
			this.requestRender()
			return
		}
		this.startConversationPreparation()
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
			.prepareNote(typed, this.ctx)
			.then((prepared) => {
				if (this.completed) return
				this.noteTruncated = typeof prepared === "string" ? false : prepared.truncated
				this.report = this.makeReport(preparedNoteText(prepared))
				this.gate = this.readGate()
				this.selectedChoice = this.gate === "allowed" ? "send" : "include"
				this.scrollOffset = 0
				this.showReview()
				if (this.includeConversation && !this.preparedConversation && !this.preparingConversation) {
					this.startConversationPreparation()
				}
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
		// The unchecked Ctrl+S path deliberately ignores any prepared conversation.
		const report = buildUserReport({
			sessionId: this.sessionId(),
			previousSessionId: this.options.previousSessionId,
			source: this.options.source,
			trigger: this.options.trigger,
			message: this.editor.getExpandedText(),
			diagnostics: (() => {
				try {
					return this.options.deps.collect(this.ctx)
				} catch {
					return []
				}
			})(),
		})
		this.saveReport(report, true)
	}

	private updateGate(gate: GateState): void {
		this.gate = gate
		this.currentChoice()
	}

	private backToNote(): void {
		if (this.preparingConversation) this.cancelPreparation()
		this.phase = "write"
		this.error = undefined
		this.requestRender()
	}

	private sendWithTimeout(report: UserReport): Promise<SendResult> {
		let timer: NodeJS.Timeout | undefined
		const timeout = new Promise<SendResult>((resolve) => {
			timer = setTimeout(
				() => resolve("failed"),
				report.conversation === undefined ? SEND_TIMEOUT_MS : CONVERSATION_SEND_TIMEOUT_MS,
			)
			timer.unref()
		})
		return Promise.race([Promise.resolve().then(() => this.options.deps.send(report)), timeout]).finally(() => {
			if (timer !== undefined) clearTimeout(timer)
		})
	}

	private activateChoice(): void {
		if (!this.report) return
		const choice = this.currentChoice()
		if (choice === "include") {
			this.toggleConversation()
			return
		}
		if (choice === "back") {
			this.backToNote()
			return
		}
		if (this.preparingConversation) return
		if (choice === "read" && this.report.conversation) {
			this.reader = new ConversationReader(this.report.conversation.text)
			this.phase = "conversation"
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
				if (result === "sent" || result === "sent_conversation_unsure") {
					this.finish("sent")
					if (result === "sent_conversation_unsure") {
						this.notify(
							`Report sent, but Sentry may not have kept the conversation. Reference: ${report.sessionId ?? "not available"}`,
							"warning",
						)
					} else this.notify(`Report sent. Reference: ${report.sessionId ?? "not available"}`, "info")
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

	private reviewLines(
		measuredRow: (text: string) => string,
		emptyRow: string,
		contentWidth: number,
		sendFits: boolean,
	): { footer: string[]; viewport: number } {
		const footer: string[] = []
		const gateSentence = this.gateSentence()
		if (gateSentence) {
			for (const row of wrapTextWithAnsi(gateSentence, contentWidth))
				footer.push(measuredRow(this.theme.fg("warning", row)))
		}
		if (this.error) {
			for (const row of wrapTextWithAnsi(this.error, contentWidth))
				footer.push(measuredRow(this.theme.fg("error", row)))
		}
		if (this.noteTruncated) {
			footer.push(measuredRow(this.theme.fg("warning", "Note shortened to 4,000 characters.")))
		}
		const choices = this.choices(sendFits)
		const selectedChoice = this.currentChoice(choices)
		for (const choice of choices) {
			const label =
				choice === "send"
					? "Send"
					: choice === "include"
						? this.preparingConversation
							? "[…] Preparing the conversation…"
							: `${this.includeConversation ? "[x]" : "[ ]"} Include the conversation`
						: choice === "read"
							? "Read the conversation"
							: choice === "save"
								? "Save to a file"
								: "Back"
			const styled =
				choice === selectedChoice
					? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label))
					: `  ${label}`
			footer.push(measuredRow(styled))
		}
		if (this.includeConversation) {
			for (const row of wrapTextWithAnsi(CONVERSATION_EXPLANATION, contentWidth)) {
				footer.push(measuredRow(this.theme.fg("muted", row)))
			}
		}
		footer.push(emptyRow)
		for (const row of wrapTextWithAnsi("[Enter] Select  [↑↓] Navigate  [PgUp/PgDn] Scroll  [Esc] Back", contentWidth)) {
			footer.push(measuredRow(this.theme.fg("dim", row)))
		}
		footer.push(emptyRow)
		// Top/bottom frame, separating blank, and two independently rendered scroll markers.
		const viewport = Math.max(0, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT) - footer.length - 5)
		return { footer, viewport }
	}

	private reviewLayout(contentWidth: number, measuredRow: (text: string) => string, emptyRow: string) {
		let sendFits = this.gate === "allowed" && (!this.includeConversation || this.conversationViewport() > 0)
		let layout = this.reviewLines(measuredRow, emptyRow, contentWidth, sendFits)
		if (layout.viewport === 0 && sendFits) {
			sendFits = false
			layout = this.reviewLines(measuredRow, emptyRow, contentWidth, false)
		}
		this.sendFits = sendFits
		return layout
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

	private renderCheck(): string[] {
		const { emptyRow, measuredRow, topBorder, bottomBorder, contentWidth } = createModalChrome(
			this.theme,
			this.lastWidth,
		)
		const { footer, viewport } = this.reviewLayout(contentWidth, measuredRow, emptyRow)
		const reportRows = this.reportRows(contentWidth)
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
		if (viewport === 0 || (this.includeConversation && this.conversationViewport() === 0)) {
			const warning =
				this.includeConversation && this.conversationViewport() === 0
					? "Make the terminal larger to read the conversation."
					: "Make the terminal larger to check the report."
			lines.push(measuredRow(this.theme.fg("warning", warning)))
		}
		lines.push(...footer, bottomBorder)
		return truncateLinesToWidth(lines, this.lastWidth)
	}

	private conversationViewport(): number {
		return Math.max(0, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT) - 8)
	}

	private renderConversation(): string[] {
		const { emptyRow, measuredRow, topBorder, bottomBorder, contentWidth } = createModalChrome(
			this.theme,
			this.lastWidth,
		)
		if (!this.reader) return [topBorder("The conversation that will be sent"), bottomBorder]
		this.reader.setWidth(contentWidth)
		const viewport = this.conversationViewport()
		const visible = this.reader.visibleRows(viewport)
		const lines = [topBorder("The conversation that will be sent")]
		if (viewport === 0) {
			lines.push(
				measuredRow(this.theme.fg("warning", "Make the terminal larger to read the conversation.")),
				emptyRow,
				measuredRow(this.theme.fg("dim", "[Esc/Enter] Back")),
				bottomBorder,
			)
			return truncateLinesToWidth(lines, this.lastWidth)
		}
		if (visible.before) lines.push(measuredRow(this.theme.fg("dim", "↑ more")))
		for (const row of visible.rows) lines.push(row.length === 0 ? emptyRow : measuredRow(this.theme.fg("text", row)))
		if (visible.after) lines.push(measuredRow(this.theme.fg("dim", "↓ more")))
		lines.push(
			emptyRow,
			measuredRow(
				this.theme.fg(
					"muted",
					this.reader.entry === 0
						? "Header"
						: `Entry ${this.reader.entry} of ${Math.max(0, this.reader.entryCount - 1)}`,
				),
			),
			measuredRow(this.theme.fg("dim", "[↑↓] Line  [PgUp/PgDn] Page  [Home/End]  [Esc/Enter] Back")),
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
			if (this.phase === "conversation") return this.renderConversation()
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

	private handleConversationInput(data: string): void {
		if (!this.reader) return
		const viewport = this.conversationViewport()
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
			this.phase = "check"
			this.reader = undefined
			this.selectChoice(this.gate === "allowed" ? "send" : "include")
			this.reviewShownAt = this.options.deps.now()
			this.requestRender()
		} else if (matchesKey(data, Key.up)) this.reader.moveLines(-1)
		else if (matchesKey(data, Key.down)) this.reader.moveLines(1)
		else if (matchesKey(data, Key.pageUp)) this.reader.movePages(-viewport)
		else if (matchesKey(data, Key.pageDown)) this.reader.movePages(viewport)
		else if (matchesKey(data, Key.home)) this.reader.home()
		else if (matchesKey(data, Key.end)) this.reader.end()
	}

	handleInput(data: string): void {
		try {
			if (isKeyRelease(data) || isKeyRepeat(data)) return
			if (this.phase === "sending") return
			if (this.phase === "conversation") {
				this.handleConversationInput(data)
				return
			}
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
				this.backToNote()
				return
			}
			const contentWidth = createModalChrome(this.theme, this.lastWidth).contentWidth
			const measuredRow = (text: string) => text
			const viewport = this.reviewLayout(contentWidth, measuredRow, "").viewport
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
			const choices = this.choices()
			const choiceIndex = choices.indexOf(this.currentChoice(choices))
			if (matchesKey(data, Key.up)) {
				this.selectedChoice = choices[Math.max(0, choiceIndex - 1)] ?? "include"
				return
			}
			if (matchesKey(data, Key.down)) {
				this.selectedChoice = choices[Math.min(choices.length - 1, choiceIndex + 1)] ?? "include"
				return
			}
			if (data === " ") {
				if (this.currentChoice(choices) === "include") this.activateChoice()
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
