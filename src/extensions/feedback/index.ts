import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Key, matchesKey } from "@earendil-works/pi-tui"
import { isAutoRoutedModel } from "../auto-model/constants.js"
import { isApplyingStartModel } from "../auto-model/start-model.js"
import { isSubagent } from "../prompt-construction/prompt-enrichment.js"
import { isStaleCtxError } from "../stale-ctx.js"

import { trackModelSwitchFeedback, trySessionId } from "../telemetry/index.js"
import { isVisionGateDialogOpen } from "../vision-gate.js"
import { clearModelSwitchInvitation, getModelSwitchInvitation, setModelSwitchInvitation } from "./invitation-state.js"
import { showModelSwitchDialog } from "./model-switch-dialog.js"
import { deriveRatingState } from "./rating-state.js"
import { armRatingWindow, clearRatingWindow, type RatingWindow } from "./rating-window.js"
import { FEEDBACK_SUMMARY_CUSTOM_TYPE } from "./record-rating.js"
import { feedbackSummaryRenderer, type ModelSwitchSummaryDetails } from "./renderer.js"

const MODEL_SWITCH_SUMMARY_CUSTOM_TYPE = "model-switch-feedback"

export default function feedbackExtension(pi: ExtensionAPI): void {
	// Subagents don't get a feedback prompt — they're already a feedback signal.
	if (isSubagent()) return

	// Feedback is rendered from custom *entries*, not custom messages. Entries do
	// not participate in LLM context, which matters here because the reason field
	// carries free-form user text: routing it through `pi.sendMessage()` would
	// feed it back to the model on the next turn.
	pi.registerEntryRenderer(FEEDBACK_SUMMARY_CUSTOM_TYPE, feedbackSummaryRenderer)
	pi.registerEntryRenderer(MODEL_SWITCH_SUMMARY_CUSTOM_TYPE, feedbackSummaryRenderer)

	const reset = () => {
		clearModelSwitchInvitation()
		stopListeningForCtrlR()
	}

	// Ctrl+R is NOT registered statically. `app.session.rename` is a built-in on
	// the same key, and `getShortcuts()` builds its table once at startup — so a
	// static registration emits an "Extension shortcut conflict" diagnostic for
	// the whole session even though the handler only does anything while a
	// model-switch invitation is up. Subscribing to raw input for the lifetime
	// of the invitation keeps the key unclaimed the rest of the time, which
	// leaves the built-in rename (reachable from the /resume selector) alone.
	let unsubscribeCtrlR: (() => void) | undefined
	const stopListeningForCtrlR = () => {
		unsubscribeCtrlR?.()
		unsubscribeCtrlR = undefined
	}
	const listenForCtrlR = (ctx: ExtensionContext) => {
		stopListeningForCtrlR()
		unsubscribeCtrlR = ctx.ui.onTerminalInput((data: string) => {
			// Returning undefined passes the key through untouched.
			if (!matchesKey(data, Key.ctrl("r"))) return undefined
			// An open vision-gate dialog takes precedence — its own Ctrl+R
			// binding ("remove image(s)") handles the key.
			if (isVisionGateDialogOpen()) return undefined
			// Nothing awaits this handler, so a rejection would otherwise be
			// unhandled — surface it in the UI instead of crashing the process.
			void handleModelSwitchShortcut(ctx).catch((err: unknown) => {
				ctx.ui.notify(`[feedback] Feedback shortcut failed: ${err}`, "error")
			})
			return { consume: true }
		})
	}

	// Expose the invitation window to the ACP ext-method. Lifecycle events on a
	// disposed runtime deliver a stale ctx — the clear is best-effort (that
	// session is gone either way).
	const clearWindowForCtx = (ctx: ExtensionContext) => {
		try {
			clearRatingWindow(ctx.sessionManager.getSessionId())
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	}

	const armWindow = (ctx: ExtensionContext, window: RatingWindow) => {
		armRatingWindow(ctx.sessionManager.getSessionId(), window)
	}

	// A session constructed from a persisted log (including ACP session/load)
	// re-derives its rating state at session_start: when the log's last reply
	// settled end_turn unrated, the window arms exactly as it would have at settle
	// time, so the restored reply is rateable in this process too — same
	// derivation, same window, no second mechanism. Fresh sessions carry no
	// entries and no-op; a reply the log already rates stays closed.
	const armFromTranscript = (ctx: ExtensionContext) => {
		const derived = deriveRatingState(ctx.sessionManager.getEntries())
		if (derived.armable) armWindow(ctx, derived.window)
	}

	// Session replacement (/resume, /fork, /clone) fires session_shutdown then
	// session_start. Reset on both so a stale invitation from the previous
	// session can never leak into the new one. Each reset also clears the
	// cross-surface rating window the ACP ext-method consults.
	pi.on("session_shutdown", (_event, ctx) => {
		clearWindowForCtx(ctx)
		reset()
	})
	pi.on("session_start", (_event, ctx) => {
		clearWindowForCtx(ctx)
		reset()
		try {
			armFromTranscript(ctx)
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	})

	pi.on("turn_start", (_event, ctx) => {
		clearWindowForCtx(ctx)
		reset()
	})

	// `agent_settled`, not `agent_end`: after `agent_end` Pi may still auto-retry,
	// auto-compact and retry, or run queued follow-up messages, so rating there
	// can prompt on a response that is about to be superseded.
	pi.on("agent_settled", (_event, ctx: ExtensionContext) => {
		// Print mode disposes the runtime from its SIGTERM/SIGHUP handler: that
		// aborts an in-flight prompt and invalidates the extension runner, but
		// upstream still emits agent_settled for the torn-down run, delivering a
		// stale ctx here. The rating bookkeeping below is best-effort, so bail
		// on stale-ctx instead of surfacing the error.
		try {
			// The same derivation the restored path arms from — payload included:
			// the reply's own persisted entry (model/responseModel) is the
			// per-reply truth for what the turn ran on, so live and restored
			// telemetry cannot disagree with each other or with the log. The
			// final message persists before this event fires, so the entries are
			// current.
			const derived = deriveRatingState(ctx.sessionManager.getEntries())
			if (derived.armable) armWindow(ctx, derived.window)
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	})

	pi.on("model_select", (event, ctx: ExtensionContext) => {
		// Only react in TUI mode — headless modes can't show a dialog.
		if (ctx.mode !== "tui" || !ctx.hasUI) return
		// Only react when the previous model was auto or a routed virtual model.
		if (!event.previousModel || !isAutoRoutedModel(event.previousModel)) {
			return
		}
		// Only react when the new model is a concrete model.
		const newModel = event.model
		if (isAutoRoutedModel(newModel)) return
		// A remote workspace session taking over the local model is not a switch the user made.
		if (isApplyingStartModel()) return

		const modelId = newModel.id
		const modelName = newModel.name ?? newModel.id

		// Don't pop the dialog immediately. Set an invitation so the prompt
		// summary knows a model-switch invitation is active. The user opens
		// the dialog explicitly with Ctrl+R.
		setModelSwitchInvitation({ modelName, modelId })
		listenForCtrlR(ctx)

		// Deferred, not synchronous: upstream awaits this handler from inside
		// `setModel()`, which prints its `Model:` status only after that
		// resolves — appending now would render above it. Must stay fire and
		// forget; awaiting would re-serialise the emit back into `setModel()`.
		setTimeout(() => {
			// A lifecycle reset may have cancelled the invitation while this
			// timer was queued — don't render a stale hint for it.
			if (getModelSwitchInvitation()?.modelId !== modelId) return
			const payload: ModelSwitchSummaryDetails = { model: modelName, reason: "" }
			// The timer lives outside upstream's emit error boundary: if the
			// runtime was disposed in the meantime, pi is stale and appendEntry
			// throws — swallow that specific case instead of crashing the
			// process with an uncaught timer exception. Non-stale errors are
			// re-thrown on purpose: timers have no error boundary, so an
			// unexpected appendEntry failure crashes loudly by design (this
			// fail-fast path is intentionally untested).
			try {
				pi.appendEntry(MODEL_SWITCH_SUMMARY_CUSTOM_TYPE, payload)
			} catch (err) {
				if (!isStaleCtxError(err)) throw err
			}
		}, 0)
	})

	async function handleModelSwitchShortcut(ctx: ExtensionContext): Promise<void> {
		// Only fire in TUI mode. In headless modes (print/json/acp/rpc) there is
		// no keyboard to consume, so the shortcut is inert.
		if (ctx.mode !== "tui" || !ctx.hasUI) return

		const activeInvitation = getModelSwitchInvitation()
		if (!activeInvitation) return
		const { modelName, modelId } = activeInvitation
		// Clear the invitation immediately so a second Ctrl+R press while the
		// dialog is open doesn't stack a second dialog.
		clearModelSwitchInvitation()
		stopListeningForCtrlR()

		let result: { reason: string } | undefined
		try {
			result = await showModelSwitchDialog(ctx, { modelName })
		} catch (err) {
			// Restore the invitation so the user can retry with Ctrl+R — we
			// cleared it above to guard against stacked dialogs.
			setModelSwitchInvitation({ modelName, modelId })
			listenForCtrlR(ctx)
			ctx.ui.notify(`[feedback] Failed to collect model-switch reason: ${err}`, "error")
			return
		}
		// Esc (undefined) leaves the rendered `... (Ctrl+R)` invitation on screen,
		// so the key has to keep working or the transcript shows a call-to-action
		// that does nothing. An empty submit is a deliberate "no reason": the user
		// answered, so the invitation is consumed and Ctrl+R goes quiet.
		if (result === undefined) {
			setModelSwitchInvitation({ modelName, modelId })
			listenForCtrlR(ctx)
			return
		}

		const reason = result.reason.trim()
		if (reason.length > 0) {
			// Append a NEW summary entry carrying the reason. We don't mutate the
			// existing invitation entry because the transcript is already rendered —
			// only a fresh entry causes the renderer to re-render with the reason.
			//
			// Guarded because this runs from the raw `onTerminalInput` handler via
			// `void handleModelSwitchShortcut(...)`: an unguarded throw there surfaces
			// as an unhandled rejection rather than a notification, and the invitation
			// is already cleared.
			try {
				const payload: ModelSwitchSummaryDetails = { model: modelName, reason }
				pi.appendEntry(MODEL_SWITCH_SUMMARY_CUSTOM_TYPE, payload)
				trackModelSwitchFeedback({ reason, modelName, modelId, sessionId: trySessionId(ctx) })
			} catch (err) {
				setModelSwitchInvitation({ modelName, modelId })
				listenForCtrlR(ctx)
				ctx.ui.notify(`[feedback] Failed to record model-switch reason: ${err}`, "error")
			}
		}
	}
}
