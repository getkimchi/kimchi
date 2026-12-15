import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isInProcessAgentWorker } from "../../agent-worker-context.js"
import { getPerfLane } from "./lane.js"

/**
 * Takes the session's submit mark for every input that enters pi's `input`
 * hooks, before every other `input` handler can handle or transform it, so
 * `perf.run` can report the pre-run phase through separate attributes (pi's
 * `input` hooks, pre-prompt compaction, `before_agent_start`). Registered in
 * `src/cli.ts` immediately before `runOutcomeTracker.earlyObserver`;
 * `perfSubmitConfirmer`, registered last by each session mode, confirms the
 * mark and takes the end-of-input readings used to split the pre-run phase.
 * `openRun` consumes it at `agent_start`.
 * Extension-sourced input discards any stale mark. Input queued into an already
 * active run leaves the mark alone: pi marks a run active before `agent_start`, so
 * the mark may still belong to the prompt that started that run.
 */
export function perfSubmitObserver(pi: ExtensionAPI): void {
	pi.on("input", (event, ctx) => {
		const lane = getPerfLane()
		// `streamingBehavior` is set only when the input joins an active run.
		if (!lane.active || event.streamingBehavior !== undefined) return
		try {
			const sessionId = ctx.sessionManager.getSessionId()
			if (event.source === "extension") {
				// An extension-sent user message must not inherit an abandoned prompt's mark.
				lane.discardSubmitMark(sessionId)
				return
			}
			lane.noteSubmit(sessionId)
		} catch {
			// Telemetry must not interrupt the input pipeline.
		}
	})
}

/** Closes the submit-mark input phase after every other input handler has run. */
export function perfSubmitConfirmer(pi: ExtensionAPI): void {
	pi.on("input", (event, ctx) => {
		const lane = getPerfLane()
		if (!lane.active || isInProcessAgentWorker() || event.source === "extension") return
		// The input joins an active run; the mark's end-of-input reading belongs to the prompt that started it.
		if (event.streamingBehavior !== undefined) return
		// Reaching this last handler means no earlier handler returned `handled`.
		lane.confirmSubmit(ctx.sessionManager.getSessionId())
	})
}
