import type { AgentRecord } from "./personas/types.js"

/** The agent Ctrl+X stops and the widget marks with its hint. Both use this,
 *  so the hint never sits on a different agent than the one the key stops.
 *  `agents` is in listAgents() order, newest first. System agents are hidden
 *  from the user, and a reconnecting remote agent is live work that must
 *  stay stoppable. */
export function ctrlXTarget<T extends Pick<AgentRecord, "status" | "isBackground" | "visibility">>(
	agents: readonly T[],
): T | undefined {
	return agents.find(
		(a) =>
			a.visibility !== "system" && a.isBackground === true && (a.status === "running" || a.status === "reconnecting"),
	)
}
