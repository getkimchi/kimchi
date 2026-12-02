// Esc never stops background work by itself. When Esc finds work still
// running, this asks the user whether to stop it. "Stop all" needs a
// deliberate choice, so pressing Esc many times can never kill work.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import type { AfterEscape } from "../../components/editor.js"
import {
	BACKGROUND_WORK_KINDS,
	type BackgroundWorkItem,
	type BackgroundWorkKind,
	fitToWidth,
	type KindCounts,
	listBackgroundWork,
	type StopBackgroundWorkResult,
	stopBackgroundWork,
} from "../../shared/background-work.js"
import { withRawInputCapture } from "../shared-input.js"
import { isStaleCtxError } from "../stale-ctx.js"

export const STOP_DIALOG_TITLE = "Background work is still running"
export const KEEP_RUNNING = "Keep running"
export const STOP_ALL = "Stop all"

export const STOPPING_NOTICE = "Stopping background work…"
// The dialog only opens when work runs, so a stop that ends nothing means the
// listed work ended by itself while the dialog was open.
export const ALREADY_ENDED_NOTICE = "The work had already ended"

const MAX_LABELS = 3
const MAX_LINE_WIDTH = 100
// A stop can wait for agents to end. Say so only when the wait is long enough to notice.
const STOPPING_NOTICE_DELAY_MS = 500

const NOUN: Record<BackgroundWorkKind, string> = { process: "command", agent: "agent" }

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`
}

function kindLine(items: BackgroundWorkItem[], noun: string): string | null {
	if (items.length === 0) return null
	const head = `${plural(items.length, noun)}   `
	const labels = items.slice(0, MAX_LABELS).map((item) => item.label)
	const rest = items.length - labels.length
	const tail = rest > 0 ? ` +${rest} more` : ""
	const room = MAX_LINE_WIDTH - visibleWidth(head) - visibleWidth(tail)
	return `${head}${fitToWidth(labels.join(" · "), room)}${tail}`
}

/** Dialog title: a heading, then one line per kind of work. */
export function formatTitle(items: BackgroundWorkItem[]): string {
	const lines = [
		STOP_DIALOG_TITLE,
		...BACKGROUND_WORK_KINDS.map((kind) =>
			kindLine(
				items.filter((item) => item.kind === kind),
				NOUN[kind],
			),
		),
	]
	return lines.filter((line): line is string => line !== null).join("\n")
}

function total(counts: KindCounts): number {
	return BACKGROUND_WORK_KINDS.reduce((sum, kind) => sum + counts[kind], 0)
}

/** "1 command and 2 agents": the non-zero kinds, in display order. */
function joinCounts(counts: KindCounts): string {
	return BACKGROUND_WORK_KINDS.filter((kind) => counts[kind] > 0)
		.map((kind) => plural(counts[kind], NOUN[kind]))
		.join(" and ")
}

/** Notice after "Stop all". Work may end on its own while the dialog is open. */
export function formatStopped(stopped: KindCounts): string {
	return total(stopped) === 0 ? ALREADY_ENDED_NOTICE : `Stopped ${joinCounts(stopped)}`
}

/** Notice for the result of "Stop all". Anything but a clean stop is a warning. */
export function formatStopNotice(result: StopBackgroundWorkResult): { message: string; severity: "info" | "warning" } {
	const { stopped, failed, stillStopping, unconfirmed } = result
	if (total(failed) + total(stillStopping) + total(unconfirmed) === 0) {
		return { message: formatStopped(stopped), severity: "info" }
	}
	const sentences: string[] = []
	if (total(stopped) > 0) sentences.push(`Stopped ${joinCounts(stopped)}.`)
	if (total(failed) > 0) sentences.push(`Could not stop ${joinCounts(failed)}.`)
	if (total(stillStopping) > 0) {
		sentences.push(`${joinCounts(stillStopping)} ${total(stillStopping) > 1 ? "are" : "is"} still stopping.`)
	}
	if (total(unconfirmed) > 0) sentences.push(`Could not confirm that ${joinCounts(unconfirmed)} stopped.`)
	return { message: sentences.join(" "), severity: "warning" }
}

export interface StopBackgroundPrompt {
	onEscape(state: AfterEscape): void
	/** Call from `before_agent_start` and `agent_start`. */
	onRunStart(): void
	/** Call from `agent_settled`: an Esc during the run asks once the run has ended. */
	onRunSettled(ctx: ExtensionContext): void
	dispose(): void
}

/** `isUserBashRunning` tells whether a `!` command runs in a session. An Esc then aborts it. */
export function createStopBackgroundPrompt(
	getCtx: () => ExtensionContext | null,
	isUserBashRunning: (sessionManager: object) => boolean,
): StopBackgroundPrompt {
	let busy = false
	// The user chose "Stop all" and the stop has not finished yet.
	let stopping = false
	// Compaction is not idle either, but it emits no agent_settled.
	let runActive = false
	// Esc came during a run. The run is still aborting, so ask when it has settled.
	let askAfterRun = false
	let dialogAbort: AbortController | undefined
	// Pending while a stop runs and its "stopping" notice has not been shown yet.
	let slowStop: ReturnType<typeof setTimeout> | undefined
	// Bumped on dispose so work started for an old session ends quietly.
	let generation = 0

	const openDialog = async (ctx: ExtensionContext, gen: number) => {
		const sessionId = ctx.sessionManager.getSessionId()
		const items = listBackgroundWork(sessionId)
		// The in-flight command often ends with the aborted turn.
		if (items.length === 0) return
		const abort = new AbortController()
		dialogAbort = abort
		const choice = await withRawInputCapture(() =>
			ctx.ui.select(formatTitle(items), [KEEP_RUNNING, STOP_ALL], { signal: abort.signal }),
		)
		if (choice !== STOP_ALL || gen !== generation) return
		// Stop only what the dialog showed. A turn may have started while it was
		// open, and its foreground commands must not be killed.
		const timer = setTimeout(() => {
			if (slowStop === timer) slowStop = undefined
			if (gen === generation && ctx.hasUI) ctx.ui.notify(STOPPING_NOTICE, "info")
		}, STOPPING_NOTICE_DELAY_MS)
		slowStop = timer
		let result: StopBackgroundWorkResult
		// Cleared in run() together with busy. A turn that settles between the two
		// must still see the stop as running, or it drops a remembered Esc.
		stopping = true
		try {
			result = await stopBackgroundWork(sessionId, items)
		} finally {
			clearTimeout(timer)
			// A stop from an older generation must not clear a newer stop's timer.
			if (slowStop === timer) slowStop = undefined
		}
		if (gen !== generation) return
		const notice = formatStopNotice(result)
		if (ctx.hasUI) ctx.ui.notify(notice.message, notice.severity)
	}

	const run = (ctx: ExtensionContext) => {
		const gen = generation
		busy = true
		openDialog(ctx, gen)
			.catch((err) => {
				if (!isStaleCtxError(err)) console.error("stop-background: dialog failed:", err)
			})
			.finally(() => {
				if (gen !== generation) return
				busy = false
				stopping = false
				dialogAbort = undefined
				// An Esc came during a turn that settled while this stop still ran.
				if (askAfterRun && !runActive) askAgain()
			})
	}

	const askAgain = () => {
		// Not idle without a run means compaction or similar. Like an Esc during
		// compaction, the remembered Esc is dropped then: no agent_settled follows.
		askAfterRun = false
		const ctx = getCtx()
		if (!ctx) return
		try {
			if (ctx.hasUI && ctx.isIdle()) run(ctx)
		} catch (err) {
			if (!isStaleCtxError(err)) console.error("stop-background: dialog failed:", err)
		}
	}

	return {
		onEscape(state) {
			const ctx = getCtx()
			if (!ctx) return
			try {
				if (!ctx.hasUI) return
				// A turn can start while a stop still runs. An Esc in that turn
				// must still ask once the turn has settled and the stop is done.
				if (!ctx.isIdle()) {
					if (runActive && (!busy || stopping)) askAfterRun = true
					return
				}
				// The Esc already did its own job: it left bash mode, aborted a
				// `!` command, or the user was editing text. The aborted command is
				// still counted as running here: upstream drops it only after an await.
				// Not covered: an Esc while a slow user_bash hook delays the command's start.
				if (!state.editorWasEmpty || isUserBashRunning(ctx.sessionManager)) return
				if (busy) {
					// The user is waiting for the stop. Say so now, not after the delay.
					if (stopping && slowStop !== undefined) {
						clearTimeout(slowStop)
						slowStop = undefined
						ctx.ui.notify(STOPPING_NOTICE, "info")
					}
					return
				}
				if (listBackgroundWork(ctx.sessionManager.getSessionId()).length === 0) return
				// This dialog answers an Esc remembered from the run as well.
				askAfterRun = false
				run(ctx)
			} catch (err) {
				if (!isStaleCtxError(err)) throw err
			}
		},
		onRunStart() {
			runActive = true
		},
		onRunSettled(ctx) {
			runActive = false
			if (!askAfterRun) return
			// While a stop still runs, the question waits for it to finish.
			if (stopping) return
			askAfterRun = false
			// An open dialog already answers the Esc.
			if (busy || !ctx.hasUI) return
			run(ctx)
		},
		dispose() {
			generation++
			clearTimeout(slowStop)
			slowStop = undefined
			runActive = false
			askAfterRun = false
			dialogAbort?.abort()
			dialogAbort = undefined
			busy = false
			stopping = false
		},
	}
}
