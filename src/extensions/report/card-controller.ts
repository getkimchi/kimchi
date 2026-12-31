import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { isKeyRelease, Key, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { GateState } from "../../reporting/gate.js"
import { onReportOffer, type ReportOffer } from "../../reporting/report-offers.js"
import type { NotePreparation } from "../../reporting/user-report.js"
import { truncateLinesToWidth } from "../../truncate-lines.js"
import { isRawInputCaptureActive } from "../shared-input.js"
import { isStaleCtxError } from "../stale-ctx.js"
import { isVisionGateDialogOpen } from "../vision-gate.js"
import { type PreparedReportDraft, prepareReportDraft, type ReportDraft } from "./drafts.js"
import type { ReportScreenOptions, ReportScreenResult } from "./screen.js"

const WIDGET_KEY = "kimchi-report-card"
const WIDGET_OPTIONS = { placement: "aboveEditor" } as const
const PRIORITY: Record<ReportOffer["kind"], number> = { crash: 0, model_failure: 1, tool_failures: 2 }
const SESSION_HISTORY_LIMIT = 200

interface SessionCardHistory {
	count: number
	kinds: Set<ReportOffer["kind"]>
}

const sessionHistory = new Map<string, SessionCardHistory>()

export function resetReportCardHistoryForTests(): void {
	sessionHistory.clear()
}

export function reportCardHistoryCountForTests(sessionId: string): number {
	return sessionHistory.get(sessionId)?.count ?? 0
}

export interface ReportCardControllerDeps {
	draftsDir: string
	gateState: () => GateState
	prepareNote: (text: string) => Promise<NotePreparation>
	writeDraft: (dir: string, prepared: PreparedReportDraft) => ReportDraft | undefined
	deleteDraft: (dir: string, id: string) => void
	showScreen: (ctx: ExtensionContext, options: ReportScreenOptions) => Promise<ReportScreenResult>
	screenOptions: Omit<ReportScreenOptions, "initialNote" | "source" | "trigger" | "previousSessionId" | "startAt">
	showPicker: (ctx: ExtensionContext, draftText: string) => Promise<"review" | "send" | "dismiss" | undefined>
	onOffer?: typeof onReportOffer
}

export interface ReportCardController {
	dispose(): void
	openDraft(ctx: ExtensionContext): ReportDraft | undefined
	settle(draftId: string, result: ReportScreenResult | "dismissed"): void
}

export function renderReportCard(message: string, width: number): string[] {
	const safeWidth = Math.max(1, width)
	const messageRows = message
		.split(/\r?\n/)
		.flatMap((line, index) =>
			wrapTextWithAnsi(index === 0 ? `● Something went wrong: ${line}` : `  ${line}`, safeWidth),
		)
	return truncateLinesToWidth(
		[...messageRows, "  Ctrl+N to review, send or dismiss a report. Nothing is sent unless you choose to."],
		safeWidth,
	)
}

export function registerReportCardController(pi: ExtensionAPI, deps: ReportCardControllerDeps): ReportCardController {
	let currentCtx: ExtensionContext | undefined
	let active: { ctx: ExtensionContext; draft: ReportDraft } | undefined
	let suspended: { ctx: ExtensionContext; draft: ReportDraft } | undefined
	const pending = new Map<ReportOffer["kind"], ReportOffer>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let stopKey: (() => void) | undefined
	let generation = 0
	let revealing = false
	let stopped = false

	const historyFor = (sessionId: string): SessionCardHistory => {
		const existing = sessionHistory.get(sessionId)
		if (existing) return existing
		if (sessionHistory.size >= SESSION_HISTORY_LIMIT) {
			const oldest = sessionHistory.keys().next().value
			if (oldest !== undefined) sessionHistory.delete(oldest)
		}
		const created = { count: 0, kinds: new Set<ReportOffer["kind"]>() }
		sessionHistory.set(sessionId, created)
		return created
	}

	const sessionId = (ctx: ExtensionContext): string | undefined => {
		try {
			return ctx.sessionManager.getSessionId()
		} catch {
			return undefined
		}
	}

	const notify = (ctx: ExtensionContext, message: string, severity: "info" | "warning" | "error"): void => {
		try {
			ctx.ui.notify(message, severity)
		} catch {
			// A late result cannot be shown after its session has gone away.
		}
	}

	const clearTimer = () => {
		if (timer !== undefined) clearTimeout(timer)
		timer = undefined
	}

	const clearCard = () => {
		const previous = active
		active = undefined
		try {
			stopKey?.()
		} catch {
			// The old runtime may already be disposed.
		}
		stopKey = undefined
		if (!previous) return
		try {
			previous.ctx.ui.setWidget(WIDGET_KEY, undefined, WIDGET_OPTIONS)
		} catch {
			// Clearing a stale widget is best-effort.
		}
	}

	const reset = (dropPending: boolean) => {
		generation++
		clearTimer()
		clearCard()
		suspended = undefined
		if (dropPending) pending.clear()
	}

	const canShow = (ctx: ExtensionContext): boolean => {
		try {
			return !stopped && ctx.mode === "tui" && ctx.hasUI && ctx.isIdle() === true && deps.gateState() === "allowed"
		} catch {
			return false
		}
	}

	const mount = (ctx: ExtensionContext, draft: ReportDraft): boolean => {
		try {
			if (!canShow(ctx)) return false
			clearCard()
			active = { ctx, draft }
			ctx.ui.setWidget(
				WIDGET_KEY,
				(_tui, theme) => ({
					render: (width: number) =>
						renderReportCard(draft.message, width).map((line, index, rows) =>
							index < rows.length - 1 ? theme.fg("warning", line) : theme.fg("muted", line),
						),
					invalidate: () => {},
				}),
				WIDGET_OPTIONS,
			)
			// The key belongs to this card alone; remove it with the card so the
			// session selector's named-filter binding is only displaced temporarily.
			stopKey = ctx.ui.onTerminalInput((data) => {
				try {
					if (isKeyRelease(data) || !matchesKey(data, Key.ctrl("n"))) return undefined
					if (isRawInputCaptureActive() || isVisionGateDialogOpen()) return undefined
					void openPicker(ctx, draft).catch(() => {
						mount(ctx, draft)
					})
					return { consume: true }
				} catch {
					return undefined
				}
			})
			return true
		} catch {
			clearCard()
			return false
		}
	}

	const sameLiveSession = (ctx: ExtensionContext): boolean => {
		if (stopped || currentCtx !== ctx) return false
		const id = sessionId(ctx)
		return id !== undefined && canShow(ctx)
	}

	const deleteDraft = (draftId: string): void => {
		try {
			deps.deleteDraft(deps.draftsDir, draftId)
		} catch {
			// Storage failure must not strand the UI in its picker.
		}
	}

	const settle = (draftId: string, result: ReportScreenResult | "dismissed"): void => {
		const previous = suspended?.draft.id === draftId ? suspended : undefined
		if (previous) suspended = undefined
		if (result !== "cancelled") {
			if (active?.draft.id === draftId) clearCard()
			deleteDraft(draftId)
		} else {
			// Escape leaves both the draft and its card available when the session
			// can still display it. Stored command drafts have no card to restore.
			if (previous && !active && sameLiveSession(previous.ctx)) mount(previous.ctx, previous.draft)
		}
		if (currentCtx) schedule(currentCtx)
	}

	const openScreen = async (ctx: ExtensionContext, draft: ReportDraft, startAt: "write" | "check"): Promise<void> => {
		let result: ReportScreenResult = "cancelled"
		try {
			result = await deps.showScreen(ctx, {
				...deps.screenOptions,
				initialNote: draft.message,
				source: "card",
				trigger: draft.kind,
				previousSessionId: draft.previousSessionId,
				startAt,
			})
		} catch (error) {
			if (!isStaleCtxError(error)) notify(ctx, "The report screen could not be opened.", "error")
		}
		settle(draft.id, result)
	}

	const suspendCard = (ctx: ExtensionContext, draft: ReportDraft): void => {
		suspended = { ctx, draft }
		clearCard()
	}

	const openPicker = async (ctx: ExtensionContext, draft: ReportDraft): Promise<void> => {
		suspendCard(ctx, draft)
		let action: "review" | "send" | "dismiss" | undefined
		try {
			action = await deps.showPicker(ctx, draft.message)
		} catch (error) {
			if (!isStaleCtxError(error)) notify(ctx, "The report action could not be opened.", "error")
		}
		if (action === "dismiss") {
			settle(draft.id, "dismissed")
			return
		}
		if (action === "review" || action === "send") {
			await openScreen(ctx, draft, action === "send" ? "check" : "write")
			return
		}
		settle(draft.id, "cancelled")
	}

	const openDraft = (ctx: ExtensionContext): ReportDraft | undefined => {
		if (!active || sessionId(active.ctx) !== sessionId(ctx)) return undefined
		const draft = active.draft
		suspendCard(active.ctx, draft)
		return draft
	}

	const reveal = async (ctx: ExtensionContext, sequence: number): Promise<void> => {
		if (revealing) return
		revealing = true
		try {
			if (sequence !== generation || active || !canShow(ctx)) return
			const sessionId = sessionIdFor(ctx)
			if (!sessionId) return
			for (const [kind, offer] of pending) {
				if (offer.kind !== "crash" && offer.sessionId !== sessionId) pending.delete(kind)
			}
			const offers = [...pending.values()].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind])
			const history = historyFor(sessionId)
			if (history.count >= 3) {
				pending.clear()
				return
			}
			const offer = offers.find((candidate) => !history.kinds.has(candidate.kind))
			if (!offer) {
				pending.clear()
				return
			}
			pending.delete(offer.kind)
			const prepared = await prepareReportDraft(offer, sessionId, deps.prepareNote)
			if (
				!prepared ||
				sequence !== generation ||
				active ||
				!canShow(ctx) ||
				currentCtx !== ctx ||
				history.count >= 3 ||
				history.kinds.has(offer.kind)
			)
				return
			// Policy, history, and card state can change while redaction runs;
			// everything that gates a new card is checked again before writing.
			const draft = deps.writeDraft(deps.draftsDir, prepared)
			if (!draft) return
			history.kinds.add(offer.kind)
			history.count++
			mount(ctx, draft)
		} catch (error) {
			if (!isStaleCtxError(error)) {
				// Preparing or displaying a card is never allowed to break the run.
			}
		} finally {
			revealing = false
			if (!active && currentCtx && pending.size > 0) schedule(currentCtx)
		}
	}
	const sessionIdFor = sessionId

	const schedule = (ctx: ExtensionContext): void => {
		if (stopped || active || revealing || !canShow(ctx)) return
		clearTimer()
		const sequence = generation
		timer = setTimeout(() => {
			timer = undefined
			void reveal(ctx, sequence).catch(() => {})
		}, 0)
	}

	const receive = (offer: ReportOffer): void => {
		try {
			if (stopped || deps.gateState() !== "allowed") return
			if (!pending.has(offer.kind)) pending.set(offer.kind, offer)
			if (currentCtx) schedule(currentCtx)
		} catch {
			// Offers must not alter the failure they describe.
		}
	}

	const unsubscribe = (deps.onOffer ?? onReportOffer)(receive)

	pi.on("agent_start", (_event, ctx) => {
		try {
			currentCtx = ctx
			reset(true)
		} catch {
			// Lifecycle cleanup is reporting-only.
		}
	})
	pi.on("turn_start", (_event, ctx) => {
		try {
			currentCtx = ctx
			reset(false)
		} catch {
			// Lifecycle cleanup is reporting-only.
		}
	})
	pi.on("agent_settled", (event, ctx) => {
		try {
			currentCtx = ctx
			clearTimer()
			if (event.aborted) {
				reset(true)
				return
			}
			schedule(ctx)
		} catch {
			// A stale settled event must not leak into a replacement session.
		}
	})
	pi.on("session_start", (_event, ctx) => {
		try {
			reset(false)
			currentCtx = ctx
			const id = sessionIdFor(ctx)
			for (const [kind, offer] of pending) {
				if (offer.kind !== "crash" && offer.sessionId !== id) pending.delete(kind)
			}
			// Only a startup crash can precede the terminal.
			schedule(ctx)
		} catch {
			// The command remains available without card support.
		}
	})
	pi.on("session_shutdown", (_event, ctx) => {
		try {
			currentCtx = ctx
			reset(true)
			stopped = true
			unsubscribe()
		} catch {
			// Shutdown must not fail because a card was visible.
		}
	})

	return {
		openDraft,
		settle,
		dispose: () => {
			stopped = true
			reset(true)
			try {
				unsubscribe()
			} catch {
				// Disposal is idempotent from the card's point of view.
			}
		},
	}
}
