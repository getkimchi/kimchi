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
	type ReportConversation,
	type ReportLog,
	type ReportSource,
	type SendResult,
	type UserReport,
} from "../../reporting/user-report.js"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { withRawInputCapture } from "../shared-input.js"
import { withTodoCrowding } from "../todos/widget.js"
import { withWorkingHidden } from "../ui.js"
import { barFrame, barInnerWidth } from "./bar-frame.js"
import { ConversationError, type ConversationFailureReason } from "./conversation.js"
import { ConversationReader } from "./conversation-reader.js"

const MAX_HEIGHT_PCT = 0.85
const CONVERSATION_EXPLANATION =
	"The whole session, as /export writes it: your messages, the model's answers and reasoning, commands, their output and file contents, the system prompt with your project instruction files, memories the model used, and what subagents did. Secrets and personal data are removed, but this can miss some (a password in a sentence, for example), and paths and project names stay. Read it before you send. Images are left out. The log is what Kimchi and its extensions printed during this run. It is cleaned by pattern only, so read it as well."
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
	buildLog: (ctx: ExtensionContext, signal: AbortSignal) => Promise<ReportLog | undefined>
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
type Phase = "write" | "include" | "check" | "conversation" | "sending"
type Choice = "send" | "read" | "readLog" | "save" | "edit"
type IncludeChoice = "no" | "yes"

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
	private includeConversation = false
	private includeSelection: IncludeChoice = "no"
	private preparingConversation = false
	private preparationController: AbortController | undefined
	private preparationGeneration = 0
	private preparedConversation: ReportConversation | undefined
	private preparedLog: ReportLog | undefined
	private reader: ConversationReader | undefined
	private readerKind: "conversation" | "log" = "conversation"
	private sendFits = true
	private lastWidth = 80

	/**
	 * In full-screen mode the page keys scroll the chat unless the focused component claims them.
	 * The review and the conversation reader page their own content; the other steps leave the keys to the chat.
	 */
	get capturesViewportInput(): boolean {
		return this.phase === "check" || this.phase === "conversation"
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
			...(this.includeConversation && this.preparedConversation ? { conversation: this.preparedConversation } : {}),
			...(this.includeConversation && this.preparedLog ? { log: this.preparedLog } : {}),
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
			...(this.report?.conversation ? (["read"] as const) : []),
			...(this.report?.log ? (["readLog"] as const) : []),
			"save",
			"edit",
		]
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
			this.notify(
				report.conversation && report.log
					? `Report saved to ${path}, conversation and log beside it as .jsonl and .log`
					: report.conversation
						? `Report saved to ${path}, conversation beside it as .jsonl`
						: `Report saved to ${path}`,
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
		this.preparedLog = undefined
		this.rebuildReport()
		this.error = undefined
		this.preparingConversation = true
		const generation = this.preparationGeneration
		const controller = new AbortController()
		this.preparationController = controller
		void this.options.deps
			.buildConversation(this.ctx, controller.signal)
			.then(async (conversation) => {
				if (
					this.completed ||
					generation !== this.preparationGeneration ||
					!this.includeConversation ||
					this.phase !== "include"
				)
					return
				this.preparedConversation = conversation
				try {
					this.preparedLog = await this.options.deps.buildLog(this.ctx, controller.signal)
				} catch (error) {
					if (this.completed || generation !== this.preparationGeneration || !this.includeConversation) return
					this.preparedLog = undefined
					const reason = error instanceof ConversationError ? error.reason : "other"
					this.error = `Kimchi could not check the log for secrets, so it is left out (${CONVERSATION_FAILURE_EXPLANATIONS[reason]}). The conversation is included.`
				}
				if (
					this.completed ||
					generation !== this.preparationGeneration ||
					!this.includeConversation ||
					this.phase !== "include"
				)
					return
				this.preparingConversation = false
				this.preparationController = undefined
				this.rebuildReport()
				this.selectChoice(this.gate === "allowed" ? "send" : "save")
				this.showReview()
			})
			.catch((error: unknown) => {
				if (this.completed || generation !== this.preparationGeneration || !this.includeConversation) return
				this.preparingConversation = false
				this.preparationController = undefined
				this.includeConversation = false
				this.preparedConversation = undefined
				this.preparedLog = undefined
				this.includeSelection = "no"
				this.rebuildReport()
				const reason = error instanceof ConversationError ? error.reason : "other"
				this.error = `Kimchi could not check the conversation for secrets, so it can't be included (${CONVERSATION_FAILURE_EXPLANATIONS[reason]}).`
			})
			.finally(() => {
				if (generation === this.preparationGeneration && !this.completed) this.requestRender()
			})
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
				this.scrollOffset = 0
				this.phase = "include"
				this.includeSelection = this.includeConversation ? "yes" : "no"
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
		if (choice === "edit") {
			this.phase = "write"
			this.error = undefined
			this.requestRender()
			return
		}
		if (this.preparingConversation) return
		if (choice === "read" && this.report.conversation) {
			this.reader = new ConversationReader(this.report.conversation.text)
			this.readerKind = "conversation"
			this.phase = "conversation"
			this.requestRender()
			return
		}
		if (choice === "readLog" && this.report.log) {
			this.reader = new ConversationReader(this.report.log.text, { plain: true })
			this.readerKind = "log"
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

	private choiceRow(selected: boolean, label: string): string {
		return selected ? this.theme.fg("accent", "→ ") + this.theme.bold(this.theme.fg("accent", label)) : `  ${label}`
	}

	private reviewLines(contentWidth: number, sendFits: boolean): { footer: string[]; viewport: number } {
		const maxRows = Math.max(1, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT))
		const conversationTooSmall = this.includeConversation && this.conversationViewport() === 0
		const buildFooter = (reportTooSmall: boolean): string[] => {
			const footer: string[] = []
			if (conversationTooSmall || reportTooSmall) {
				const warning = conversationTooSmall
					? "Make the terminal larger to read the conversation."
					: "Make the terminal larger to check the report."
				for (const row of wrapTextWithAnsi(warning, contentWidth)) {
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
				read: "Read the conversation",
				readLog: "Read the log",
				save: "Save to a file",
				edit: "Edit the report",
			}
			for (const choice of choices) footer.push(this.choiceRow(choice === selectedChoice, labels[choice]))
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
		let footer = buildFooter(conversationTooSmall)
		let viewport = Math.max(0, maxRows - fixedOutsideFooter - footer.length)
		if (viewport === 0 && !conversationTooSmall) {
			footer = buildFooter(true)
			viewport = Math.max(0, maxRows - fixedOutsideFooter - footer.length)
		}
		return { footer, viewport }
	}

	private reviewLayout(contentWidth: number) {
		let sendFits = this.gate === "allowed" && (!this.includeConversation || this.conversationViewport() > 0)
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
		for (const row of wrapTextWithAnsi(
			"Next you choose whether to add the conversation, and then you see exactly what will be sent.",
			inner,
		)) {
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

	private confirmInclude(): void {
		if (this.preparingConversation) return
		if (this.includeSelection === "no") {
			this.cancelPreparation()
			this.includeConversation = false
			this.preparedConversation = undefined
			this.preparedLog = undefined
			this.error = undefined
			this.rebuildReport()
			this.selectChoice(this.gate === "allowed" ? "send" : "save")
			this.showReview()
			return
		}
		if (this.preparedConversation) {
			this.includeConversation = true
			this.error = undefined
			this.rebuildReport()
			this.selectChoice(this.gate === "allowed" ? "send" : "save")
			this.showReview()
			return
		}
		this.startConversationPreparation()
	}

	private renderInclude(): string[] {
		const inner = barInnerWidth(this.lastWidth)
		const body: string[] = [
			this.theme.fg("text", "Include the conversation and the log?"),
			"",
			this.choiceRow(this.includeSelection === "no", "No, only my note and the diagnostics"),
			this.choiceRow(this.includeSelection === "yes", "Yes, include the conversation and the log"),
			"",
		]
		for (const row of wrapTextWithAnsi(CONVERSATION_EXPLANATION, inner)) {
			body.push(this.theme.fg("muted", row))
		}
		if (this.preparingConversation) {
			for (const row of wrapTextWithAnsi("Checking the conversation and the log for secrets…", inner)) {
				body.push(this.theme.fg("muted", row))
			}
		}
		if (this.error) {
			for (const row of wrapTextWithAnsi(this.error, inner)) body.push(this.theme.fg("error", row))
		}
		body.push("")
		for (const row of wrapTextWithAnsi("↑↓ navigate · Enter confirm · ← back · Esc cancel", inner)) {
			body.push(this.theme.fg("dim", row))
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

	private conversationViewport(): number {
		return Math.max(0, Math.max(1, Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT)) - 9)
	}

	private renderConversation(): string[] {
		const inner = barInnerWidth(this.lastWidth)
		const heading = this.theme.fg(
			"text",
			this.readerKind === "log" ? "The log that will be sent" : "The conversation that will be sent",
		)
		if (!this.reader) return barFrame(this.theme, this.lastWidth, "Report a problem", [heading])
		this.reader.setWidth(inner)
		const viewport = this.conversationViewport()
		if (viewport === 0) {
			const body: string[] = [heading]
			for (const row of wrapTextWithAnsi("Make the terminal larger to read the conversation.", inner)) {
				body.push(this.theme.fg("warning", row))
			}
			body.push("", this.theme.fg("dim", "Esc back"))
			return barFrame(this.theme, this.lastWidth, "Report a problem", body)
		}
		const visible = this.reader.visibleRows(viewport)
		const body: string[] = [heading]
		if (visible.before) body.push(this.theme.fg("dim", "↑ more"))
		for (const row of visible.rows) body.push(row === "" ? "" : this.theme.fg("text", row))
		if (visible.after) body.push(this.theme.fg("dim", "↓ more"))
		body.push(
			"",
			this.theme.fg(
				"muted",
				this.readerKind === "log"
					? `Line ${this.reader.entry + 1} of ${this.reader.entryCount}`
					: this.reader.entry === 0
						? "Header"
						: `Entry ${this.reader.entry} of ${Math.max(0, this.reader.entryCount - 1)}`,
			),
			this.theme.fg("dim", "↑↓ line · PgUp/PgDn page · Home/End · Esc back"),
		)
		return barFrame(this.theme, this.lastWidth, "Report a problem", body)
	}

	override render(width: number): string[] {
		try {
			this.lastWidth = Math.max(1, width)
			this.editor.focused = this.phase === "write"
			if (this.phase === "write") return this.renderWrite()
			if (this.phase === "include") return this.renderInclude()
			if (this.phase === "conversation") return this.renderConversation()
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

	private handleConversationInput(data: string): void {
		if (!this.reader) return
		const viewport = this.conversationViewport()
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
			this.reader = undefined
			this.selectChoice(this.gate === "allowed" ? "send" : "save")
			this.showReview()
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
			if (this.phase === "include") {
				if (matchesKey(data, Key.escape)) {
					this.finish("cancelled")
					return
				}
				if (matchesKey(data, Key.left)) {
					if (this.preparingConversation) {
						this.cancelPreparation()
						this.includeConversation = false
						this.preparedConversation = undefined
						this.preparedLog = undefined
					}
					this.phase = "write"
					this.error = undefined
					this.requestRender()
					return
				}
				if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
					if (!this.preparingConversation) {
						this.includeSelection = matchesKey(data, Key.up) ? "no" : "yes"
					}
					return
				}
				if (matchesKey(data, Key.enter)) this.confirmInclude()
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
				this.phase = "include"
				this.includeSelection = this.includeConversation ? "yes" : "no"
				this.error = undefined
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
