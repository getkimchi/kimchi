import { isFermentRunActive } from "../ferment-v3/state.js"
import type { TelemetryFermentV2Context } from "./ferment-v2-context.js"

/** Session type classification for telemetry attributes. */
export function getSessionType(fermentV2?: TelemetryFermentV2Context, sessionId?: string): "ferment" | "coding" {
	return (sessionId && isFermentRunActive(sessionId)) || fermentV2 ? "ferment" : "coding"
}
