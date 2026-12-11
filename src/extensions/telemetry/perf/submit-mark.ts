import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { getPerfLane } from "./lane.js"

/**
 * Takes the session's submit mark for every input that enters pi's `input`
 * hooks, before every other `input` handler can handle or transform it, so
 * `perf.run` can include the pre-run phase (pi's `input` hooks, pre-prompt
 * compaction, `before_agent_start`). Registered in `src/cli.ts` next to
 * `runOutcomeTracker.earlyObserver`; the perf extension's own `input` handler
 * (registered last) confirms the mark, and `openRun` consumes it at
 * `agent_start`. Extension-sourced input takes no mark.
 */
export function perfSubmitObserver(pi: ExtensionAPI): void {
	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return
		const lane = getPerfLane()
		if (!lane.active) return
		try {
			lane.noteSubmit(ctx.sessionManager.getSessionId())
		} catch {
			// Telemetry must not interrupt the input pipeline.
		}
	})
}
