import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { getAgentWorkerParentSessionId, isInProcessAgentWorker } from "../../agent-worker-context.js"
import { getPerfLane, ownsCliMainSession, type PerfLane } from "./lane.js"
import type { RunMark } from "./marks.js"

/** Observes runs and non-ACP session switches for the perf lane. Registers no request transform. */
export function perfExtension(pi: ExtensionAPI): void {
	let mark: RunMark | undefined
	let loops = 0
	// The session id whose run_index state this instance holds, released at session_shutdown.
	let retained: string | undefined

	const retain = (lane: PerfLane, ctx: ExtensionContext): string => {
		if (retained === undefined) {
			retained = ctx.sessionManager.getSessionId()
			lane.retainRunIndex(retained)
		}
		return retained
	}

	pi.on("before_agent_start", (event, ctx) => {
		const lane = getPerfLane()
		if (event.messageType !== "custom" || !lane.active || isInProcessAgentWorker()) return
		try {
			// A custom wake starts at its own agent_start, never at an abandoned prompt.
			lane.discardSubmitMark(ctx.sessionManager.getSessionId())
		} catch {
			// Telemetry must not interrupt the agent lifecycle.
		}
	})

	pi.on("agent_start", (_event, ctx) => {
		const lane = getPerfLane()
		if (!lane.active || mark !== undefined) return
		try {
			mark = lane.openRun(retain(lane, ctx), isInProcessAgentWorker() ? getAgentWorkerParentSessionId() : undefined)
			loops = 0
		} catch {
			// Telemetry must not interrupt the agent lifecycle.
		}
	})

	pi.on("agent_end", () => {
		if (mark !== undefined) loops += 1
	})

	pi.on("agent_settled", (event) => {
		if (mark === undefined) return
		const closing = mark
		mark = undefined
		getPerfLane().closeRun(closing, { agentLoops: loops, aborted: event.aborted })
	})

	pi.on("session_start", (event, ctx) => {
		const lane = getPerfLane()
		if (lane.active) {
			try {
				retain(lane, ctx)
			} catch {
				// Without the id this instance holds no state, so nothing is released later.
			}
		}
		// ACP root sessions also start with reason "startup", so the acpHost check comes first.
		if (!lane.active || !ownsCliMainSession(lane)) return
		const end = () => ({
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile(),
			entries: ctx.sessionManager.getEntries(),
		})
		lane.mainSessionStarted(end)
		const { reason } = event
		if (reason === "new" || reason === "resume" || reason === "fork") lane.finishPendingLoad(reason, end)
	})

	pi.on("session_before_switch", (_event, ctx) => markPending(ctx))
	pi.on("session_before_fork", (_event, ctx) => markPending(ctx))

	pi.on("input", (event, ctx) => {
		const lane = getPerfLane()
		if (!lane.active || isInProcessAgentWorker() || event.source === "extension") return
		// Registered last: reaching this handler means no earlier handler returned `handled`,
		// so this input's submit mark is the one the run it starts will consume.
		lane.confirmSubmit(ctx.sessionManager.getSessionId())
		// Input in the old session means the switch failed or was cancelled.
		if (lane.registry.getPending()?.oldSessionId === ctx.sessionManager.getSessionId()) {
			lane.registry.clearPending()
		}
	})

	pi.on("session_shutdown", async (event) => {
		const lane = getPerfLane()
		if (mark !== undefined) {
			lane.dropRun(mark)
			mark = undefined
		}
		if (retained !== undefined) {
			lane.releaseRunIndex(retained, event.reason === "reload")
			lane.discardSubmitMark(retained)
			retained = undefined
		}
		if (!lane.active || event.reason !== "quit" || !ownsCliMainSession(lane)) return
		lane.registry.clearPending()
		// The telemetry extension already called beginExit, so this waits on the same deadline.
		await lane.exitAndFlush()
	})
}

function markPending(ctx: ExtensionContext): void {
	const lane = getPerfLane()
	if (lane.active && ownsCliMainSession(lane)) lane.setPendingLoad(ctx.sessionManager.getSessionId())
}
