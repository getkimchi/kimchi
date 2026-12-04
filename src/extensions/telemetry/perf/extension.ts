import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { isInProcessAgentWorker } from "../../agent-worker-context.js"
import { getPerfLane, ownsCliMainSession } from "./lane.js"

/** Observes runs and non-ACP session switches for the perf lane. Registers no request transform. */
export function perfExtension(pi: ExtensionAPI): void {
	let runToken: string | undefined

	const endRun = () => {
		const lane = getPerfLane()
		if (!lane.active || runToken === undefined) return
		lane.registry.remove(runToken)
		runToken = undefined
	}

	pi.on("agent_start", () => {
		const lane = getPerfLane()
		if (!lane.active || runToken !== undefined) return
		runToken = `run:${randomUUID()}`
		lane.registry.add(runToken)
	})

	pi.on("agent_settled", endRun)

	pi.on("session_start", (event) => {
		const lane = getPerfLane()
		// ACP root sessions also start with reason "startup", so the source check comes first.
		if (!lane.active || !ownsCliMainSession(lane)) return
		lane.mainSessionStarted()
		const { reason } = event
		if ((reason === "new" || reason === "resume" || reason === "fork") && lane.registry.getPending()) {
			lane.registry.clearPending()
		}
	})

	pi.on("session_before_switch", (_event, ctx) => markPending(ctx))
	pi.on("session_before_fork", (_event, ctx) => markPending(ctx))

	pi.on("input", (event, ctx) => {
		const lane = getPerfLane()
		if (!lane.active || isInProcessAgentWorker() || event.source === "extension") return
		// Input in the old session means the switch failed or was cancelled.
		if (lane.registry.getPending()?.oldSessionId === ctx.sessionManager.getSessionId()) {
			lane.registry.clearPending()
		}
	})

	pi.on("session_shutdown", async (event) => {
		endRun()
		const lane = getPerfLane()
		if (!lane.active || event.reason !== "quit" || !ownsCliMainSession(lane)) return
		lane.registry.clearPending()
		// The telemetry extension already called beginExit, so this waits on the same deadline.
		await lane.exitAndFlush()
	})
}

function markPending(ctx: ExtensionContext): void {
	const lane = getPerfLane()
	if (lane.active && ownsCliMainSession(lane)) lane.registry.setPending(ctx.sessionManager.getSessionId())
}
