import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { offerReport } from "../../reporting/report-offers.js"
import { classifyToolError } from "../telemetry/handlers/tool-error-classification.js"
import { extractToolResultText, TOOL_NAME_ALLOWLIST } from "../telemetry/handlers/tools.js"

export function registerToolFailureOffers(pi: ExtensionAPI): void {
	const failures = new Map<string, number>()
	const clear = () => failures.clear()

	pi.on("session_start", clear)
	pi.on("session_shutdown", clear)
	pi.on("tool_result", (event, ctx) => {
		try {
			if (event.parentToolCallId) return
			const previous = failures.get(event.toolName) ?? 0
			if (!event.isError) {
				if (previous > 0) failures.delete(event.toolName)
				return
			}
			// Command exits, declined calls, aborts, and model mistakes are normal
			// control flow: they neither advance nor break a failure streak.
			if (classifyToolError(event.toolName, extractToolResultText(event)).kind !== "failure") return
			const count = previous + 1
			if (count < 3) {
				failures.set(event.toolName, count)
				return
			}
			failures.set(event.toolName, 0)
			offerReport({
				kind: "tool_failures",
				sessionId: ctx.sessionManager.getSessionId(),
				tool: TOOL_NAME_ALLOWLIST.has(event.toolName) ? event.toolName : "another tool",
				count,
			})
		} catch {
			// Failure observation must never change the tool result or the run.
		}
	})
}
