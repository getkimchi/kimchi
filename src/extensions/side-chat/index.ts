/**
 * Side chat (TUI fullscreen only). Always loaded: /btw, its shortcuts and
 * the docked pane are core UI. Only the floating "Add to side chat" button
 * is opt-in — turn it on via /resources → 'Side chat "Add to side chat" button'
 * (`extensions.side-chat-pill`), restart required.
 *
 * A Cursor-style side chat docked to the right of the main session:
 * - with the resource on, select text in either transcript and click
 *   "Add to side chat" to quote it into the side editor;
 *   ctrl+alt+left / ctrl+alt+right focus the main
 *   session / the side chat (opening one if none is open); clicking an
 *   editor focuses it;
 * - the header's ✕ closes the side chat and ≡ lists this session's side
 *   chats in the panel (click or enter reopens one);
 * - the side chat is a real sub-session branched from the main session's
 *   current leaf, with read-only tools;
 * - `/wrap` drafts a steering prompt in a separate session that sees only
 *   the side thread (not the inherited main context), streaming it into the
 *   side editor to review/edit; enter sends it to the main session (as a
 *   steer while it runs), esc keeps chatting, `/close` discards;
 * - every side chat keeps its own transcript file next to the main session,
 *   referenced by a hidden main-session entry; `/btw history` reopens one.
 *
 * ACP has no split view, so this is TUI-only by design.
 *
 * The harness patch is installed with the extension on every TUI run (the
 * `extensions.side-chat-pill` resource gates only the pill's registration);
 * every compositor and interceptor registered here is removed again on
 * `session_shutdown`, because the harness re-runs the factory on `/new`, `/resume` and
 * `/reload` and the previous instance's context is stale by then.
 */

import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { IS_ACP_MODE } from "../../modes/acp/state.js"
import { isResourceEnabled } from "../../resources/store.js"
import { parseSideChatCommand } from "./autocomplete.js"
import { btwCompletions, parseBtwArgs } from "./command.js"
import { PaneDivider } from "./divider.js"
import { applyFocusChrome } from "./focus-chrome.js"
import {
	addCompositor,
	addFocusGuard,
	addKeyboardInterceptor,
	addMouseInterceptor,
	addWheelInterceptor,
	getSideChatHost,
	installSideChatHarnessPatch,
	missingHarnessMembers,
	type SideChatHost,
} from "./harness.js"
import { SideChatPanel } from "./panel.js"
import {
	contentText,
	historyLabel,
	readSideChatHistory,
	SIDE_CHAT_ENTRY_TYPE,
	type SideChatRecord,
	titleFrom,
	UNTITLED_SIDE_CHAT,
} from "./records.js"
import { SIDE_CHAT_PILL_RESOURCE_ID } from "./resource.js"
import { SelectionPill } from "./selection-pill.js"
import {
	createSideSession,
	draftSteeringPrompt,
	SIDE_CHAT_TOOLS,
	type SideChatSession,
	sideThreadMessages,
	type WrapUpRun,
} from "./session.js"
import { SIDE_CHAT_SHORTCUTS } from "./shortcuts.js"
import { hasQuotedSelection, SIDE_CHAT_EVENTS } from "./side-chat-events.js"
import { openSideChatLog, persistableThread, type SideChatLog, type SideThread } from "./store.js"

/** Side panel width chosen by dragging the divider; kept for the process lifetime. */
let sideWidth: number | undefined

interface PendingSideSubmission {
	text: string
	/** Editor revision captured when this submission was restored for display. */
	editorChangeId: number
}

interface ActiveSideChat {
	record: SideChatRecord
	panel: SideChatPanel
	ready: Promise<SideChatSession | undefined>
	side?: SideChatSession
	ctx: ExtensionContext
	/** The side chat's own transcript file. */
	log: SideChatLog
	/** Side-thread messages already in `log`. */
	persistedCount: number
	/** The main session holds a record of this side chat. */
	recorded: boolean
	/** The in-flight `/wrap` draft, if any. */
	wrapUp?: WrapUpRun
	/** Queued submissions in user-message acknowledgment order. */
	pendingSubmissions: PendingSideSubmission[]
	/** Increments on every editor mutation; distinguishes submission-owned text from later edits. */
	editorChangeId: number
	/** User questions submitted into this side chat so far (incl. ones carried over by a reopen). */
	userMessageCount: number
	dispose: () => void
}

interface OpenOptions {
	quote?: string
	prompt?: string
	resume?: SideChatRecord
}

export default function sideChatExtension(pi: ExtensionAPI) {
	// ACP has no split view and no InteractiveMode to patch, so nothing here
	// can work; registering /btw there would advertise a command that only
	// ever warns. Skip the extension's whole surface in ACP sessions.
	if (IS_ACP_MODE) return
	const harnessReady = installSideChatHarnessPatch()
	// Read once: the resource is restartRequired, so it cannot flip mid-process.
	const pillEnabled = isResourceEnabled(SIDE_CHAT_PILL_RESOURCE_ID)
	let active: ActiveSideChat | undefined
	/** Removes the pill compositor/interceptor registered for the current session. */
	let removePill: (() => void) | undefined

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(message, level)
	}

	function hostFor(ctx: ExtensionContext): SideChatHost | undefined {
		if (!harnessReady) {
			notify(
				ctx,
				`Side chat is unavailable with this pi version (missing ${missingHarnessMembers().join(", ")}).`,
				"error",
			)
			return undefined
		}
		const host = ctx.hasUI ? getSideChatHost() : undefined
		if (!host) {
			notify(ctx, "Side chat needs the interactive TUI.", "warning")
			return undefined
		}
		if (!host.isFullscreen()) {
			// Informational hint, not a warning: fullscreen is opt-in, so point the
			// user at the exact place to enable it.
			notify(ctx, "Side chat needs the fullscreen TUI mode. Turn it on via /settings → TUI mode, then run /btw again.")
			return undefined
		}
		return host
	}

	/** Take the settled transcript selection, if any, clearing its highlight. */
	function takeSelection(): string | undefined {
		const host = getSideChatHost()
		const text = host?.settledSelection()?.text
		if (text) host?.clearSelection()
		return text
	}

	const countQuestions = (thread: SideThread) => thread.filter((message) => message.role === "user").length

	/** Role counts of a side thread — the telemetry facts for reopened/wrapped chats. */
	const messageCounts = (thread: SideThread) => ({
		messageCountUser: thread.filter((message) => message.role === "user").length,
		messageCountAssistant: thread.filter((message) => message.role === "assistant").length,
	})

	function writeRecord(chat: ActiveSideChat, outcome?: SideChatRecord["outcome"]): void {
		const questions = chat.side ? countQuestions(sideThreadMessages(chat.side)) : chat.record.questions
		chat.record = { ...chat.record, questions, updatedAt: Date.now(), ...(outcome ? { outcome } : {}) }
		chat.recorded = true
		pi.appendEntry(SIDE_CHAT_ENTRY_TYPE, chat.record)
	}

	/**
	 * Append the unsaved side-thread messages to the side chat's own file
	 * (after every turn). A reply still streaming is skipped here; it is saved
	 * when the turn settles — on close the turn is aborted first, so the file
	 * keeps it with `stopReason: "aborted"` (see persistableThread). The first
	 * save also records the side chat in the main session, so a crash keeps it
	 * reachable from `/btw history`.
	 */
	function saveThread(chat: ActiveSideChat): void {
		if (!chat.side) return
		const messages = persistableThread(sideThreadMessages(chat.side))
		const unsaved = messages.slice(chat.persistedCount)
		if (unsaved.length === 0) return
		try {
			chat.log.append(unsaved)
		} catch (error) {
			chat.panel.addInfo(`Could not save the side chat: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		chat.persistedCount = messages.length
		if (!chat.recorded) writeRecord(chat)
	}

	/** Save the thread and refresh the main-session record when its summary changed. */
	function persist(chat: ActiveSideChat, outcome?: SideChatRecord["outcome"]): void {
		saveThread(chat)
		if (!chat.recorded || !chat.side) return
		const questions = countQuestions(sideThreadMessages(chat.side))
		if (questions === chat.record.questions && (!outcome || outcome === chat.record.outcome)) return
		writeRecord(chat, outcome)
	}

	async function closeSideChat(outcome: SideChatRecord["outcome"]): Promise<void> {
		const chat = active
		if (!chat) return
		active = undefined
		chat.wrapUp?.abort()
		const side = chat.side ?? (await chat.ready.catch(() => undefined))
		// Settle an in-flight reply as "aborted" before saving and tearing down:
		// the persisted turn then shows as interrupted when the chat is reopened,
		// instead of the partial reply freezing as a plausible final answer.
		if (side) {
			await side.session.abort().catch(() => {})
			persist(chat, outcome)
			side.session.dispose()
		} else {
			persist(chat, outcome)
		}
		chat.dispose()
	}

	async function sendToMain(chat: ActiveSideChat, text: string): Promise<void> {
		if (chat.ctx.isIdle()) pi.sendUserMessage(text)
		else pi.sendUserMessage(text, { deliverAs: "steer" })
		// `sendUserMessage` is fire-and-forget in the pi API: typed `void`, and
		// its implementation swallows failures into runner.emitError, so this
		// code never sees a rejection. The WRAPPED fact therefore records that
		// the wrap was enqueued to the main agent (not confirmed delivery);
		// genuine delivery failures surface only via pi's emitError path, which
		// is not instrumentable here. Emit before closing: closeSideChat tears
		// the side session down, and the counts must describe the wrapped thread.
		if (chat.side) {
			pi.events.emit(SIDE_CHAT_EVENTS.WRAPPED, messageCounts(persistableThread(sideThreadMessages(chat.side))))
		}
		notify(chat.ctx, "Side chat summary sent to the main session.")
		await closeSideChat("sent")
	}

	async function prompt(chat: ActiveSideChat, text: string): Promise<void> {
		const side = await chat.ready
		if (!side || active !== chat) return
		const followUp = side.session.isStreaming
		let submission: PendingSideSubmission | undefined
		if (followUp) {
			// Editor.submitValue clears before this callback, while a follow-up's
			// user-message event arrives only after the active turn settles.
			// Restore the submitted text and give that exact editor revision an
			// identity; subsequent edits or submissions must not be cleared by it.
			chat.panel.editor.setText(text)
			submission = { text, editorChangeId: chat.editorChangeId }
			chat.pendingSubmissions.push(submission)
		} else if (chat.panel.editor.getText() === text) {
			chat.panel.editor.setText("")
		}
		// Count and publish the fact only now, once the ready guard confirms a
		// live side session: a submit into a chat whose session never started
		// (createSideSession rejected) is dropped, and a dropped submit must
		// consume no message_index. Counting at submit time instead made the
		// emitted indices lie and repeat after a close/reopen.
		chat.userMessageCount += 1
		pi.events.emit(SIDE_CHAT_EVENTS.MESSAGE_SENT, {
			quotedSelection: hasQuotedSelection(text),
			messageIndex: chat.userMessageCount,
		})
		try {
			await side.session.prompt(text, {
				expandPromptTemplates: false,
				source: "extension",
				...(followUp ? { streamingBehavior: "followUp" as const } : {}),
			})
		} catch (error) {
			// The failure happened after the fact was published, so the record
			// stands with this index — rolling back cannot retract it. What it
			// prevents is the counter running ahead of the durable thread when
			// the message never persisted: the reopen reseed (Math.max over the
			// journal) would then restart below an already-emitted index and a
			// later submit would re-emit it.
			chat.userMessageCount -= 1
			if (submission) {
				const index = chat.pendingSubmissions.indexOf(submission)
				if (index >= 0) chat.pendingSubmissions.splice(index, 1)
			}
			chat.panel.addInfo(`Side chat error: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function wrapUp(chat: ActiveSideChat, extra: string): Promise<void> {
		const side = await chat.ready
		if (!side || active !== chat || chat.wrapUp) return
		const thread = sideThreadMessages(side)
		if (thread.length === 0) {
			chat.panel.setNotice("Nothing to wrap up yet — ask something first.")
			return
		}
		if (side.session.isStreaming) {
			chat.panel.setNotice("Wait for the reply (or press esc) before /wrap.")
			return
		}
		const { panel } = chat
		panel.setMode("wrapping")
		panel.setWorking(true)
		const run = draftSteeringPrompt(chat.ctx, thread, extra, (partial) => {
			if (active === chat && panel.currentMode === "wrapping") panel.editor.setText(partial)
		})
		chat.wrapUp = run
		let draft = ""
		try {
			draft = await run.result
		} catch (error) {
			if (active === chat) panel.setNotice(`Wrap-up failed: ${error instanceof Error ? error.message : String(error)}`)
		} finally {
			chat.wrapUp = undefined
			panel.setWorking(false)
		}
		if (active !== chat || panel.currentMode !== "wrapping") return
		if (!draft) {
			panel.setMode("chat")
			panel.editor.setText("")
			return
		}
		panel.setMode("review")
		panel.editor.setText(draft)
		panel.focus()
	}

	function handleSubmit(chat: ActiveSideChat, raw: string): void {
		const text = raw.trim()
		if (!text) return
		const { panel } = chat
		panel.setNotice("")
		const command = parseSideChatCommand(text)
		if (command?.name === "close") {
			void closeSideChat("closed")
			return
		}
		if (panel.currentMode === "review") {
			panel.editor.setText("")
			void sendToMain(chat, text)
			return
		}
		panel.editor.addToHistory(text)
		if (command?.name === "wrap") {
			panel.editor.setText("")
			void wrapUp(chat, command.args)
			return
		}
		if (chat.record.title === UNTITLED_SIDE_CHAT) {
			chat.record.title = titleFrom(text)
			panel.setTitle(chat.record.title)
		}
		void prompt(chat, text)
	}

	function handleEscape(chat: ActiveSideChat): void {
		const { panel, side } = chat
		if (chat.wrapUp) {
			chat.wrapUp.abort()
			panel.setMode("chat")
			panel.editor.setText("")
			return
		}
		if (side?.session.isStreaming) {
			const { steering, followUp } = side.session.clearQueue()
			const editorShowsSubmission = chat.pendingSubmissions.some(
				(submission) => submission.editorChangeId === chat.editorChangeId,
			)
			const currentText = panel.editor.getText()
			const restored = [...steering, ...followUp]
			if (!editorShowsSubmission && currentText.trim()) restored.push(currentText)
			chat.pendingSubmissions = []
			panel.editor.setText(restored.join("\n\n"))
			void side.session.abort()
			return
		}
		if (panel.currentMode === "review") {
			panel.setMode("chat")
			panel.editor.setText("")
			return
		}
		getSideChatHost()?.focusMainEditor()
	}

	/** ≡: list this session's side chats in the panel (or close the list). */
	function toggleHistory(chat: ActiveSideChat): void {
		if (chat.panel.isHistoryOpen) {
			chat.panel.hideHistory()
			return
		}
		persist(chat)
		const history = readSideChatHistory(chat.ctx.sessionManager.getEntries())
		if (history.length === 0) {
			chat.panel.setNotice("No saved side chats yet — ask something first.")
			return
		}
		chat.panel.showHistory(
			history.map((record) => ({ id: record.id, label: historyLabel(record), current: record.id === chat.record.id })),
		)
	}

	async function pickHistory(chat: ActiveSideChat, id: string): Promise<void> {
		if (id === chat.record.id) {
			chat.panel.hideHistory()
			return
		}
		const record = readSideChatHistory(chat.ctx.sessionManager.getEntries()).find((candidate) => candidate.id === id)
		if (record) await openSideChat(chat.ctx, { resume: record })
	}

	async function openSideChat(ctx: ExtensionContext, options: OpenOptions): Promise<void> {
		const host = hostFor(ctx)
		if (!host) return
		const replacesActive = options.resume && active?.record.id !== options.resume.id
		if (active && replacesActive) await closeSideChat(undefined)
		if (active) {
			if (options.quote) active.panel.addQuote(options.quote)
			active.panel.focus()
			if (options.prompt) handleSubmit(active, options.prompt)
			return
		}

		const now = Date.now()
		const sessionId = ctx.sessionManager.getSessionId()
		const { resume } = options
		let thread: SideThread = []
		if (resume) {
			try {
				thread = openSideChatLog(ctx.sessionManager, resume.id, resume.sessionId).read()
			} catch {
				// Unreadable transcript: reopen with the inherited context only.
			}
		}
		const owned = resume?.sessionId === sessionId
		let record: SideChatRecord
		if (resume && owned) {
			record = resume
		} else if (resume) {
			// Inherited from another main session (a fork or copy): continue it as a
			// new side chat of this session, leaving the original file untouched.
			record = { ...resume, id: randomUUID(), sessionId, outcome: undefined }
		} else {
			const opening = options.prompt ?? options.quote
			record = {
				id: randomUUID(),
				sessionId,
				branchLeafId: ctx.sessionManager.getLeafId(),
				startedAt: now,
				updatedAt: now,
				title: opening ? titleFrom(opening) : UNTITLED_SIDE_CHAT,
				questions: 0,
			}
		}
		const { theme } = ctx.ui
		let chat: ActiveSideChat | undefined
		const panel = new SideChatPanel({
			host,
			theme,
			cwd: ctx.cwd,
			title: record.title,
			onSubmit: (text) => chat && handleSubmit(chat, text),
			onEscape: () => chat && handleEscape(chat),
			onShortcut: (data) => host.forwardExtensionShortcut(data),
			onHeaderAction: (action) => {
				if (!chat) return
				if (action === "close") void closeSideChat("closed")
				else toggleHistory(chat)
			},
			onPickHistory: (id) => chat && void pickHistory(chat, id),
		})
		panel.editor.onChange = () => {
			if (chat) chat.editorChangeId += 1
		}
		const restoreBorder = applyFocusChrome(host.mainEditor(), theme, { label: "main" })
		const removePaint = addCompositor((screen, frame, width) => panel.paint(screen, frame, width))
		const removeWheel = addWheelInterceptor((x, y, delta) => panel.scrollAt(host.frame(), x, y, delta))
		const removeKeyboard = addKeyboardInterceptor((data) => panel.handleKeyboard(data))
		const divider: PaneDivider = new PaneDivider({
			host,
			theme,
			panelRoot: panel.root,
			onResize: (width) => {
				sideWidth = width
				host.setSidePanel(panel.root, { divider: divider.component, width })
			},
		})
		const removeDividerPaint = addCompositor((screen, frame, width) => divider.paint(screen, frame, width))
		const removeDividerMouse = addMouseInterceptor((event) => divider.handleMouse(event))
		// Mouse dispatch refocuses clicked editors directly, bypassing focusComponent;
		// keep a main-session modal dialog (a permission ask) focused regardless.
		const removeFocusGuard = addFocusGuard(() => (active === chat ? host.modalDialog() : undefined))
		let unsubscribe: (() => void) | undefined

		const ready = createSideSession(ctx, {
			branchLeafId: record.branchLeafId,
			thinkingLevel: pi.getThinkingLevel(),
			thread,
		}).then(
			(side) => {
				if (active !== chat) {
					side.session.dispose()
					return undefined
				}
				if (chat) chat.side = side
				if (!options.resume) {
					const origin = `↳ Branched from the main session with ${side.branchedMessages} messages of context`
					panel.addInfo(`${origin} · read-only tools: ${SIDE_CHAT_TOOLS.join(", ")}`)
				}
				unsubscribe = side.session.subscribe((event) => {
					panel.handleEvent(event)
					if (event.type === "message_start" && event.message.role === "user" && chat) {
						const acknowledged = chat.pendingSubmissions[0]
						if (acknowledged?.text === contentText(event.message.content)) {
							chat.pendingSubmissions.shift()
							if (acknowledged.editorChangeId === chat.editorChangeId) {
								const latest = chat.pendingSubmissions.at(-1)
								panel.editor.setText(latest?.text ?? "")
								if (latest) latest.editorChangeId = chat.editorChangeId
							}
						}
					}
					if (event.type !== "agent_end") return
					panel.setNotice("")
					if (chat) saveThread(chat)
				})
				return side
			},
			(error: unknown) => {
				panel.addInfo(`Could not start side chat: ${error instanceof Error ? error.message : String(error)}`)
				return undefined
			},
		)

		chat = {
			record,
			panel,
			ready,
			ctx,
			log: openSideChatLog(ctx.sessionManager, record.id),
			persistedCount: owned ? thread.length : 0,
			recorded: owned,
			pendingSubmissions: [],
			editorChangeId: 0,
			// Seed the per-chat counter from the durable sources — the record's
			// persisted question count and the saved thread; either can be
			// ahead of the other after a crash (a submit that never reached the
			// log, or a record written before later saves), so take the max to
			// keep message_index monotonic across close/reopen.
			userMessageCount: resume ? Math.max(resume.questions, countQuestions(thread)) : 0,
			dispose: () => {
				unsubscribe?.()
				panel.dispose()
				removePaint()
				removeWheel()
				removeKeyboard()
				removeDividerPaint()
				removeDividerMouse()
				removeFocusGuard()
				restoreBorder()
				host.clearSidePanel()
				host.focusMainEditor()
			},
		}
		active = chat

		// Lifecycle facts for telemetry (side-chat-events.ts channels): a
		// fresh open reports how it was opened, a reopen reports the thread it
		// came back with. Payloads are booleans/counts only — never side-chat
		// text (privacy).
		if (resume) {
			// Skip the reopen fact when the transcript is unreadable but the
			// record says questions were asked: 0/0 counts would read as an
			// empty chat and make the data loss invisible downstream.
			if (thread.length > 0 || resume.questions === 0) {
				pi.events.emit(SIDE_CHAT_EVENTS.HISTORY_REOPENED, messageCounts(thread))
			}
		} else {
			pi.events.emit(SIDE_CHAT_EVENTS.STARTED, { quotedSelection: options.quote !== undefined })
		}

		if (resume) {
			panel.addInfo(`↺ Reopened side chat from ${new Date(record.startedAt).toLocaleString()}`)
			if (thread.length === 0 && resume.questions > 0) panel.addInfo("Its transcript is no longer available.")
			panel.replay(thread)
		}
		host.setSidePanel(panel.root, { divider: divider.component, width: sideWidth })
		if (options.quote) panel.addQuote(options.quote)
		panel.focus()
		if (options.prompt) handleSubmit(chat, options.prompt)
	}

	pi.registerShortcut(SIDE_CHAT_SHORTCUTS.focusMain, {
		description: "Side chat: focus the main session",
		handler: () => {
			if (active) getSideChatHost()?.focusMainEditor()
		},
	})

	pi.registerShortcut(SIDE_CHAT_SHORTCUTS.focusSide, {
		description: "Side chat: focus the side chat (opens one if none is open)",
		handler: async (ctx) => {
			if (active) active.panel.focus()
			else await openSideChat(ctx, {})
		},
	})

	async function pickFromHistory(ctx: ExtensionContext): Promise<void> {
		if (active) persist(active)
		const history = readSideChatHistory(ctx.sessionManager.getEntries())
		if (history.length === 0) {
			notify(ctx, "No side chats in this session yet. Start one with /btw.")
			return
		}
		const labels = history.map((record) => historyLabel(record))
		const choice = await ctx.ui.select("Side chats", labels)
		const index = choice === undefined ? -1 : labels.indexOf(choice)
		if (index < 0) return
		const record = history[index]
		if (active?.record.id === record.id) {
			active.panel.focus()
			return
		}
		await openSideChat(ctx, { resume: record })
	}

	pi.registerCommand("btw", {
		description: "Side chat branched from this session: /btw [question] · history · close",
		getArgumentCompletions: btwCompletions,
		handler: async (args, ctx) => {
			const command = parseBtwArgs(args)
			switch (command.action) {
				case "history":
					await pickFromHistory(ctx)
					return
				case "close":
					await closeSideChat("closed")
					return
				case "open":
					await openSideChat(ctx, { prompt: command.question, quote: takeSelection() })
			}
		},
	})

	pi.on("session_start", (_event, ctx) => {
		removePill?.()
		removePill = undefined
		if (!pillEnabled || !harnessReady || !ctx.hasUI) return
		const pill = new SelectionPill({
			host: getSideChatHost,
			theme: ctx.ui.theme,
			excludeWithin: () => active?.panel.root,
			onAdd: (quote) => void openSideChat(ctx, { quote }),
		})
		const removePaint = addCompositor((screen, frame, width) => pill.paint(screen, frame, width))
		const removeMouse = addMouseInterceptor((event) => pill.handleMouse(event))
		removePill = () => {
			removePaint()
			removeMouse()
		}
	})

	pi.on("session_shutdown", async () => {
		removePill?.()
		removePill = undefined
		await closeSideChat(undefined)
	})
}
