/**
 * Side chat is always loaded. The TUI renders a docked panel; ACP clients
 * render their own surface from side_chat_update. Only the floating
 * "Add to side chat" button is resource-gated (`extensions.side-chat-pill`).
 *
 * The side chat is a real sub-session branched from the main session's
 * current leaf, with read-only tools. `/wrap` drafts a steering prompt for
 * review, and each chat keeps its own transcript referenced by the main
 * session. This file adapts the shared controller to the TUI and ACP bridge.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { IS_ACP_MODE } from "../../modes/acp/state.js"
import { isResourceEnabled } from "../../resources/store.js"
import { SideChatAcpBridge } from "./acp-bridge.js"
import { type BtwCommand, btwCompletions, parseBtwArgs } from "./command.js"
import {
	type OpenOptions,
	SideChatController,
	type SideChatDeps,
	type SideChatSink,
	type SideChatView,
} from "./controller.js"
import { PaneDivider } from "./divider.js"
import { applyFocusChrome } from "./focus-chrome.js"
import {
	addCompositor,
	addFocusGuard,
	addMouseInterceptor,
	addWheelInterceptor,
	getSideChatHost,
	installSideChatHarnessPatch,
	missingHarnessMembers,
	type SideChatHost,
} from "./harness.js"
import { SideChatPanel } from "./panel.js"
import { historyLabel } from "./records.js"
import { registerSideChatBridge } from "./registry.js"
import { SIDE_CHAT_PILL_RESOURCE_ID } from "./resource.js"
import { SelectionPill } from "./selection-pill.js"
import { SIDE_CHAT_SHORTCUTS } from "./shortcuts.js"

/** Side panel width chosen by dragging the divider; kept for the process lifetime. */
let sideWidth: number | undefined

export default function sideChatExtension(pi: ExtensionAPI) {
	const harnessReady = !IS_ACP_MODE && installSideChatHarnessPatch()
	// Read once: the resource is restartRequired, so it cannot flip mid-process.
	const pillEnabled = isResourceEnabled(SIDE_CHAT_PILL_RESOURCE_ID)
	let removePill: (() => void) | undefined

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(message, level)
	}

	const deps: SideChatDeps = {
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
		sendUserMessage: (text, options) => pi.sendUserMessage(text, options),
		getThinkingLevel: () => pi.getThinkingLevel(),
		emitEvent: (channel, payload) => pi.events.emit(channel, payload),
		notify,
	}
	const controller = new SideChatController(deps)

	let acpBridge: SideChatAcpBridge | undefined
	let unregisterAcp: (() => void) | undefined
	let tui: { panel: SideChatPanel; view: SideChatView; ctx: ExtensionContext } | undefined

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
			notify(ctx, "Side chat needs the fullscreen TUI mode. Turn it on via /settings → TUI mode, then run /btw again.")
			return undefined
		}
		return host
	}

	function takeSelection(): string | undefined {
		const host = getSideChatHost()
		const text = host?.settledSelection()?.text
		if (text) host?.clearSelection()
		return text
	}

	function createTuiSink(ctx: ExtensionContext, host: SideChatHost, view: SideChatView): SideChatSink {
		const { theme } = ctx.ui
		const panel = new SideChatPanel({
			host,
			theme,
			cwd: ctx.cwd,
			title: view.record.title,
			onSubmit: (text) => controller.submit(text),
			onEscape: () => {
				if (!controller.escape()) host.focusMainEditor()
			},
			onShortcut: (data) => host.forwardExtensionShortcut(data),
			onHeaderAction: (action) => {
				if (action === "close") void controller.close("closed")
				else toggleHistory()
			},
			onPickHistory: (id) => void pickHistory(id),
		})
		const restoreBorder = applyFocusChrome(host.mainEditor(), theme, { label: "main" })
		const removePaint = addCompositor((screen, frame, width) => panel.paint(screen, frame, width))
		const removeWheel = addWheelInterceptor((x, y, delta) => panel.scrollAt(host.frame(), x, y, delta))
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
		const removeFocusGuard = addFocusGuard(() => (tui?.view === view ? host.modalDialog() : undefined))
		host.setSidePanel(panel.root, { divider: divider.component, width: sideWidth })
		tui = { panel, view, ctx }
		return {
			addInfo: (text) => panel.addInfo(text),
			setNotice: (text) => panel.setNotice(text),
			handleEvent: (event) => panel.handleEvent(event),
			replay: (messages) => panel.replay(messages),
			addQuote: (quote) => panel.addQuote(quote),
			setTitle: (title) => panel.setTitle(title),
			commitInput: (text) => {
				panel.editor.addToHistory(text)
				panel.editor.setText("")
			},
			setMode: (mode) => panel.setMode(mode),
			setDraft: (text) => panel.editor.setText(text),
			setWorking: (working) => panel.setWorking(working),
			focus: () => panel.focus(),
			closed: () => {
				tui = undefined
				panel.dispose()
				removePaint()
				removeWheel()
				removeDividerPaint()
				removeDividerMouse()
				removeFocusGuard()
				restoreBorder()
				host.clearSidePanel()
				host.focusMainEditor()
			},
		}
	}

	async function openSideChat(ctx: ExtensionContext, options: OpenOptions): Promise<void> {
		const host = hostFor(ctx)
		if (!host) return
		await controller.open(ctx, options, (view) => createTuiSink(ctx, host, view))
	}

	function toggleHistory(): void {
		const current = tui
		if (!current) return
		if (current.panel.isHistoryOpen) {
			current.panel.hideHistory()
			return
		}
		const history = controller.history(current.ctx)
		if (history.length === 0) {
			current.panel.setNotice("No saved side chats yet — ask something first.")
			return
		}
		current.panel.showHistory(
			history.map((record) => ({
				id: record.id,
				label: historyLabel(record),
				current: record.id === current.view.record.id,
			})),
		)
	}

	async function pickHistory(id: string): Promise<void> {
		const current = tui
		if (!current) return
		if (id === current.view.record.id) {
			current.panel.hideHistory()
			return
		}
		const record = controller.history(current.ctx).find((candidate) => candidate.id === id)
		if (record) await openSideChat(current.ctx, { resume: record })
	}

	pi.registerShortcut(SIDE_CHAT_SHORTCUTS.focusMain, {
		description: "Side chat: focus the main session",
		handler: () => getSideChatHost()?.focusMainEditor(),
	})

	pi.registerShortcut(SIDE_CHAT_SHORTCUTS.focusSide, {
		description: "Side chat: focus the side chat (opens one if none is open)",
		handler: async (ctx) => {
			if (IS_ACP_MODE) {
				await acpBridge?.open({})
				return
			}
			if (!controller.focus()) await openSideChat(ctx, {})
		},
	})

	async function pickFromHistory(ctx: ExtensionContext): Promise<void> {
		const history = controller.history(ctx)
		if (history.length === 0) {
			notify(ctx, "No side chats in this session yet. Start one with /btw.")
			return
		}
		const labels = history.map((record) => historyLabel(record))
		const choice = await ctx.ui.select("Side chats", labels)
		const index = choice === undefined ? -1 : labels.indexOf(choice)
		if (index < 0) return
		const record = history[index]
		if (tui?.view.record.id === record?.id) {
			tui?.panel.focus()
			return
		}
		if (record) await openSideChat(ctx, { resume: record })
	}

	pi.registerCommand("btw", {
		description: "Side chat branched from this session: /btw [question] · history · close",
		getArgumentCompletions: btwCompletions,
		handler: async (args, ctx) => {
			const command = parseBtwArgs(args)
			if (IS_ACP_MODE) {
				await btwAcp(ctx, command)
				return
			}
			switch (command.action) {
				case "history":
					await pickFromHistory(ctx)
					return
				case "close":
					await controller.close("closed")
					return
				case "open":
					await openSideChat(ctx, { prompt: command.question, quote: takeSelection() })
			}
		},
	})

	async function btwAcp(ctx: ExtensionContext, command: BtwCommand): Promise<void> {
		const bridge = acpBridge
		if (!bridge) {
			notify(ctx, "Side chat is not ready yet.", "warning")
			return
		}
		switch (command.action) {
			case "history":
				notify(
					ctx,
					bridge.history().length === 0
						? "No side chats in this session yet. Start one with /btw."
						: bridge
								.history()
								.map((record) => historyLabel(record))
								.join("\n"),
				)
				return
			case "close":
				await bridge.close()
				return
			case "open":
				await bridge.open({ prompt: command.question })
		}
	}

	pi.on("session_start", (_event, ctx) => {
		removePill?.()
		removePill = undefined
		if (IS_ACP_MODE) {
			acpBridge = new SideChatAcpBridge(ctx, deps)
			unregisterAcp = registerSideChatBridge(ctx.sessionManager.getSessionId(), acpBridge)
			return
		}
		if (!pillEnabled || !harnessReady || !ctx.hasUI) return
		const pill = new SelectionPill({
			host: getSideChatHost,
			theme: ctx.ui.theme,
			excludeWithin: () => tui?.panel.root,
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
		unregisterAcp?.()
		unregisterAcp = undefined
		const bridge = acpBridge
		acpBridge = undefined
		await bridge?.close()
		await controller.close(undefined)
	})
}
