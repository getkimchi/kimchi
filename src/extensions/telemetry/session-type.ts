import { getActiveFerment } from "../ferment/index.js"
import { isFermentRunActive } from "../ferment-v3/state.js"
import type { TelemetryFermentV2Context } from "./ferment-v2-context.js"

/**
 * Session type classification for telemetry attributes. The ferment v2
 * context is the caller's per-instance value (see TelemetryFermentV2Context);
 * the v1 active ferment is domain-owned process state and stays global.
 */
export function getSessionType(fermentV2?: TelemetryFermentV2Context, sessionId?: string): "ferment" | "coding" {
	if (sessionId && isFermentRunActive(sessionId)) return "ferment"
	if (fermentV2) return "ferment"
	return getActiveFerment() ? "ferment" : "coding"
}
